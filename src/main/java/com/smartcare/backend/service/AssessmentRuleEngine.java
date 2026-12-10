package com.smartcare.backend.service;

import com.smartcare.backend.dto.AssessmentPendingResponse.Cell;
import com.smartcare.backend.entity.Score;
import com.smartcare.backend.hljld.HljldUtils;

import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.util.ArrayList;
import java.util.List;

/**
 * 文书待测表单规则引擎（纯函数，无 Mongo 依赖）。
 *
 * 时间基准（护理日 07:00）：
 * - 当前护理日窗口 [今日07:00, 明日07:00)，00:00–07:00 归前一护理日；
 * - 「本周二/五评估」= 当前护理日的星期即为评估日；
 * - 班次：07:00–19:00 白班 / 19:00–次日07:00 夜班。
 *
 * 事件类再评估（病情变化/用药/跌倒后等）无法自动感知，不参与判断，
 * 仅通过列头 ruleText 展示规则原文。
 */
public final class AssessmentRuleEngine {

    public static final ZoneId ZONE = ZoneId.of("Asia/Shanghai");

    public static final String STATUS_EVALUATED = "evaluated";
    public static final String STATUS_PENDING = "pending";
    public static final String STATUS_NOT_NEEDED = "notNeeded";

    private static final long DAY_MS = 24L * 3600 * 1000;
    private static final long HOUR_4_MS = 4L * 3600 * 1000;
    private static final long HOUR_48_MS = 48L * 3600 * 1000;

    private AssessmentRuleEngine() {
    }

    /** 规则计算上下文：由服务层按当前时刻与肠内营养执行情况构建 */
    public static final class RuleContext {
        public final long nowMs;
        public final LocalDate ndDate;
        public final long ndStartMs;
        public final long ndEndMs;
        public final long shiftStartMs;
        public final long shiftEndMs;
        public final boolean dueTue;
        public final boolean dueFri;
        public final long ndEpoch;
        /** 入科时间毫秒，未知为 null */
        public final Long admissionMs;
        /** 当前班次是否有肠内营养执行 */
        public final boolean enteralInShift;
        /** 最近7天内最早的肠内营养执行 startTime，无则 null */
        public final Long firstEnteralMs;

        RuleContext(long nowMs, LocalDate ndDate, long ndStartMs, long ndEndMs,
                    long shiftStartMs, long shiftEndMs, boolean dueTue, boolean dueFri,
                    long ndEpoch, Long admissionMs, boolean enteralInShift, Long firstEnteralMs) {
            this.nowMs = nowMs;
            this.ndDate = ndDate;
            this.ndStartMs = ndStartMs;
            this.ndEndMs = ndEndMs;
            this.shiftStartMs = shiftStartMs;
            this.shiftEndMs = shiftEndMs;
            this.dueTue = dueTue;
            this.dueFri = dueFri;
            this.ndEpoch = ndEpoch;
            this.admissionMs = admissionMs;
            this.enteralInShift = enteralInShift;
            this.firstEnteralMs = firstEnteralMs;
        }

        public static RuleContext build(Instant now, Long admissionMs,
                                        boolean enteralInShift, Long firstEnteralMs) {
            ZonedDateTime z = now.atZone(ZONE);
            // 护理日：当前时刻回退7小时后的日期（00:00–07:00 归前一护理日）
            LocalDate ndDate = z.minusHours(7).toLocalDate();
            long ndStartMs = ndDate.atTime(7, 0).atZone(ZONE).toInstant().toEpochMilli();
            long ndEndMs = ndStartMs + DAY_MS;

            // 班次：白班 [07:00,19:00)，夜班 [19:00,次日07:00)
            boolean dayShift = !z.toLocalTime().isBefore(java.time.LocalTime.of(7, 0))
                && z.toLocalTime().isBefore(java.time.LocalTime.of(19, 0));
            long shiftStartMs = (dayShift ? ndDate.atTime(7, 0) : ndDate.atTime(19, 0))
                .atZone(ZONE).toInstant().toEpochMilli();
            long shiftEndMs = shiftStartMs + 12L * 3600 * 1000;

            boolean dueTue = ndDate.getDayOfWeek() == DayOfWeek.TUESDAY;
            boolean dueFri = ndDate.getDayOfWeek() == DayOfWeek.FRIDAY;

            return new RuleContext(now.toEpochMilli(), ndDate, ndStartMs, ndEndMs,
                shiftStartMs, shiftEndMs, dueTue, dueFri,
                ndDate.toEpochDay(), admissionMs, enteralInShift, firstEnteralMs);
        }
    }

    // =========================================================================
    // 通用工具
    // =========================================================================

    /** records 须已按 time 倒序，且仅含可解析时间的记录 */
    private static Cell makeCell(Score latest, String status, String reason) {
        if (latest == null) {
            return new Cell(status, reason, null, null, null);
        }
        return new Cell(status, reason, latest.getTime(), latest.getTotal(), latest.getConclusion());
    }

    private static long scoreMs(Score s) {
        return (long) com.smartcare.backend.hljld.HljldUtils.databaseTimeValue(s.getTime());
    }

    /** 当前护理日内是否已有评估 */
    private static boolean evaluatedInNursingDay(List<Score> records, RuleContext ctx) {
        for (Score s : records) {
            long ms = scoreMs(s);
            if (ms >= ctx.ndStartMs && ms < ctx.ndEndMs) return true;
        }
        return false;
    }

    private static int countInNursingDay(List<Score> records, RuleContext ctx) {
        int n = 0;
        for (Score s : records) {
            long ms = scoreMs(s);
            if (ms >= ctx.ndStartMs && ms < ctx.ndEndMs) n++;
        }
        return n;
    }

    private static boolean contains(String text, String needle) {
        return text != null && text.contains(needle);
    }

    // =========================================================================
    // ① 压力性损伤 Braden（bradenScore）
    // 高度/极高度风险（≤12分）每日；>12分 每周二、周五
    // =========================================================================
    public static Cell braden(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);
        if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");

        boolean highRisk;
        if (latest.getTotal() != null) {
            highRisk = latest.getTotal() <= 12;
        } else if (contains(latest.getConclusion(), "极高度") || contains(latest.getConclusion(), "高度")) {
            highRisk = true;
        } else if (latest.getConclusion() != null && !latest.getConclusion().trim().isEmpty()) {
            highRisk = false;
        } else {
            highRisk = true; // 无法判定保守按每日
        }

        if (highRisk) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（高度风险每日评估）");
        }
        if (ctx.dueTue || ctx.dueFri) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（>12分每周二、五评估）");
        }
        return makeCell(latest, STATUS_NOT_NEEDED, "非评估日（每周二、五评估）");
    }

    // =========================================================================
    // ② 跌倒/坠床 Morse（patientFallDangerLJRMYY）
    // 低风险首次后不再评；中/高风险 每周二、周五
    // =========================================================================
    public static Cell morse(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);
        if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");

        String conclusion = latest.getConclusion();
        int risk; // 0低 1中 2高
        if (contains(conclusion, "高")) {
            risk = 2;
        } else if (contains(conclusion, "中")) {
            risk = 1;
        } else if (contains(conclusion, "低")) {
            risk = 0;
        } else if (latest.getTotal() != null) {
            int total = latest.getTotal();
            risk = total >= 45 ? 2 : total >= 25 ? 1 : 0;
        } else {
            risk = 1; // 无法判定按中风险（每周二、五，偏保守）
        }

        if (risk == 0) {
            return makeCell(latest, STATUS_NOT_NEEDED, "低风险，无病情变化不再评估");
        }
        if (ctx.dueTue || ctx.dueFri) {
            String level = risk == 2 ? "高风险" : "中风险";
            return makeCell(latest, STATUS_PENDING, "今日未评估（" + level + "每周二、五评估）");
        }
        return makeCell(latest, STATUS_NOT_NEEDED, "非评估日（每周二、五评估）");
    }

    // =========================================================================
    // ③ 日常生活能力 Barthel（selfCareAbility）
    // 轻度61-99 半个月1次；中度41-60 每周二；重度≤40 每周二、五；无依赖 每月1次
    // =========================================================================
    public static Cell barthel(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);

        String conclusion = latest.getConclusion();
        int grade; // 0重度 1中度 2轻度 3无依赖
        if (contains(conclusion, "重度")) {
            grade = 0;
        } else if (contains(conclusion, "中度")) {
            grade = 1;
        } else if (contains(conclusion, "轻度")) {
            grade = 2;
        } else if (contains(conclusion, "无依赖") || contains(conclusion, "无")) {
            grade = 3;
        } else if (latest.getTotal() != null) {
            int total = latest.getTotal();
            grade = total <= 40 ? 0 : total <= 60 ? 1 : total <= 99 ? 2 : 3;
        } else {
            grade = 1; // 无法判定按中度（每周二，偏保守）
        }

        long latestMs = scoreMs(latest);
        long elapsedDays = Math.max(0, (ctx.nowMs - latestMs) / DAY_MS);

        if (grade == 3) {
            if (elapsedDays >= 30) {
                return makeCell(latest, STATUS_PENDING, "距上次评估≥30天（无依赖每月1次）");
            }
            return makeCell(latest, STATUS_EVALUATED, "");
        }
        if (grade == 2) {
            if (elapsedDays >= 15) {
                return makeCell(latest, STATUS_PENDING, "距上次评估≥15天（轻度依赖半月1次）");
            }
            return makeCell(latest, STATUS_EVALUATED, "");
        }

        // 中度：每周二；重度：每周二、五 —— 评估日当天是否已评
        boolean due = grade == 0 ? (ctx.dueTue || ctx.dueFri) : ctx.dueTue;
        if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");
        if (due) {
            String rule = grade == 0 ? "重度依赖每周二、五评估" : "中度依赖每周二评估";
            return makeCell(latest, STATUS_PENDING, "今日未评估（" + rule + "）");
        }
        String rule = grade == 0 ? "每周二、五评估" : "每周二评估";
        return makeCell(latest, STATUS_NOT_NEEDED, "非评估日（" + rule + "）");
    }

    // =========================================================================
    // ④ 非计划拔管（unPlannedCGZYYScore）
    // 高危（>9分）每日；低/中危 每周二
    // =========================================================================
    public static Cell extubation(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);
        if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");

        boolean daily;
        String conclusion = latest.getConclusion();
        if (conclusion != null && !conclusion.trim().isEmpty()) {
            daily = conclusion.contains("高危");
        } else if (latest.getTotal() != null) {
            daily = latest.getTotal() > 9;
        } else {
            daily = true; // 无法判定保守每日
        }

        if (daily) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（>9分每日评估）");
        }
        if (ctx.dueTue) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（低/中危每周二评估）");
        }
        return makeCell(latest, STATUS_NOT_NEEDED, "非评估日（每周二评估）");
    }

    // =========================================================================
    // ⑤ 成人失禁性皮炎 IAD（incontinenceScore）
    // 0级每日1次；1/2级每日2次
    // =========================================================================
    public static Cell iad(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);

        // 级数：iad 字段 1→0级 2→1级 3→2级；缺失从 conclusion 提取
        int level; // 0/1/2
        Integer iad = latest.getIncontinenceScore() != null ? latest.getIncontinenceScore().getIad() : null;
        if (iad != null && iad >= 1 && iad <= 3) {
            level = iad - 1;
        } else if (contains(latest.getConclusion(), "2级")) {
            level = 2;
        } else if (contains(latest.getConclusion(), "1级")) {
            level = 1;
        } else if (contains(latest.getConclusion(), "0级")) {
            level = 0;
        } else {
            level = 0; // 无法判定按0级（每日1次）
        }

        if (level == 0) {
            if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");
            return makeCell(latest, STATUS_PENDING, "今日未评估（0级每日评估）");
        }

        int count = countInNursingDay(records, ctx);
        if (count >= 2) return makeCell(latest, STATUS_EVALUATED, "");
        String levelText = level + "级";
        if (count == 1) {
            return makeCell(latest, STATUS_PENDING, "待第2次（" + levelText + "每日评估2次）");
        }
        return makeCell(latest, STATUS_PENDING, "今日未评估（" + levelText + "每日评估2次）");
    }

    // =========================================================================
    // ⑥ 自杀风险 NGASR（commitSuicideScore）
    // 新入院连续3天每日；≥6分每日；0-5分 每周二
    // =========================================================================
    public static Cell suicide(List<Score> records, RuleContext ctx) {
        if (records.isEmpty()) return makeCell(null, STATUS_PENDING, "首次评估");
        Score latest = records.get(0);

        if (evaluatedInNursingDay(records, ctx)) return makeCell(latest, STATUS_EVALUATED, "");

        // 新入院：入科当护理日起连续3个护理日（epochDay 差 0/1/2）
        boolean newAdmission = ctx.admissionMs != null
            && (ctx.ndEpoch - admissionNursingEpoch(ctx.admissionMs)) <= 2;
        if (newAdmission) {
            return makeCell(latest, STATUS_PENDING, "新入院3天内每日评估");
        }

        boolean daily;
        if (latest.getTotal() != null) {
            daily = latest.getTotal() >= 6;
        } else if (latest.getConclusion() != null && !latest.getConclusion().trim().isEmpty()) {
            daily = !latest.getConclusion().contains("低");
        } else {
            daily = true; // 无法判定保守每日
        }

        if (daily) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（≥6分每日评估）");
        }
        if (ctx.dueTue) {
            return makeCell(latest, STATUS_PENDING, "今日未评估（0-5分每周二评估）");
        }
        return makeCell(latest, STATUS_NOT_NEEDED, "非评估日（每周二评估）");
    }

    private static long admissionNursingEpoch(long admissionMs) {
        return java.time.Instant.ofEpochMilli(admissionMs).atZone(ZONE)
            .minusHours(7).toLocalDate().toEpochDay();
    }

    // =========================================================================
    // ⑦ 肠内营养耐受性（toleranceScoreV2）
    // 当班有执行→当班须评分；当班无执行→无需评估；从未评分且首启≥4h→待评估
    // =========================================================================
    public static Cell tolerance(List<Score> records, RuleContext ctx) {
        Score latest = records.isEmpty() ? null : records.get(0);

        if (ctx.enteralInShift) {
            boolean scoredInShift = false;
            for (Score s : records) {
                long ms = scoreMs(s);
                if (ms >= ctx.shiftStartMs && ms < ctx.shiftEndMs) {
                    scoredInShift = true;
                    break;
                }
            }
            if (scoredInShift) return makeCell(latest, STATUS_EVALUATED, "");
            return makeCell(latest, STATUS_PENDING, "本班次肠内营养未评分");
        }

        // 当班无执行：从未评分且最近7天内首次启动已≥4小时 → 提醒首评
        if (records.isEmpty()
            && ctx.firstEnteralMs != null
            && ctx.nowMs - ctx.firstEnteralMs >= HOUR_4_MS) {
            return makeCell(null, STATUS_PENDING, "首次启动约4小时未评分");
        }
        return makeCell(latest, STATUS_NOT_NEEDED, "当班未进行肠内营养");
    }

    // =========================================================================
    // ⑧ 三管感染防控措施依从性监测（sggrfkcsRecord，非量表）
    // 尿管 / 中心静脉导管·PICC·PORT 在管 → 每日评估；
    // 气管插管·气切导管在管且（使用呼吸机 或 脱离呼吸机48h内）→ 每日评估，
    // 持续带管但脱机超过48h → 不再评估；带管再次上机 → 恢复每日评估。
    // 数据来源：管道管理 tubeExe + 观察项吸氧途径 param_XiYangTuJing（有创/无创=使用呼吸机）。
    // =========================================================================

    /**
     * 三管感染防控判定输入：由服务层查 tubeExe / bedside / sggrfkcsRecord 后组装（纯数据，无 Mongo 依赖）。
     */
    public static final class SggrfkcsInput {
        /** 尿管在管（当前仍置入） */
        public final boolean urinaryCatheter;
        /** 中心静脉导管 / PICC / PORT 在管 */
        public final boolean vascularCatheter;
        /** 气管插管 / 气切导管 在管 */
        public final boolean airwayTube;
        /** 最新吸氧途径为 有创/无创（正在使用呼吸机） */
        public final boolean onVentNow;
        /** 观察项中是否出现过 有创/无创 记录 */
        public final boolean hasVentReading;
        /** 脱离呼吸机时刻（最近一次有创/无创之后的首个非呼吸机读数），无法确定为 null */
        public final Long weanedAtMs;
        /** 观察项最早有效读数时刻，无读数为 null；从未记录呼吸机使用时用于48h保守判定 */
        public final Long firstReadingMs;
        /** 本护理日已有有效三管记录 */
        public final boolean recordExists;
        /** 最近有效记录的创建时刻（"yyyy-MM-dd HH:mm"，展示用），无则 null */
        public final String recordTime;

        public SggrfkcsInput(boolean urinaryCatheter, boolean vascularCatheter, boolean airwayTube,
                             boolean onVentNow, boolean hasVentReading, Long weanedAtMs,
                             Long firstReadingMs, boolean recordExists, String recordTime) {
            this.urinaryCatheter = urinaryCatheter;
            this.vascularCatheter = vascularCatheter;
            this.airwayTube = airwayTube;
            this.onVentNow = onVentNow;
            this.hasVentReading = hasVentReading;
            this.weanedAtMs = weanedAtMs;
            this.firstReadingMs = firstReadingMs;
            this.recordExists = recordExists;
            this.recordTime = recordTime;
        }
    }

    public static Cell sggrfkcs(SggrfkcsInput in, RuleContext ctx) {
        if (in == null) return new Cell(STATUS_PENDING, "数据缺失", null, null, null);

        // —— 是否需要每日评估（任一条件成立即需评估） ——
        List<String> due = new ArrayList<>();
        if (in.urinaryCatheter) due.add("安置尿管每日评估");
        if (in.vascularCatheter) due.add("中心静脉导管/PICC/PORT每日评估");
        if (in.airwayTube) {
            if (in.onVentNow) {
                due.add("气管导管带机每日评估");
            } else if (in.weanedAtMs != null && ctx.nowMs - in.weanedAtMs <= HOUR_48_MS) {
                due.add("脱离呼吸机48小时内每日评估");
            } else if (!in.hasVentReading
                && (in.firstReadingMs == null || ctx.nowMs - in.firstReadingMs <= HOUR_48_MS)) {
                // 带气管导管但从未记录呼吸机使用（或观察项缺失/不足48h）：无法判定，保守按需评估
                due.add("带气管导管呼吸机状态未确认");
            }
        }

        if (!due.isEmpty()) {
            if (in.recordExists) return new Cell(STATUS_EVALUATED, "", in.recordTime, null, null);
            return new Cell(STATUS_PENDING, "今日未评估（" + String.join("；", due) + "）",
                null, null, null);
        }

        // —— 无需评估 ——
        String reason;
        if (!in.airwayTube) {
            reason = "无尿管、血管导管及气管导管";
        } else {
            reason = "带气管导管，脱离呼吸机超过48小时";
        }
        return new Cell(STATUS_NOT_NEEDED, reason, in.recordTime, null, null);
    }
}
