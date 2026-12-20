package com.smartcare.backend.service;

import com.smartcare.backend.dto.AssessmentPendingResponse;
import com.smartcare.backend.dto.AssessmentPendingResponse.Cell;
import com.smartcare.backend.dto.AssessmentPendingResponse.FormDef;
import com.smartcare.backend.dto.AssessmentPendingResponse.PatientRow;
import com.smartcare.backend.entity.Score;
import com.smartcare.backend.hljld.HljldUtils;
import org.bson.Document;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.stereotype.Service;

import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.*;

/**
 * 重症医学科文书待测表单聚合服务。
 * 多次批量 Mongo 查询（全部 pid in），规则统一交给 AssessmentRuleEngine。
 */
@Service
public class AssessmentPendingService {

    private static final Logger log = LoggerFactory.getLogger(AssessmentPendingService.class);
    private static final ZoneId ZONE = AssessmentRuleEngine.ZONE;
    private static final DateTimeFormatter TIME_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm");

    /** 肠内营养执行回看窗口（覆盖"首次启动4小时"判定） */
    private static final long ENTERAL_LOOKBACK_MS = 7L * 24 * 3600 * 1000;

    /** 呼吸机观察项（param_XiYangTuJing）回看窗口：覆盖脱机48h判定与"从未记录"保守分支 */
    private static final long VENT_LOOKBACK_MS = 14L * 24 * 3600 * 1000;

    /** 三管之尿管 */
    private static final Set<String> TUBE_URINARY = Set.of("尿管");
    /** 三管之血管导管：中心静脉导管、PICC、PORT（输液港/上臂港/胸壁港） */
    private static final Set<String> TUBE_VASCULAR =
        Set.of("中心静脉导管", "PICC管", "输液港", "上臂港", "胸壁港");
    /** 三管之气道导管 */
    private static final Set<String> TUBE_AIRWAY = Set.of("气管插管", "气切导管");

    /** 使用呼吸机的吸氧途径取值（观察项 param_XiYangTuJing 的 strVal） */
    private static final Set<String> VENT_VALUES = Set.of("有创", "无创");

    private final MongoTemplate mongoTemplate;

    public AssessmentPendingService(MongoTemplate mongoTemplate) {
        this.mongoTemplate = mongoTemplate;
    }

    /** formKey → [title, scoreType, ruleText] */
    private static List<FormDef> formDefs() {
        List<FormDef> forms = new ArrayList<>();
        forms.add(def("bradenForm", "压力性损伤风险评估及措施记录单", "bradenScore",
            "高度风险、极高度风险（≤12分）：每日评估；无风险、轻度风险、中度风险（>12分）：每周二、周五评估。"));
        forms.add(def("patientFallDangerForm", "跌倒/坠床风险评估及预防措施", "patientFallDangerLJRMYY",
            "低风险：入科进行首次评估后，患者无病情变化可不再评估；中、高风险：每周二、周五评估。"
                + "入科、转科、病情发生变化、使用高跌倒风险药物、跌倒后、跌倒高风险患者出院前：再次评估。"
                + "（事件类再评估不参与本页自动判断）"));
        forms.add(def("baetheiForm", "日常生活能力评估单", "selfCareAbility",
            "轻度依赖（61-99分）：半个月评估1次；中度依赖（41-60分）：常规每周二评估；重度依赖（≤40分）：每周二、周五评估。"));
        forms.add(def("unPlannedCGZYYForm", "非计划拔管风险评估表", "unPlannedCGZYYScore",
            "低危、中危：<9分者每周二评估；高危：>9分者每日评估。"));
        forms.add(def("IADForm", "成人失禁性皮炎分类及会阴部皮肤评估护理记录单", "incontinenceScore",
            "0级：每日评估；1级、2级：每日评估2次。"));
        forms.add(def("commitSuicideForm", "自杀风险评估表", "commitSuicideScore",
            "新入院：连续评估三天；≥6分：每日评估；0-5分：每周二评估。"
                + "病情波动时、出院前：再次评估。（事件类再评估不参与本页自动判断）"));
        forms.add(def("toleranceForm", "肠内营养耐受性评分表（适用于胃管鼻饲泵入者）", "toleranceScoreV2",
            "首次评估：首次启动肠内营养4小时左右评估；当班结束的肠内营养，在肠内营养结束之前评估（需并完成速度和措施填写）；"
                + "当班班次未进行肠内营养的，则不需要进行肠内营养评分。"));
        forms.add(def("sggrfkcsForm", "三管感染防控措施依从性监测", null,
            "安置有尿管者，每日评估；安置有中心静脉导管、PICC、PORT导管者，每日评估；"
                + "安置有经口气管插管且使用呼吸机者，或者安置有气切导管且使用呼吸机者，每日评估；"
                + "安置有经口气管插管或者气切导管者，脱离呼吸机48小时内，须每日评估，持续带管状态，脱离呼吸机超过48小时，则不再评估；"
                + "若带管状态下，再次使用呼吸机，则每日评估，再次脱离呼吸机48小时内评估，超过48小时则不再评估。"
                + "（提取来源：管道管理 tubeExe；呼吸机使用取观察项 param_XiYangTuJing 有创/无创）"));
        return forms;
    }

    private static FormDef def(String key, String title, String scoreType, String ruleText) {
        FormDef f = new FormDef();
        f.setKey(key);
        f.setTitle(title);
        f.setScoreType(scoreType);
        f.setRuleText(ruleText);
        return f;
    }

    public AssessmentPendingResponse build() {
        Instant now = Instant.now();
        Date nowDate = Date.from(now);
        List<FormDef> forms = formDefs();

        // ── 1. 当前在科患者（以 now 为基准，对齐 HandoverReportController 筛选） ──
        Criteria admissionCriteria = new Criteria().orOperator(
            Criteria.where("icuAdmissionTime").lte(nowDate),
            new Criteria().andOperator(Criteria.where("icuAdmissionTime").exists(false),
                Criteria.where("admissionTime").lte(nowDate)),
            new Criteria().andOperator(Criteria.where("icuAdmissionTime").is(null),
                Criteria.where("admissionTime").lte(nowDate))
        );
        Criteria dischargeCriteria = new Criteria().orOperator(
            Criteria.where("icuDischargeTime").exists(false),
            Criteria.where("icuDischargeTime").is(null),
            Criteria.where("icuDischargeTime").gt(nowDate)
        );
        Query patientQuery = new Query(new Criteria().andOperator(
            admissionCriteria,
            dischargeCriteria,
            Criteria.where("status").ne("invalid")
        ));
        List<Document> patientDocs = mongoTemplate.find(patientQuery, Document.class, "patient");

        // pid 反查索引：评分记录的 pid 可能是 id/_id/pid/hisPid 中任一值
        Map<String, String> keyToPrimary = new LinkedHashMap<>();
        List<PatientRow> patients = new ArrayList<>();
        Map<String, Long> admissionMsByPid = new HashMap<>();
        for (Document doc : patientDocs) {
            String primary = firstNonBlank(str(doc.get("id")), str(doc.get("_id")));
            if (primary == null) continue;

            PatientRow row = new PatientRow();
            row.setId(primary);
            row.setName(firstNonBlank(str(doc.get("name")), str(doc.get("patientName")), "—"));
            row.setBed(firstNonBlank(str(doc.get("hisBed")), str(doc.get("bedNo")), str(doc.get("bed")), "—"));
            Object admissionRaw = doc.get("icuAdmissionTime") != null ? doc.get("icuAdmissionTime") : doc.get("admissionTime");
            row.setAdmissionTime(formatTime(admissionRaw));
            patients.add(row);

            double admMs = HljldUtils.databaseTimeValue(admissionRaw);
            admissionMsByPid.put(primary, Double.isNaN(admMs) ? null : (long) admMs);

            for (String key : new String[]{str(doc.get("id")), str(doc.get("_id")),
                    str(doc.get("pid")), str(doc.get("hisPid")), str(doc.get("patientId"))}) {
                if (key != null) keyToPrimary.putIfAbsent(key, primary);
            }
        }

        // 床号升序（数值序）：Mongo 对 hisBed 是字符串排序（"2" 会排在 "19" 后），
        // 不能依赖，改在内存按数字段数值比较排序
        patients.sort(AssessmentPendingService::compareBed);

        AssessmentPendingResponse response = new AssessmentPendingResponse();
        response.setGeneratedAt(OffsetDateTime.now(ZONE).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME));
        response.setPatients(patients);
        response.setForms(forms);

        Map<String, Map<String, Cell>> cells = new LinkedHashMap<>();
        if (keyToPrimary.isEmpty()) {
            response.setCells(cells);
            return response;
        }
        Set<String> candidateKeys = keyToPrimary.keySet();

        // ── 2. 评分记录：一次查回全部 pid × 各 scoreType（三管等非量表表单无 scoreType，跳过） ──
        List<String> scoreTypes = new ArrayList<>();
        for (FormDef f : forms) {
            if (f.getScoreType() != null && !f.getScoreType().isEmpty()) scoreTypes.add(f.getScoreType());
        }
        Query scoreQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("scoreType").in(scoreTypes)
            .and("valid").is(true));
        scoreQuery.fields()
            .include("pid").include("time").include("scoreType")
            .include("total").include("conclusion").include("incontinenceScore");
        List<Score> scores = mongoTemplate.find(scoreQuery, Score.class, "score");

        // primaryPid → scoreType → 按 time 倒序的记录
        Map<String, Map<String, List<Score>>> scoresByPid = new HashMap<>();
        for (Score s : scores) {
            String primary = keyToPrimary.get(s.getPid());
            if (primary == null || s.getScoreType() == null) continue;
            double ms = HljldUtils.databaseTimeValue(s.getTime());
            if (Double.isNaN(ms)) continue; // 解析失败的记录不参与判定
            scoresByPid.computeIfAbsent(primary, k -> new HashMap<>())
                .computeIfAbsent(s.getScoreType(), k -> new ArrayList<>())
                .add(s);
        }
        Comparator<Score> desc = Comparator.comparingDouble(
            (Score s) -> HljldUtils.databaseTimeValue(s.getTime())).reversed();
        scoresByPid.values().forEach(byType -> byType.values().forEach(list -> list.sort(desc)));

        // ── 3. 肠内营养执行（drugExe，回看7天，区间相交） ──
        // 先用空上下文取当前班次窗口
        AssessmentRuleEngine.RuleContext shiftProbe =
            AssessmentRuleEngine.RuleContext.build(now, null, false, null);
        Date lookbackStart = new Date(now.toEpochMilli() - ENTERAL_LOOKBACK_MS);
        Date shiftEndDate = new Date(shiftProbe.shiftEndMs);
        Date shiftStartDate = new Date(shiftProbe.shiftStartMs);

        Criteria enteralOverlap = new Criteria().andOperator(
            Criteria.where("startTime").lte(shiftEndDate),
            new Criteria().orOperator(
                Criteria.where("endTime").exists(false),
                Criteria.where("endTime").is(null),
                Criteria.where("endTime").gte(lookbackStart))
        );
        Query drugQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("status").ne("invalid")
            .andOperator(enteralOverlap));
        drugQuery.fields().include("pid").include("startTime").include("endTime")
            .include("methodCode").include("drugList");
        List<Document> drugDocs = mongoTemplate.find(drugQuery, Document.class, "drugExe");

        List<Document> drugMethods = mongoTemplate.find(
            new Query(Criteria.where("valid").ne(false)), Document.class, "configDrugMethod");

        // ── 4. 肠内营养泵入（bedside 当前班次） ──
        Query pumpQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("code").is("param_YaoStomach_in_hour")
            .and("time").gte(shiftStartDate).lt(shiftEndDate)
            .and("valid").ne(false));
        pumpQuery.fields().include("pid").include("time");
        List<Document> pumpDocs = mongoTemplate.find(pumpQuery, Document.class, "bedside");

        // 按 primaryPid 汇总肠内营养执行情况
        Map<String, Boolean> enteralInShiftByPid = new HashMap<>();
        Map<String, Long> firstEnteralByPid = new HashMap<>();
        for (Document d : drugDocs) {
            String primary = keyToPrimary.get(str(d.get("pid")));
            if (primary == null || !isEnteralExec(d, drugMethods)) continue;
            double startMs = HljldUtils.databaseTimeValue(d.get("startTime"));
            if (Double.isNaN(startMs)) continue;
            double endMs = HljldUtils.databaseTimeValue(d.get("endTime"));
            boolean overlapShift = startMs <= shiftProbe.shiftEndMs
                && (Double.isNaN(endMs) || endMs >= shiftProbe.shiftStartMs);
            if (overlapShift) enteralInShiftByPid.put(primary, true);
            if (startMs >= now.toEpochMilli() - ENTERAL_LOOKBACK_MS && startMs <= shiftProbe.shiftEndMs) {
                firstEnteralByPid.merge(primary, (long) startMs, Math::min);
            }
        }
        for (Document d : pumpDocs) {
            String primary = keyToPrimary.get(str(d.get("pid")));
            if (primary == null) continue;
            double t = HljldUtils.databaseTimeValue(d.get("time"));
            if (Double.isNaN(t)) continue;
            enteralInShiftByPid.put(primary, true);
            if (t >= now.toEpochMilli() - ENTERAL_LOOKBACK_MS && t <= shiftProbe.shiftEndMs) {
                firstEnteralByPid.merge(primary, (long) t, Math::min);
            }
        }

        // ── 6. 三管感染防控（sggrfkcsForm）：tubeExe 置管 + bedside 吸氧途径 + 本护理日三管记录 ──

        // 6.1 管道管理：尿管 / 中心静脉导管·PICC·PORT / 气管插管·气切（在管与否在内存按起止时间判定）
        Set<String> tubeTypes = new LinkedHashSet<>();
        tubeTypes.addAll(TUBE_URINARY);
        tubeTypes.addAll(TUBE_VASCULAR);
        tubeTypes.addAll(TUBE_AIRWAY);
        Query tubeQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("type").in(tubeTypes)
            .and("valid").ne(false)
            .and("status").ne("invalid"));
        tubeQuery.fields()
            .include("pid").include("type").include("startTime").include("endTime");
        List<Document> tubeDocs = mongoTemplate.find(tubeQuery, Document.class, "tubeExe");

        // 6.2 观察项吸氧途径（呼吸机使用判定）：有创/无创=使用呼吸机，按 time 升序回看14天
        // 注意：同一字段的 gte/lte 必须链在同一个 and("time") 上，重复 and("time") 会因
        // Document 不能有重复键抛 InvalidMongoDbApiUsageException
        Query ventQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("code").is("param_XiYangTuJing")
            .and("time").gte(new Date(now.toEpochMilli() - VENT_LOOKBACK_MS)).lte(nowDate)
            .and("valid").ne(false));
        ventQuery.fields().include("pid").include("time").include("strVal");
        ventQuery.with(Sort.by(Sort.Direction.ASC, "time"));
        List<Document> ventDocs = mongoTemplate.find(ventQuery, Document.class, "bedside");

        // 6.3 本护理日三管记录：recordDate 存量有 "yyyy-MM-dd" 与 "yyyy-MM-ddTHH:mm" 两种格式，
        //     按字典序区间匹配 [护理日, 自然日+1)（00:00–07:00 归前一护理日，自然日=护理日+1）
        LocalDate ndDate = now.atZone(ZONE).minusHours(7).toLocalDate();
        LocalDate calDate = now.atZone(ZONE).toLocalDate();
        Query sgRecordQuery = new Query(Criteria.where("pid").in(candidateKeys)
            .and("valid").is(true)
            .and("recordDate").gte(ndDate.toString()).lt(calDate.plusDays(1).toString()));
        sgRecordQuery.fields().include("pid").include("recordDate").include("createdAt");
        List<Document> sgRecordDocs = mongoTemplate.find(sgRecordQuery, Document.class, "sggrfkcsRecord");

        // 6.4 组装每患者在管状态
        long nowMs = now.toEpochMilli();
        Map<String, Boolean> urinaryByPid = new HashMap<>();
        Map<String, Boolean> vascularByPid = new HashMap<>();
        Map<String, Boolean> airwayByPid = new HashMap<>();
        for (Document d : tubeDocs) {
            String primary = keyToPrimary.get(str(d.get("pid")));
            if (primary == null) continue;
            String type = str(d.get("type"));
            if (type == null) continue;
            double startMs = HljldUtils.databaseTimeValue(d.get("startTime"));
            double endMs = HljldUtils.databaseTimeValue(d.get("endTime"));
            // 在管 = 置入时间≤当前（缺失视为早已置入）且 无拔管记录（有 endTime 即表示已拔管）
            boolean active = (Double.isNaN(startMs) || startMs <= nowMs)
                && Double.isNaN(endMs);
            if (!active) continue;
            if (TUBE_URINARY.contains(type)) urinaryByPid.put(primary, true);
            else if (TUBE_VASCULAR.contains(type)) vascularByPid.put(primary, true);
            else if (TUBE_AIRWAY.contains(type)) airwayByPid.put(primary, true);
        }

        // 6.5 组装每患者呼吸机状态（读数已按 time 升序）
        Map<String, List<Document>> ventByPid = new LinkedHashMap<>();
        for (Document d : ventDocs) {
            String primary = keyToPrimary.get(str(d.get("pid")));
            if (primary == null) continue;
            ventByPid.computeIfAbsent(primary, k -> new ArrayList<>()).add(d);
        }
        Map<String, boolean[]> ventStateByPid = new HashMap<>(); // [onVentNow, hasVent]
        Map<String, Long> weanedAtByPid = new HashMap<>();
        Map<String, Long> firstReadingByPid = new HashMap<>();
        for (Map.Entry<String, List<Document>> e : ventByPid.entrySet()) {
            boolean onVentNow = false;
            boolean hasVent = false;
            long lastVentMs = -1;
            Long weanedAt = null;
            Long firstReading = null;
            for (Document d : e.getValue()) {
                double t = HljldUtils.databaseTimeValue(d.get("time"));
                if (Double.isNaN(t)) continue;
                String v = str(d.get("strVal"));
                if (v == null || v.isEmpty()) continue; // 空值读数不参与状态机
                if (firstReading == null) firstReading = (long) t;
                if (VENT_VALUES.contains(v)) {
                    hasVent = true;
                    onVentNow = true;
                    lastVentMs = (long) t;
                    weanedAt = null; // 再次上机：脱机时刻重置
                } else {
                    if (lastVentMs >= 0 && weanedAt == null) weanedAt = (long) t;
                    onVentNow = false;
                }
            }
            ventStateByPid.put(e.getKey(), new boolean[]{onVentNow, hasVent});
            if (weanedAt != null) weanedAtByPid.put(e.getKey(), weanedAt);
            if (firstReading != null) firstReadingByPid.put(e.getKey(), firstReading);
        }

        // 6.6 组装本护理日三管记录（保留最新 createdAt 作展示时间）
        Set<String> sgPidsWithRecord = new HashSet<>();
        Map<String, Object> sgLatestCreatedAt = new HashMap<>();
        for (Document d : sgRecordDocs) {
            String primary = keyToPrimary.get(str(d.get("pid")));
            if (primary == null) continue;
            sgPidsWithRecord.add(primary);
            double t = HljldUtils.databaseTimeValue(d.get("createdAt"));
            if (Double.isNaN(t)) continue;
            Object prev = sgLatestCreatedAt.get(primary);
            double prevMs = prev == null ? Double.NaN : HljldUtils.databaseTimeValue(prev);
            if (Double.isNaN(prevMs) || t > prevMs) sgLatestCreatedAt.put(primary, d.get("createdAt"));
        }

        // ── 5. 逐患者 × 8 表单计算 ──
        for (PatientRow row : patients) {
            String pid = row.getId();
            Map<String, List<Score>> byType = scoresByPid.getOrDefault(pid, Collections.emptyMap());
            AssessmentRuleEngine.RuleContext ctx = AssessmentRuleEngine.RuleContext.build(
                now,
                admissionMsByPid.get(pid),
                Boolean.TRUE.equals(enteralInShiftByPid.get(pid)),
                firstEnteralByPid.get(pid));

            boolean[] ventState = ventStateByPid.get(pid);
            AssessmentRuleEngine.SggrfkcsInput sgInput = new AssessmentRuleEngine.SggrfkcsInput(
                Boolean.TRUE.equals(urinaryByPid.get(pid)),
                Boolean.TRUE.equals(vascularByPid.get(pid)),
                Boolean.TRUE.equals(airwayByPid.get(pid)),
                ventState != null && ventState[0],
                ventState != null && ventState[1],
                weanedAtByPid.get(pid),
                firstReadingByPid.get(pid),
                sgPidsWithRecord.contains(pid),
                formatTime(sgLatestCreatedAt.get(pid)));

            Map<String, Cell> rowCells = new LinkedHashMap<>();
            for (FormDef f : forms) {
                if ("sggrfkcsForm".equals(f.getKey())) {
                    rowCells.put(f.getKey(), AssessmentRuleEngine.sggrfkcs(sgInput, ctx));
                    continue;
                }
                List<Score> records = byType.getOrDefault(f.getScoreType(), Collections.emptyList());
                rowCells.put(f.getKey(), evaluate(f.getKey(), records, ctx));
            }
            cells.put(pid, rowCells);
        }

        response.setCells(cells);
        log.info("[assessment-pending] patients={}, scores={}, cells={}",
            patients.size(), scores.size(), cells.size());
        return response;
    }

    private Cell evaluate(String formKey, List<Score> records, AssessmentRuleEngine.RuleContext ctx) {
        switch (formKey) {
            case "bradenForm": return AssessmentRuleEngine.braden(records, ctx);
            case "patientFallDangerForm": return AssessmentRuleEngine.morse(records, ctx);
            case "baetheiForm": return AssessmentRuleEngine.barthel(records, ctx);
            case "unPlannedCGZYYForm": return AssessmentRuleEngine.extubation(records, ctx);
            case "IADForm": return AssessmentRuleEngine.iad(records, ctx);
            case "commitSuicideForm": return AssessmentRuleEngine.suicide(records, ctx);
            case "toleranceForm": return AssessmentRuleEngine.tolerance(records, ctx);
            default: return new Cell(AssessmentRuleEngine.STATUS_PENDING, "未知表单", null, null, null);
        }
    }

    /** 肠内营养执行判定：方法配置 inChannel=胃肠；方法缺失时按药名“肠内营养”兜底 */
    private boolean isEnteralExec(Document exec, List<Document> methods) {
        String methodCode = str(exec.get("methodCode"));
        if (methodCode != null && !methodCode.isEmpty()) {
            Document method = HljldUtils.findDrugMethod(methodCode, methods);
            if (method != null) {
                return "胃肠".equals(str(method.get("inChannel")));
            }
        }
        String drugName = HljldUtils.drugDisplayName(exec);
        return !drugName.isEmpty() && HljldUtils.ENTERAL_NUTRITION_PATTERN.matcher(drugName).find();
    }

    private static String formatTime(Object value) {
        double ms = HljldUtils.databaseTimeValue(value);
        if (Double.isNaN(ms)) return value == null ? null : String.valueOf(value);
        return OffsetDateTime.ofInstant(Instant.ofEpochMilli((long) ms), ZONE).format(TIME_FMT);
    }

    /**
     * 床号升序比较：连续数字段按数值比（"2" < "10"），其余字符按字典序，
     * 前缀相同则短者在前。兼容纯数字床号与带文字床号（如 "抢2"）。
     */
    private static int compareBed(PatientRow a, PatientRow b) {
        String x = a.getBed() == null ? "" : a.getBed();
        String y = b.getBed() == null ? "" : b.getBed();
        int i = 0, j = 0;
        while (i < x.length() && j < y.length()) {
            char cx = x.charAt(i), cy = y.charAt(j);
            if (Character.isDigit(cx) && Character.isDigit(cy)) {
                int si = i, sj = j;
                while (i < x.length() && Character.isDigit(x.charAt(i))) i++;
                while (j < y.length() && Character.isDigit(y.charAt(j))) j++;
                String nx = stripLeadingZeros(x.substring(si, i));
                String ny = stripLeadingZeros(y.substring(sj, j));
                int cmp = nx.length() != ny.length()
                    ? Integer.compare(nx.length(), ny.length())
                    : nx.compareTo(ny);
                if (cmp != 0) return cmp;
            } else {
                if (cx != cy) return Character.compare(cx, cy);
                i++;
                j++;
            }
        }
        return Integer.compare(x.length() - i, y.length() - j);
    }

    /** 去掉数字串前导零（保留至少一位），供数值长度比较 */
    private static String stripLeadingZeros(String s) {
        int k = 0;
        while (k < s.length() - 1 && s.charAt(k) == '0') k++;
        return s.substring(k);
    }

    private static String str(Object v) {
        if (v == null) return null;
        String s = String.valueOf(v).trim();
        return s.isEmpty() || "null".equals(s) ? null : s;
    }

    private static String firstNonBlank(String... values) {
        for (String v : values) {
            if (v != null && !v.trim().isEmpty()) return v.trim();
        }
        return null;
    }
}
