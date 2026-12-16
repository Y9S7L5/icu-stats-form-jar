package com.smartcare.backend.service;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

/**
 * 失禁性皮炎（IAD）事件调阅：对端护理管理系统标准分页接口。
 *
 * 请求（现场已验证）：
 *   POST {url}
 *   header: Content-Type: application/json、Yhip-Sender: ICIS、Yhip-Message-Id: 随机码
 *   body:   {"order":"DRQSJ","fields":"*",
 *            "condition":{"DRQSJ":[{"term":"gte","value":"yyyy-MM-dd"},
 *                                  {"term":"lt","value":"yyyy-MM-dd"}]},
 *            "page":{"index":1,"size":200}}
 *   返回：  {"success":true,"code":"200","msg":"操作成功",
 *            "data":{"count":1,"index":1,"size":200,"total":null,
 *                    "result":[{"DRQSJ":"2026-12-03 09:22:00","CZYH":"0126113195",
 *                               "CXM":"庞云","CCH":"18"}]}}
 *
 * 取数窗口：报表班次覆盖 报表日 08:00 ~ 次日 08:00，而条件只支持到「日」粒度，
 * 故按 [报表日, 报表日+2) 取报表日与次日两天的数据，班次过滤交给前端指标。
 *
 * 调阅失败返回 null（区别于「成功但无数据」的空列表），由调用方决定是否降级。
 */
@Service
public class IadEventService {

    private static final DateTimeFormatter DATE_FORMAT = DateTimeFormatter.ofPattern("yyyy-MM-dd");
    private static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");
    private static final int PAGE_SIZE = 200;
    /** 单次调阅最大翻页数（200 * 50 = 10000 条），防止对端异常时死循环 */
    private static final int MAX_PAGES = 50;
    private static final Duration CONNECT_TIMEOUT = Duration.ofSeconds(3);
    private static final Duration REQUEST_TIMEOUT = Duration.ofSeconds(8);

    private final ObjectMapper objectMapper = new ObjectMapper();

    private final HttpClient httpClient = HttpClient.newBuilder()
        .connectTimeout(CONNECT_TIMEOUT)
        .build();

    @Value("${handover.iad.url:http://10.35.0.10:9801/yhyl/interaction/STANDARD/hlgl/v_ae_other_wound_icu/page/V1}")
    private String url;

    /**
     * 调阅报表日及次日的失禁性皮炎事件。
     *
     * @param reportDate 报表日（当天 00:00，Asia/Shanghai）
     * @return 成功时为事件列表（可能为空列表）；调阅失败返回 null
     */
    public List<Map<String, Object>> fetchEvents(Date reportDate) {
        LocalDate start = reportDate.toInstant().atZone(ZONE).toLocalDate();
        LocalDate end = start.plusDays(2);

        List<Map<String, Object>> events = new ArrayList<>();
        try {
            for (int pageIndex = 1; pageIndex <= MAX_PAGES; pageIndex++) {
                JsonNode data = requestPage(start, end, pageIndex);
                if (data == null) {
                    return null;
                }
                JsonNode rows = data.path("result");
                if (!rows.isArray() || rows.size() == 0) {
                    break;
                }
                for (JsonNode row : rows) {
                    @SuppressWarnings("unchecked")
                    Map<String, Object> event = objectMapper.convertValue(row, LinkedHashMap.class);
                    events.add(event);
                }
                // 不足一页说明已取完（total 字段对端返回 null，不能依赖）
                if (rows.size() < PAGE_SIZE) {
                    break;
                }
            }
            System.out.println("[HANDOVER] iad events loaded: " + events.size()
                + " [" + start.format(DATE_FORMAT) + ", " + end.format(DATE_FORMAT) + ")");
            return events;
        } catch (Exception e) {
            System.out.println("[HANDOVER] iad events load failed: " + e.getMessage());
            return null;
        }
    }

    /**
     * 请求单页数据。
     *
     * @return data 节点；接口返回 success=false 或结构异常时返回 null
     */
    private JsonNode requestPage(LocalDate start, LocalDate end, int pageIndex) throws Exception {
        String body = "{\"order\":\"DRQSJ\",\"fields\":\"*\","
            + "\"condition\":{\"DRQSJ\":["
            + "{\"term\":\"gte\",\"value\":\"" + start.format(DATE_FORMAT) + "\"},"
            + "{\"term\":\"lt\",\"value\":\"" + end.format(DATE_FORMAT) + "\"}]},"
            + "\"page\":{\"index\":" + pageIndex + ",\"size\":" + PAGE_SIZE + "}}";

        HttpRequest request = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .timeout(REQUEST_TIMEOUT)
            .header("Content-Type", "application/json")
            .header("Yhip-Sender", "ICIS")
            .header("Yhip-Message-Id", UUID.randomUUID().toString().replace("-", ""))
            .POST(HttpRequest.BodyPublishers.ofString(body, java.nio.charset.StandardCharsets.UTF_8))
            .build();

        HttpResponse<String> response = httpClient.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() < 200 || response.statusCode() >= 300) {
            System.out.println("[HANDOVER] iad events http status: " + response.statusCode());
            return null;
        }

        JsonNode root = objectMapper.readTree(response.body());
        if (!root.path("success").asBoolean(false)) {
            System.out.println("[HANDOVER] iad events api failed: " + root.path("msg").asText(""));
            return null;
        }
        JsonNode data = root.path("data");
        if (!data.isObject()) {
            System.out.println("[HANDOVER] iad events api response has no data");
            return null;
        }
        return data;
    }
}
