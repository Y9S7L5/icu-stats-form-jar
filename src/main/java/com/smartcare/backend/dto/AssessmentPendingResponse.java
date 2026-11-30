package com.smartcare.backend.dto;

import java.util.List;
import java.util.Map;

/**
 * 重症医学科文书待测表单聚合响应。
 * 行=在科患者，列=7个评估表，cells 以 pid → formKey → 单元格状态索引。
 */
public class AssessmentPendingResponse {

    /** 生成时刻（ISO-8601 带 +08:00 偏移） */
    private String generatedAt;
    private List<PatientRow> patients;
    private List<FormDef> forms;
    /** { pid: { formKey: Cell } } */
    private Map<String, Map<String, Cell>> cells;

    public String getGeneratedAt() { return generatedAt; }
    public void setGeneratedAt(String generatedAt) { this.generatedAt = generatedAt; }
    public List<PatientRow> getPatients() { return patients; }
    public void setPatients(List<PatientRow> patients) { this.patients = patients; }
    public List<FormDef> getForms() { return forms; }
    public void setForms(List<FormDef> forms) { this.forms = forms; }
    public Map<String, Map<String, Cell>> getCells() { return cells; }
    public void setCells(Map<String, Map<String, Cell>> cells) { this.cells = cells; }

    public static class PatientRow {
        private String id;
        private String name;
        private String bed;
        /** 入科时间原始值（前端按需格式化） */
        private String admissionTime;

        public String getId() { return id; }
        public void setId(String id) { this.id = id; }
        public String getName() { return name; }
        public void setName(String name) { this.name = name; }
        public String getBed() { return bed; }
        public void setBed(String bed) { this.bed = bed; }
        public String getAdmissionTime() { return admissionTime; }
        public void setAdmissionTime(String admissionTime) { this.admissionTime = admissionTime; }
    }

    public static class FormDef {
        private String key;
        private String title;
        private String scoreType;
        /** 规则原文（列头悬浮展示，含事件类再评估条款，不参与计算） */
        private String ruleText;

        public String getKey() { return key; }
        public void setKey(String key) { this.key = key; }
        public String getTitle() { return title; }
        public void setTitle(String title) { this.title = title; }
        public String getScoreType() { return scoreType; }
        public void setScoreType(String scoreType) { this.scoreType = scoreType; }
        public String getRuleText() { return ruleText; }
        public void setRuleText(String ruleText) { this.ruleText = ruleText; }
    }

    public static class Cell {
        /** evaluated=已评估 / pending=待评估 / notNeeded=无需评估 */
        private String status;
        /** 待评估/无需评估的原因说明 */
        private String reason;
        /** 最近一次评估的原始 time 字符串 */
        private String lastTime;
        private Integer lastTotal;
        private String lastConclusion;

        public Cell() {
        }

        public Cell(String status, String reason, String lastTime, Integer lastTotal, String lastConclusion) {
            this.status = status;
            this.reason = reason;
            this.lastTime = lastTime;
            this.lastTotal = lastTotal;
            this.lastConclusion = lastConclusion;
        }

        public String getStatus() { return status; }
        public void setStatus(String status) { this.status = status; }
        public String getReason() { return reason; }
        public void setReason(String reason) { this.reason = reason; }
        public String getLastTime() { return lastTime; }
        public void setLastTime(String lastTime) { this.lastTime = lastTime; }
        public Integer getLastTotal() { return lastTotal; }
        public void setLastTotal(Integer lastTotal) { this.lastTotal = lastTotal; }
        public String getLastConclusion() { return lastConclusion; }
        public void setLastConclusion(String lastConclusion) { this.lastConclusion = lastConclusion; }
    }
}
