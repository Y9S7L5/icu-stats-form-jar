package com.smartcare.backend.controller;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.time.Duration;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * 输血系统（第三方）同源反向代理：/bis6/** → https://10.35.2.8:18072/bis6/**
 *
 * 背景：输血系统为内网/自签证书，浏览器 iframe 直连时证书不受信，且子框架不提供
 * "继续"按钮，只能另开标签手动放行再刷新，例外存浏览器配置里易丢、每台机器都要来一遍。
 *
 * 方案：浏览器只访问本应用的 /bis6/**（同源 http），由服务端发起 https 连接并跳过
 * 该主机的证书校验——浏览器全程不接触上游证书，警告与失败页不再出现。
 *
 * 安全边界：
 * - 上游地址写死，不接受请求方指定目标，不构成开放代理；
 * - 仅转发 /bis6/**；若上游页面内出现 /bis6 之外的绝对路径子请求（样式/脚本），
 *   会落到本应用返回 404，届时按实际逃逸路径再补转发规则。
 */
@RestController
public class Bis6ProxyController {

    private static final Logger log = LoggerFactory.getLogger(Bis6ProxyController.class);

    /** 唯一上游（写死，防开放代理） */
    private static final String UPSTREAM = "https://10.35.2.8:18072";

    /** 逐跳头：不透传 */
    private static final Set<String> HOP_BY_HOP = Set.of(
            "connection", "keep-alive", "transfer-encoding", "upgrade",
            "proxy-authenticate", "proxy-authorization", "te", "trailers");

    /** 请求方向不透传：Host 由客户端生成；Origin/Referer 指向本应用，对上游无意义且可能被拒；
     *  Content-Length 由请求体自动生成 */
    private static final Set<String> SKIP_REQUEST_HEADERS = Set.of(
            "host", "origin", "referer", "content-length");

    /** Location 里的上游绝对地址（http/https/协议相对）→ 去掉后走本源同路径 */
    private static final Pattern UPSTREAM_ABSOLUTE = Pattern.compile("^(?:https?:)?//10\\.35\\.2\\.8(?::\\d+)?");

    private static final HttpClient CLIENT = buildClient();

    private static HttpClient buildClient() {
        try {
            TrustManager[] trustAll = new TrustManager[]{new X509TrustManager() {
                @Override
                public void checkClientTrusted(X509Certificate[] chain, String authType) {
                }

                @Override
                public void checkServerTrusted(X509Certificate[] chain, String authType) {
                }

                @Override
                public X509Certificate[] getAcceptedIssuers() {
                    return new X509Certificate[0];
                }
            }};
            SSLContext sslContext = SSLContext.getInstance("TLS");
            sslContext.init(null, trustAll, new SecureRandom());
            return HttpClient.newBuilder()
                    .sslContext(sslContext) // 跳过上游自签证书校验（该连接只发生在服务端）
                    .connectTimeout(Duration.ofSeconds(5))
                    .followRedirects(HttpClient.Redirect.NEVER) // 3xx 原样交回浏览器，会话留在本源
                    .build();
        } catch (Exception e) {
            throw new IllegalStateException("bis6 proxy client init failed", e);
        }
    }

    @RequestMapping("/bis6/**")
    public void proxy(HttpServletRequest request, HttpServletResponse response) throws Exception {
        String path = request.getRequestURI().substring(request.getContextPath().length());
        String query = request.getQueryString();
        URI target = URI.create(UPSTREAM + path + (query == null || query.isEmpty() ? "" : "?" + query));

        String method = request.getMethod();
        HttpRequest.BodyPublisher bodyPublisher;
        if ("GET".equalsIgnoreCase(method) || "HEAD".equalsIgnoreCase(method)) {
            bodyPublisher = HttpRequest.BodyPublishers.noBody();
        } else {
            // 表单/JSON 等小请求体，整体转发
            bodyPublisher = HttpRequest.BodyPublishers.ofByteArray(request.getInputStream().readAllBytes());
        }

        HttpRequest.Builder builder = HttpRequest.newBuilder(target).timeout(Duration.ofSeconds(60));
        Enumeration<String> headerNames = request.getHeaderNames();
        while (headerNames.hasMoreElements()) {
            String name = headerNames.nextElement();
            String lower = name.toLowerCase(Locale.ROOT);
            if (HOP_BY_HOP.contains(lower) || SKIP_REQUEST_HEADERS.contains(lower)) {
                continue;
            }
            Enumeration<String> values = request.getHeaders(name);
            while (values.hasMoreElements()) {
                builder.header(name, values.nextElement());
            }
        }
        builder.method(method, bodyPublisher);

        HttpResponse<InputStream> upstream;
        try {
            upstream = CLIENT.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            log.warn("[bis6-proxy] 上游请求被中断 {}", target);
            writeUnreachable(response);
            return;
        } catch (IOException e) {
            log.warn("[bis6-proxy] 上游不可达 {} - {}", target, e.toString());
            writeUnreachable(response);
            return;
        }

        response.setStatus(upstream.statusCode());
        for (Map.Entry<String, List<String>> entry : upstream.headers().map().entrySet()) {
            String name = entry.getKey();
            if (name == null) {
                continue; // JDK 可能附带 null 键（状态行信息）
            }
            String lower = name.toLowerCase(Locale.ROOT);
            if (HOP_BY_HOP.contains(lower)) {
                continue;
            }
            for (String value : entry.getValue()) {
                if ("location".equals(lower)) {
                    response.addHeader(name, rewriteLocation(value));
                } else if ("set-cookie".equals(lower)) {
                    response.addHeader(name, sanitizeCookie(value));
                } else {
                    response.addHeader(name, value);
                }
            }
        }

        try (InputStream in = upstream.body(); OutputStream out = response.getOutputStream()) {
            in.transferTo(out);
        }
    }

    private static void writeUnreachable(HttpServletResponse response) throws IOException {
        response.setStatus(HttpServletResponse.SC_BAD_GATEWAY);
        response.setContentType("text/plain;charset=UTF-8");
        response.getWriter().write("输血系统不可达，请检查网络或稍后重试");
    }

    /**
     * Location 若写死上游域名（绝对/协议相对地址），去掉后回本源同路径；
     * 相对地址原样返回（浏览器按本源解析）。代理与上游路径空间一致，无需其它改写。
     */
    private static String rewriteLocation(String location) {
        String rewritten = UPSTREAM_ABSOLUTE.matcher(location).replaceFirst("");
        return rewritten.isEmpty() ? "/" : rewritten;
    }

    /**
     * cookie 属性清洗，否则浏览器会拒收：
     * - Domain=10.35.2.8 与本源不匹配 → 剥掉，变 host-only cookie；
     * - Secure：本应用为 http，带 Secure 的 cookie 会被丢弃 → 剥掉；
     * - SameSite=None 依赖 Secure，剥离后单独存在会被 Chrome 拒收 → 一并剥掉（默认 Lax 同源可用）。
     * Path 不动：代理与上游路径空间一致。
     */
    private static String sanitizeCookie(String cookie) {
        int firstSep = cookie.indexOf(';');
        if (firstSep < 0) {
            return cookie;
        }
        StringBuilder sb = new StringBuilder(cookie.substring(0, firstSep));
        for (String part : cookie.substring(firstSep + 1).split(";")) {
            String attr = part.trim();
            if (attr.isEmpty()) {
                continue;
            }
            String lower = attr.toLowerCase(Locale.ROOT);
            if (lower.startsWith("domain=") || lower.equals("secure") || lower.startsWith("samesite=")) {
                continue;
            }
            sb.append("; ").append(attr);
        }
        return sb.toString();
    }
}
