package com.smartcare.backend.controller;

import java.util.*;
import org.bson.Document;
import org.bson.types.ObjectId;
import org.springframework.data.domain.Sort;
import org.springframework.data.mongodb.core.MongoTemplate;
import org.springframework.data.mongodb.core.query.Criteria;
import org.springframework.data.mongodb.core.query.Query;
import org.springframework.data.mongodb.core.query.Update;
import org.springframework.format.annotation.DateTimeFormat;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import com.smartcare.backend.config.DatacenterMongo;
import com.smartcare.backend.service.IadEventService;

@RestController
@RequestMapping("/api/v1/icu/handover-report")
@CrossOrigin(origins = {"*"})
public class HandoverReportController {

    private final MongoTemplate mongoTemplate;
    private final DatacenterMongo datacenterMongo;
    private final IadEventService iadEventService;

    /** DataCenter 库中医嘱集合候选名称（VI_ICU_ZYYZ 同步） */
    private static final String[] ORDER_COLLECTIONS = {"order", "orders", "VI_ICU_ZYYZ", "vi_icu_zyyz"};

    /**
     * 交班风险指标对应的 score 集合 scoreType（与床头卡量表一致）：
     * 压力性损伤=bradenScore，跌倒/坠床=patientFallDangerLJRMYY，意外拔管=unPlannedCGZYYScore，
     * 自杀=commitSuicideScore，失禁性皮炎=incontinenceScore（已改走对端接口，仅作调阅失败时的降级口径）。
     */
    private static final String[] RISK_SCORE_TYPES = {
        "bradenScore", "patientFallDangerLJRMYY", "unPlannedCGZYYScore",
        "commitSuicideScore", "incontinenceScore"
    };

    public HandoverReportController(MongoTemplate mongoTemplate, DatacenterMongo datacenterMongo,
                                    IadEventService iadEventService) {
        this.mongoTemplate = mongoTemplate;
        this.datacenterMongo = datacenterMongo;
        this.iadEventService = iadEventService;
    }

    @GetMapping("/daily")
    public ResponseEntity<Map<String, Object>> daily(
            @RequestParam(required = false) String department,
            @RequestParam(required = false) String departmentCode,
            @RequestParam @DateTimeFormat(pattern = "yyyy-MM-dd") Date reportDate) {

        Calendar cal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        cal.setTime(reportDate);
        cal.set(Calendar.HOUR_OF_DAY, 0);
        cal.set(Calendar.MINUTE, 0);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        Date dayStart = cal.getTime();
        cal.add(Calendar.DAY_OF_MONTH, 1);
        Date dayEnd = cal.getTime();

        // 科室 OR 匹配
        List<Criteria> departmentOr = new ArrayList<>();
        if (department != null && !department.trim().isEmpty()) {
            departmentOr.add(Criteria.where("dept").is(department.trim()));
            departmentOr.add(Criteria.where("deptCode").is(department.trim()));
        }
        if (departmentCode != null && !departmentCode.trim().isEmpty()) {
            departmentOr.add(Criteria.where("deptCode").is(departmentCode.trim()));
            departmentOr.add(Criteria.where("dept").is(departmentCode.trim()));
        }

        Criteria departmentCriteria = departmentOr.isEmpty()
            ? new Criteria()
            : new Criteria().orOperator(departmentOr.toArray(new Criteria[0]));

        // 夜班延续到次日08:00，需要将查询范围扩展到次日08:00
        // 否则00:00~08:00之间入科的患者会被漏掉
        Calendar nightEndCal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        nightEndCal.setTime(dayEnd);
        nightEndCal.set(Calendar.HOUR_OF_DAY, 8);
        nightEndCal.set(Calendar.MINUTE, 0);
        nightEndCal.set(Calendar.SECOND, 0);
        nightEndCal.set(Calendar.MILLISECOND, 0);
        Date nightEnd = nightEndCal.getTime();

        Criteria admissionCriteria = new Criteria().orOperator(
            Criteria.where("icuAdmissionTime").lt(nightEnd),
            new Criteria().andOperator(Criteria.where("icuAdmissionTime").exists(false), Criteria.where("admissionTime").lt(nightEnd))
        );

        // 出科时间回溯 48h：重返ICU 需要比对上一次出科时间
        // （同一患者多次入科会产生多条 patient 记录）
        Calendar returnLookbackCal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        returnLookbackCal.setTime(dayStart);
        returnLookbackCal.add(Calendar.HOUR_OF_DAY, -48);
        Date returnLookbackStart = returnLookbackCal.getTime();

        Criteria dischargeCriteria = new Criteria().orOperator(
            Criteria.where("icuDischargeTime").exists(false),
            Criteria.where("icuDischargeTime").is(null),
            Criteria.where("icuDischargeTime").gte(returnLookbackStart)
        );

        // 作废记录（status=invalid）必须排除：patient 集合没有 valid 字段，
        // 有效性统一由 status 表达（admitted / discharged / invalid）。
        // 之前漏了这条过滤，导致被作废的入科记录（如误录入）照常出现在报表与统计里。
        // 注：$ne 对「缺失 status 字段」的文档是放行的（undefined != "invalid"），不会误杀历史数据。
        Query patientQuery = new Query(new Criteria().andOperator(
            departmentCriteria,
            admissionCriteria,
            dischargeCriteria,
            Criteria.where("status").ne("invalid")
        ));
        patientQuery.with(Sort.by(Sort.Direction.ASC, "hisBed"));
        List<Document> patientDocs = mongoTemplate.find(patientQuery, Document.class, "patient");

        // bedside records: 查询前天08:00到次日08:00（覆盖夜班生命体征提取）
        // dayStart 是北京时间当天00:00（UTC = 前一天16:00）
        // 需要查询到次日北京时间08:00（即当天UTC 00:00）
        Calendar bedsideStartCal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        bedsideStartCal.setTime(dayStart);
        bedsideStartCal.add(Calendar.DAY_OF_MONTH, -2); // 前天00:00 北京时间
        bedsideStartCal.set(Calendar.HOUR_OF_DAY, 8);
        bedsideStartCal.set(Calendar.MINUTE, 0);
        bedsideStartCal.set(Calendar.SECOND, 0);
        bedsideStartCal.set(Calendar.MILLISECOND, 0);
        Date bedsideStart = bedsideStartCal.getTime();

        Calendar bedsideEndCal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        bedsideEndCal.setTime(dayStart);
        bedsideEndCal.add(Calendar.DAY_OF_MONTH, 1); // 次日00:00 北京时间
        bedsideEndCal.set(Calendar.HOUR_OF_DAY, 8);  // 次日08:00 北京时间
        bedsideEndCal.set(Calendar.MINUTE, 0);
        bedsideEndCal.set(Calendar.SECOND, 0);
        bedsideEndCal.set(Calendar.MILLISECOND, 0);
        Date bedsideEnd = bedsideEndCal.getTime();

        Query bedsideQuery = new Query();
        bedsideQuery.addCriteria(Criteria.where("time").gte(bedsideStart).lt(bedsideEnd));
        bedsideQuery.with(Sort.by(Sort.Direction.ASC, "time"));
        List<Document> bedsideDocs = mongoTemplate.find(bedsideQuery, Document.class, "bedside");

        // blood sugar
        Query bsQuery = new Query();
        bsQuery.addCriteria(Criteria.where("time").gte(dayStart).lt(dayEnd).and("valid").ne(false));
        bsQuery.with(Sort.by(Sort.Direction.ASC, "time"));
        List<Document> bsDocs = mongoTemplate.find(bsQuery, Document.class, "bloodSugar");

        // nurse records
        Query nurseQuery = new Query();
        nurseQuery.addCriteria(Criteria.where("time").gte(dayStart).lt(dayEnd).and("valid").ne(false));
        nurseQuery.with(Sort.by(Sort.Direction.ASC, "time"));
        List<Document> nurseDocs = mongoTemplate.find(nurseQuery, Document.class, "nurseRecords");

        // nurse accounts
        Query acctQuery = new Query();
        acctQuery.addCriteria(Criteria.where("profession").in(Arrays.asList("Nurse", "NurseLeader", "Matron", "PracticeNurse"))
            .and("valid").ne("invalid"));
        List<Document> acctDocs = mongoTemplate.find(acctQuery, Document.class, "account");

        // tube executions：置管事件按 startTime 取（48h 回溯供「拔管后48h再插管」比对）
        // 拔管事件（气管导管拔管）按 endTime 取，因此必须同时放行 endTime 落在报表窗口内的记录；
        // 否则「48h 之前置管、报表当天拔除」的导管会因 startTime 超出回溯窗口而取不到，
        // 导致拔管指标漏统。endTime 字段缺失的记录不会匹配 endTime 窗口（$gte 不匹配缺失字段）。
        Calendar tubeCal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        tubeCal.setTime(dayStart);
        tubeCal.add(Calendar.HOUR_OF_DAY, -48);
        Date tubeStart = tubeCal.getTime();

        Criteria tubeStartWindow = Criteria.where("startTime").gte(tubeStart).lt(dayEnd);
        Criteria tubeEndWindow = Criteria.where("endTime").gte(dayStart).lt(nightEnd);
        Query tubeQuery = new Query(new Criteria().andOperator(
            new Criteria().orOperator(tubeStartWindow, tubeEndWindow),
            Criteria.where("valid").ne(false),
            Criteria.where("status").ne("invalid")));
        tubeQuery.with(Sort.by(Sort.Direction.ASC, "startTime"));
        List<Document> tubeDocs = mongoTemplate.find(tubeQuery, Document.class, "tubeExe");

        // orders: 医嘱（DataCenter 库 VI_ICU_ZYYZ 同步到 MongoDB order 集合）
        // 需覆盖开始时间（新增）或结束时间（解除）落在班次范围内的医嘱
        List<Document> orderDocs = loadOrders(dayStart, nightEnd);

        // score 风险评估：床头卡同源 5 类量表。time 为字符串，班次时间过滤放前端；
        // score.pid 可能是 id/_id/pid/hisPid/patientId 任一键，按科内患者全部别名召回。
        Set<String> scorePidKeys = new LinkedHashSet<>();
        for (Document patientDoc : patientDocs) {
            for (Object rawKey : new Object[]{
                    patientDoc.get("nurseRecordPid"), patientDoc.get("id"), patientDoc.get("_id"),
                    patientDoc.get("pid"), patientDoc.get("patientId"), patientDoc.get("hisPid")}) {
                String key = stringValue(rawKey);
                if (!key.isEmpty()) {
                    scorePidKeys.add(key);
                }
            }
        }
        List<Document> scoreDocs = Collections.emptyList();
        if (!scorePidKeys.isEmpty()) {
            Query scoreQuery = new Query(new Criteria().andOperator(
                Criteria.where("pid").in(scorePidKeys),
                Criteria.where("scoreType").in(RISK_SCORE_TYPES),
                Criteria.where("valid").ne(false)));
            scoreQuery.with(Sort.by(Sort.Direction.ASC, "time"));
            scoreDocs = mongoTemplate.find(scoreQuery, Document.class, "score");
        }

        // draft - 使用当天范围查询，避免Date精确匹配时区问题
        Query draftQuery = new Query();
        draftQuery.addCriteria(new Criteria().andOperator(
            Criteria.where("departmentId").is(department != null ? department : departmentCode),
            Criteria.where("reportDate").gte(dayStart).lt(dayEnd)
        ));
        Document draftDoc = mongoTemplate.findOne(draftQuery, Document.class, "handoverDrafts");

        // 失禁性皮炎：对端护理系统接口调阅（报表日+次日两天，班次过滤在前端）。
        // 仅在调阅成功时下发 iadEvents 字段；失败时不下发，前端降级回 score 口径。
        List<Map<String, Object>> iadEvents = iadEventService.fetchEvents(reportDate);

        System.out.println("[HANDOVER] department=" + department + ", departmentCode=" + departmentCode
            + ", dayStart=" + dayStart + ", dayEnd=" + dayEnd
            + ", patients=" + patientDocs.size() + ", bedside=" + bedsideDocs.size()
            + ", bloodSugar=" + bsDocs.size() + ", nurseRecords=" + nurseDocs.size()
            + ", nurseAccounts=" + acctDocs.size() + ", tubeExecutions=" + tubeDocs.size()
            + ", orders=" + orderDocs.size() + ", scores=" + scoreDocs.size()
            + ", iadEvents=" + (iadEvents != null ? iadEvents.size() : "unavailable"));

        Map<String, Object> snapshot = new LinkedHashMap<>();
        snapshot.put("departmentId", department != null ? department : departmentCode);
        snapshot.put("departmentName", department != null ? department : departmentCode);
        snapshot.put("reportDate", reportDate);
        snapshot.put("patients", normalizePatientDocuments(patientDocs));
        snapshot.put("bedsideRecords", normalizeDocuments(bedsideDocs));
        snapshot.put("bloodSugarRecords", normalizeDocuments(bsDocs));
        snapshot.put("orders", normalizeDocuments(orderDocs));
        snapshot.put("scoreRecords", normalizeDocuments(scoreDocs));
        if (iadEvents != null) {
            snapshot.put("iadEvents", iadEvents);
        }
        snapshot.put("tubeExecutions", normalizeDocuments(tubeDocs));
        snapshot.put("nurseRecords", normalizeDocuments(nurseDocs));
        snapshot.put("nurseAccounts", normalizeAccountDocuments(acctDocs));
        snapshot.put("draft", draftDoc != null
            ? normalizeUtcValue(draftDoc)
            : normalizeUtcValue(new Document(defaultDraft(department != null ? department : departmentCode, reportDate))));

        return ResponseEntity.ok(snapshot);
    }

    /**
     * 加载医嘱数据。
     * 来源：DataCenter 库 VI_ICU_ZYYZ 表（MongoDB 医嘱集合）。
     * 加载与 [windowStart, windowEnd) 有交集的医嘱：
     * orderTime 早于 windowEnd，且未停止（stopTime 为空）或停止时间不早于 windowStart。
     * 以覆盖跨日在用的长期医嘱（膀胱冲洗等按班次展示）及停止事件（多重耐药菌床旁隔离解除）。
     */
    private List<Document> loadOrders(Date windowStart, Date windowEnd) {
        try {
            Criteria timeCriteria = new Criteria().andOperator(
                Criteria.where("orderTime").lt(windowEnd),
                new Criteria().orOperator(
                    Criteria.where("stopTime").is(null),
                    Criteria.where("stopTime").gte(windowStart)
                )
            );
            Query orderQuery = new Query(timeCriteria);
            orderQuery.with(Sort.by(Sort.Direction.ASC, "orderTime"));
            // DataCenter 库中医嘱集合名称在不同环境可能不同，依次尝试
            for (String collection : ORDER_COLLECTIONS) {
                List<Document> docs = datacenterMongo.find(orderQuery, Document.class, collection);
                if (!docs.isEmpty()) {
                    System.out.println("[HANDOVER] orders loaded from DataCenter." + collection + ": " + docs.size());
                    return docs;
                }
            }
            return Collections.emptyList();
        } catch (Exception e) {
            System.out.println("[HANDOVER] load orders failed: " + e.getMessage());
            return Collections.emptyList();
        }
    }

    /**
     * 字段级补丁保存，支持并发修改。
     * 不再使用整份PUT覆盖。
     */
    @SuppressWarnings("unchecked")
    @PatchMapping("/draft")
    public ResponseEntity<?> patchDraft(@RequestBody Map<String, Object> body) {
        String departmentId = String.valueOf(body.getOrDefault("departmentId", ""));
        Date reportDate = parseDate(body.get("reportDate"));
        Integer baseVersion = (Integer) body.getOrDefault("baseVersion", 0);
        List<Map<String, Object>> changes = (List<Map<String, Object>>) body.getOrDefault("changes", Collections.emptyList());

        if (changes.isEmpty()) {
            Map<String, Object> error = new LinkedHashMap<>();
            error.put("error", "未提供任何修改");
            return ResponseEntity.badRequest().body(error);
        }

        // 计算当天范围
        Calendar cal = Calendar.getInstance(TimeZone.getTimeZone("Asia/Shanghai"));
        cal.setTime(reportDate);
        cal.set(Calendar.HOUR_OF_DAY, 0);
        cal.set(Calendar.MINUTE, 0);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        Date dayStart = cal.getTime();
        cal.add(Calendar.DAY_OF_MONTH, 1);
        Date dayEnd = cal.getTime();

        // 查找现有草稿 - 使用当天范围查询
        Query query = new Query();
        query.addCriteria(new Criteria().andOperator(
            Criteria.where("departmentId").is(departmentId),
            Criteria.where("reportDate").gte(dayStart).lt(dayEnd)
        ));
        Document existing = mongoTemplate.findOne(query, Document.class, "handoverDrafts");

        // 版本检查
        if (existing != null) {
            Integer currentVersion = (Integer) existing.getOrDefault("version", 0);
            if (baseVersion != null && !baseVersion.equals(currentVersion)) {
                Map<String, Object> error = new LinkedHashMap<>();
                error.put("error", "版本冲突，请刷新后合并");
                error.put("latestDraft", normalizeUtcValue(existing));
                return ResponseEntity.status(409).body(error);
            }
        }

        // 如果草稿不存在，创建默认草稿
        if (existing == null) {
            existing = new Document(defaultDraft(departmentId, reportDate));
            mongoTemplate.insert(existing, "handoverDrafts");
        }

        // 应用所有变更
        Update update = new Update();
        Map<String, Object> fieldVersions = (Map<String, Object>) existing.getOrDefault("fieldVersions", new LinkedHashMap<>());
        boolean hasConflict = false;
        String conflictField = null;

        for (Map<String, Object> change : changes) {
            String type = String.valueOf(change.get("type"));

            switch (type) {
                case "replaceCriticalPatients":
                    applyReplaceCriticalPatients(update, change);
                    break;
                case "setPatientText":
                    if (applySetPatientText(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "patientText." + change.get("rowKey") + "." + change.get("shift");
                    }
                    break;
                case "setManualMetric":
                    if (applySetManualMetric(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "manualMetrics." + change.get("metricKey") + "." + change.get("shift");
                    }
                    break;
                case "setShiftSignature":
                    if (applySetShiftSignature(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "shiftSignatures." + change.get("shift");
                    }
                    break;
                case "setHeadNurseSignature":
                    if (applySetHeadNurseSignature(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "headNurseSignature";
                    }
                    break;
                case "setRemark":
                    if (applySetRemark(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "remarks." + change.get("shift");
                    }
                    break;
                case "setOtherText":
                    if (applySetOtherText(update, change, fieldVersions)) {
                        hasConflict = true;
                        conflictField = "otherTexts." + change.get("shift");
                    }
                    break;
                default:
                    Map<String, Object> error = new LinkedHashMap<>();
                    error.put("error", "未知的变更类型: " + type);
                    return ResponseEntity.badRequest().body(error);
            }
        }

        // 如果有字段级冲突，返回409
        if (hasConflict) {
            Document latest = mongoTemplate.findOne(query, Document.class, "handoverDrafts");
            Map<String, Object> error = new LinkedHashMap<>();
            error.put("error", "字段已被其他用户修改: " + conflictField);
            error.put("latestDraft", normalizeUtcValue(latest));
            return ResponseEntity.status(409).body(error);
        }

        // 递增全局版本号
        update.inc("version", 1);
        update.set("updatedAt", new Date());
        update.set("fieldVersions", fieldVersions);

        // 执行原子更新
        mongoTemplate.updateFirst(query, update, "handoverDrafts");

        // 返回更新后的草稿
        Document updated = mongoTemplate.findOne(query, Document.class, "handoverDrafts");
        return ResponseEntity.ok(normalizeUtcValue(updated));
    }

    /**
     * 替换危重患者选择。
     */
    @SuppressWarnings("unchecked")
    private void applyReplaceCriticalPatients(Update update, Map<String, Object> change) {
        List<String> patientIds = (List<String>) change.getOrDefault("patientIds", Collections.emptyList());
        String selectedBy = String.valueOf(change.getOrDefault("selectedBy", ""));

        List<Map<String, Object>> criticalPatients = new ArrayList<>();
        for (String patientId : patientIds) {
            Map<String, Object> selection = new LinkedHashMap<>();
            selection.put("patientId", patientId);
            selection.put("selectedAt", new Date());
            selection.put("selectedBy", selectedBy);
            criticalPatients.add(selection);
        }

        update.set("criticalPatients", criticalPatients);
    }

    /**
     * 设置患者交班文本。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetPatientText(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String rowKey = String.valueOf(change.get("rowKey"));
        String shift = String.valueOf(change.get("shift"));
        String value = String.valueOf(change.getOrDefault("value", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "patientTexts." + rowKey + "." + shift;
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, value);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    /**
     * 设置手工安全指标。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetManualMetric(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String metricKey = String.valueOf(change.get("metricKey"));
        String shift = String.valueOf(change.get("shift"));
        String value = String.valueOf(change.getOrDefault("value", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "manualMetrics." + metricKey + "." + shift;
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, value);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    /**
     * 设置班次护士签名。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetShiftSignature(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String shift = String.valueOf(change.get("shift"));
        String accountId = String.valueOf(change.getOrDefault("accountId", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "shiftSignatures." + shift;
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, accountId);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    /**
     * 设置护士长签名。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetHeadNurseSignature(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String accountId = String.valueOf(change.getOrDefault("accountId", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "headNurseSignature";
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, accountId);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    /**
     * 设置备注。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetRemark(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String shift = String.valueOf(change.get("shift"));
        String value = String.valueOf(change.getOrDefault("value", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "remarks." + shift;
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, value);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    /**
     * 设置"其它"内容。
     * 返回true表示有字段级冲突。
     */
    @SuppressWarnings("unchecked")
    private boolean applySetOtherText(Update update, Map<String, Object> change, Map<String, Object> fieldVersions) {
        String shift = String.valueOf(change.get("shift"));
        String value = String.valueOf(change.getOrDefault("value", ""));
        Integer expectedVersion = (Integer) change.get("expectedFieldVersion");

        String fieldPath = "otherTexts." + shift;
        Integer currentFieldVersion = (Integer) fieldVersions.getOrDefault(fieldPath, 0);

        // 字段级版本检查
        if (expectedVersion != null && !expectedVersion.equals(currentFieldVersion)) {
            return true;
        }

        // 使用MongoDB嵌套路径更新
        update.set(fieldPath, value);

        // 递增字段版本
        fieldVersions.put(fieldPath, currentFieldVersion + 1);

        return false;
    }

    private Map<String, Object> defaultDraft(String departmentId, Date reportDate) {
        Map<String, Object> draft = new LinkedHashMap<>();
        draft.put("departmentId", departmentId);
        draft.put("reportDate", reportDate);
        draft.put("version", 0);
        draft.put("criticalPatients", new ArrayList<>());
        draft.put("patientTexts", new LinkedHashMap<>());
        draft.put("manualMetrics", new LinkedHashMap<>());
        draft.put("shiftSignatures", new LinkedHashMap<>());
        draft.put("remarks", new LinkedHashMap<>());
        draft.put("otherTexts", new LinkedHashMap<>());
        draft.put("fieldVersions", new LinkedHashMap<>());
        return draft;
    }

    private Date parseDate(Object value) {
        if (value instanceof Date) return (Date) value;
        if (value instanceof String) {
            try { return Date.from(java.time.Instant.parse((String) value)); }
            catch (Exception e) { return new Date(); }
        }
        return new Date();
    }

    @SuppressWarnings("unchecked")
    private Object normalizeUtcValue(Object value) {
        if (value instanceof Date) return ((Date) value).toInstant().toString();
        if (value instanceof ObjectId) return ((ObjectId) value).toHexString();
        if (value instanceof Document) {
            Map<String, Object> result = new LinkedHashMap<>();
            for (Map.Entry<String, Object> entry : ((Document) value).entrySet()) {
                result.put(entry.getKey(), normalizeUtcValue(entry.getValue()));
            }
            return result;
        }
        if (value instanceof Map) {
            Map<String, Object> result = new LinkedHashMap<>();
            for (Map.Entry<?, ?> entry : ((Map<?, ?>) value).entrySet()) {
                result.put(String.valueOf(entry.getKey()), normalizeUtcValue(entry.getValue()));
            }
            return result;
        }
        if (value instanceof List) {
            List<Object> result = new ArrayList<>();
            for (Object item : (List<?>) value) result.add(normalizeUtcValue(item));
            return result;
        }
        return value;
    }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> normalizeDocuments(List<Document> docs) {
        List<Map<String, Object>> result = new ArrayList<>();
        for (Document doc : docs) result.add((Map<String, Object>) normalizeUtcValue(doc));
        return result;
    }

    /**
     * 标准化账户文档，确保 id 字段可用。
     * Mongo 原始账户文档只有 _id，前端按 id 查找护士签名姓名，缺 id 会导致打印时查不到姓名。
     */
    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> normalizeAccountDocuments(List<Document> docs) {
        List<Map<String, Object>> result = new ArrayList<>();
        for (Document doc : docs) {
            Map<String, Object> normalized = (Map<String, Object>) normalizeUtcValue(doc);
            String id = firstNonBlank(
                stringValue(normalized.get("id")),
                stringValue(normalized.get("_id"))
            );
            normalized.put("id", id);
            result.add(normalized);
        }
        return result;
    }

    /**
     * 标准化患者文档，确保生成正确的 id 和 nurseRecordPid（十六进制字符串）。
     * nurseRecordPid 优先级：nurseRecordPid > pid > patientId > id > _id
     */
    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> normalizePatientDocuments(List<Document> docs) {
        List<Map<String, Object>> result = new ArrayList<>();
        for (Document doc : docs) {
            Map<String, Object> normalized = (Map<String, Object>) normalizeUtcValue(doc);

            // 确保 id 字段是可用字符串
            String id = firstNonBlank(
                stringValue(normalized.get("id")),
                stringValue(normalized.get("_id"))
            );
            normalized.put("id", id);

            // nurseRecordPid 优先级：nurseRecordPid > pid > patientId > id > _id
            String nurseRecordPid = firstNonBlank(
                stringValue(normalized.get("nurseRecordPid")),
                stringValue(normalized.get("pid")),
                stringValue(normalized.get("patientId")),
                id
            );
            normalized.put("nurseRecordPid", nurseRecordPid);

            result.add(normalized);
        }
        return result;
    }

    /**
     * 将对象转换为字符串，过滤无效值。
     */
    private String stringValue(Object value) {
        if (value == null) return "";
        String text = String.valueOf(value).trim();
        if (text.isEmpty() || "null".equalsIgnoreCase(text)
            || "undefined".equalsIgnoreCase(text) || "[object Object]".equals(text)) {
            return "";
        }
        return text;
    }

    /**
     * 返回第一个非空字符串。
     */
    private String firstNonBlank(String... values) {
        for (String value : values) {
            if (value != null && !value.trim().isEmpty()) {
                return value.trim();
            }
        }
        return "";
    }
}
