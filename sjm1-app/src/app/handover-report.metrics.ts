import {
  DepartmentDailySnapshot,
  DepartmentPatient,
  IadEvent,
  MetricRow,
  OrderRecord,
  SAFETY_REPORT_SCHEMA,
  ShiftKey,
  ShiftRange,
  TubeExecution,
} from './handover-report.models';

const SHIFT_KEYS: ShiftKey[] = ['day', 'evening', 'night'];

function timestamp(value?: string): number {
  if (!value) { return Number.NaN; }
  return new Date(value).getTime();
}

function inRange(value: string | undefined, range: ShiftRange): boolean {
  const time = timestamp(value);
  return Number.isFinite(time) && time >= range.start.getTime() && time < range.end.getTime();
}

function text(value: unknown): string {
  return String(value ?? '').trim();
}

/**
 * 清理遗留的 '—' 占位符，统一替换为空字符串。
 */
export function normalizeMetricDisplayValue(value: string | undefined | null): string {
  if (value == null) { return ''; }
  const trimmed = String(value).trim();
  return trimmed === '—' ? '' : trimmed;
}

function numberValue(value: unknown): number {
  const result = Number(text(value));
  return Number.isFinite(result) ? result : Number.NaN;
}

function patientId(patient: DepartmentPatient): string {
  return text(patient.nurseRecordPid ?? patient.id ?? patient._id);
}

function patientBed(patient: DepartmentPatient): string {
  const raw = text(patient.hisBed ?? patient.bedNo);
  if (!raw) { return ''; }
  return raw.endsWith('床') ? raw : `${raw}床`;
}

function bedNumber(value: string): number {
  const match = value.match(/\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : Number.MAX_SAFE_INTEGER;
}

function formatBeds(values: Iterable<string>): string {
  const beds = Array.from(new Set(Array.from(values).map(text).filter(Boolean)));
  beds.sort((left, right) => {
    const numberDiff = bedNumber(left) - bedNumber(right);
    return numberDiff !== 0 ? numberDiff : left.localeCompare(right, 'zh-CN');
  });
  return beds.join('、');
}

/**
 * 「总人数（床列表）」展示：空串保持为空；有值时 1床、2床 → 2人（1床、2床）。
 * 用于有创机械通气人数、有创血压监测、膀胱冲洗三个指标。
 */
function formatCountedBeds(beds: string): string {
  if (!beds) { return ''; }
  return `${beds.split('、').length}人（${beds}）`;
}

/**
 * 出科排除（出科当天整日排除）：icuDischargeTime 早于报表窗口结束（报表日次日08:00）
 * 的患者，本报表三个班次均不再统计；出科时间在窗口结束之后（含窗口内未出科）的正常统计。
 * 快照为重返ICU比对会回溯48h带出已出科患者，需按此口径剔除。
 */
function dischargedFromReport(patient: DepartmentPatient, reportEnd: number): boolean {
  const discharge = timestamp(patient.icuDischargeTime);
  return Number.isFinite(discharge) && discharge < reportEnd;
}

function patientMap(snapshot: DepartmentDailySnapshot, reportEnd: number): Map<string, DepartmentPatient> {
  const result = new Map<string, DepartmentPatient>();
  for (const patient of snapshot.patients) {
    if (dischargedFromReport(patient, reportEnd)) { continue; }
    // score/bedside.pid 可能是 id/_id/pid/hisPid/patientId/nurseRecordPid 任一别名，
    // 全部登记到同一患者，避免按单一键查床落空。
    const aliasKeys = [
      patientId(patient),
      text(patient.id),
      text(patient._id),
      text(patient.pid),
      text(patient.hisPid),
      text(patient.patientId),
    ];
    for (const key of aliasKeys) {
      if (key && !result.has(key)) {
        result.set(key, patient);
      }
    }
  }
  return result;
}

function bedsFromPids(pids: Iterable<string>, patients: Map<string, DepartmentPatient>): string {
  const beds: string[] = [];
  for (const pid of pids) {
    const patient = patients.get(text(pid));
    if (!patient) { continue; }
    const bed = patientBed(patient);
    if (bed) { beds.push(bed); }
  }
  return formatBeds(beds);
}

function bedsideBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
  code: string,
  predicate: (value: string) => boolean,
): string {
  const pids = snapshot.bedsideRecords
    .filter(record => record.valid !== false)
    .filter(record => record.code === code)
    .filter(record => inRange(record.time, range))
    .filter(record => predicate(text(record.strVal)))
    .map(record => record.pid);
  return bedsFromPids(pids, patients);
}

/** 汇总大便次数 bedside code */
const STOOL_SUMMARY_CODE = 'param_汇总大便次数';

/** 未解大便判定：0次 或 0/E（E 大小写不敏感） */
function isZeroStoolCount(value: string): boolean {
  const v = text(value);
  return v === '0' || v.toUpperCase() === '0/E';
}

/**
 * 3天未解大便（仅夜班列展示床号）。
 *
 * 「一天」= 护理日（08:00 ~ 次日08:00），与报表班次结构一致；后端 bedsideRecords
 * 查询窗口恰好是 前天08:00 ~ 次日08:00，正好覆盖 前天/昨天/今天 三个护理日。
 *
 * 滚动窗口规则（对应需求「当出现0或0/E之后就判断前面两天是否也是0或0/E」）：
 * - 三个护理日的 param_汇总大便次数（取当日最后一条）均为0或0/E → 报表日当天夜班列展示床号；
 * - 第4天仍为0/0/E → 下一张报表继续展示（窗口整体前移一天）；
 * - 某天不是0/0/E 或当天无该记录 → 断开，不再展示，直到重新攒满连续3天。
 */
function noDefecationThreeDaysBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  ranges: Record<ShiftKey, ShiftRange>,
): string {
  const dayMs = 24 * 60 * 60 * 1000;
  const day3Start = ranges.day.start.getTime();   // 报表日 08:00
  const windowStart = day3Start - 2 * dayMs;      // 前天 08:00
  const windowEnd = ranges.night.end.getTime();   // 次日 08:00（夜班结束）

  // pid → 护理日序号(0=前天,1=昨天,2=今天) → 当日最后一条汇总值
  const latestByPid = new Map<string, Map<number, { time: number; value: string }>>();
  for (const record of snapshot.bedsideRecords) {
    if (record.valid === false) { continue; }
    if (record.code !== STOOL_SUMMARY_CODE) { continue; }
    const ts = timestamp(record.time);
    if (!Number.isFinite(ts) || ts < windowStart || ts >= windowEnd) { continue; }
    const pid = text(record.pid);
    if (!pid) { continue; }
    const dayIndex = Math.floor((ts - windowStart) / dayMs);
    let perDay = latestByPid.get(pid);
    if (!perDay) {
      perDay = new Map();
      latestByPid.set(pid, perDay);
    }
    const prev = perDay.get(dayIndex);
    if (!prev || ts >= prev.time) {
      perDay.set(dayIndex, { time: ts, value: text(record.strVal) });
    }
  }

  const pids: string[] = [];
  for (const [pid, perDay] of latestByPid) {
    const threeDaysZero = [0, 1, 2].every(d => {
      const item = perDay.get(d);
      return !!item && isZeroStoolCount(item.value);
    });
    if (threeDaysZero) { pids.push(pid); }
  }
  return bedsFromPids(pids, patients);
}

/**
 * score.time 为字符串，兼容 13/10 位时间戳与日期串（与床头卡 parseTimeMs 一致）。
 * 先按原串解析（ISO/带时区），失败再把 `-` 换成 `/` 兼容 Safari 与 "yyyy-MM-dd HH:mm:ss"。
 */
function scoreTimeMs(value?: string): number {
  const s = String(value ?? '').trim();
  if (!s) { return Number.NaN; }
  if (/^\d{13}$/.test(s)) { return Number(s); }
  if (/^\d{10}$/.test(s)) { return Number(s) * 1000; }
  const direct = Date.parse(s);
  if (Number.isFinite(direct)) { return direct; }
  const slashed = Date.parse(s.replace(/-/g, '/'));
  return Number.isFinite(slashed) ? slashed : Number.NaN;
}

/**
 * score 集合风险评估取床（与床头卡同源：scoreType + conclusion 高风险）。
 * 状态型指标：取「班次结束前最近一次有效评估」判定该班次是否高风险，
 * 与床头卡"最新一条 conclusion"一致；不要求评估时刻落在班次内
 * （评估多为每日/每周一次，落在班次外仍应体现在其后的班次）。
 */
function scoreBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
  scoreType: string,
  predicate: (value: string) => boolean,
): string {
  const rangeEnd = range.end.getTime();
  const latestByPid = new Map<string, { time: number; conclusion: string }>();
  for (const record of snapshot.scoreRecords ?? []) {
    if (record.valid === false) { continue; }
    if (text(record.scoreType) !== scoreType) { continue; }
    const ts = scoreTimeMs(record.time);
    if (!Number.isFinite(ts) || ts >= rangeEnd) { continue; }
    const pid = text(record.pid);
    if (!pid) { continue; }
    const prev = latestByPid.get(pid);
    if (!prev || ts >= prev.time) {
      latestByPid.set(pid, { time: ts, conclusion: text(record.conclusion) });
    }
  }
  const pids = Array.from(latestByPid.entries())
    .filter(([, item]) => predicate(item.conclusion))
    .map(([pid]) => pid);
  return bedsFromPids(pids, patients);
}

/**
 * 高风险 conclusion 判定（对齐床头卡 riskLevelOf 红档）：
 * 高风险 / 高险 / 高危 / 高度危险（含极高风险、极高度危险等前缀变体）。
 */
function isHighRiskConclusion(value: string): boolean {
  const v = text(value);
  return v.includes('高风险') || v.includes('高险') || v.includes('高危') || v.includes('高度危险');
}

/** 取字符串中的床号数字（"18床"/"18" → "18"），用于床号匹配 */
function bedDigits(value: unknown): string {
  const match = text(value).match(/\d+(?:\.\d+)?/);
  return match ? match[0] : '';
}

/**
 * 失禁性皮炎：数据来自对端护理系统接口（后端按报表日调阅后注入 snapshot.iadEvents），
 * 口径为「事件发生」——DRQSJ 落在哪个班次就计入哪个班次，不再看 score 评估结论。
 *
 * 事件 → 本科患者的匹配：
 *   1. CZYH 是住院号，只对 patient.mrn 匹配（不按 id/pid 等患者ID别名匹配）；
 *      有住院号但对不上 = 该患者当前不在本科在科名单，事件丢弃，避免张冠李戴；
 *   2. CZYH 缺失时才退回 CCH 床号数字 → hisBed/bedNo；
 *   3. 再退 CXM 姓名，且仅在科内唯一时采用（重名不认）。
 */
function iadBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const events: IadEvent[] = snapshot.iadEvents ?? [];
  if (events.length === 0) { return ''; }

  // patients 以患者关联键多别名登记，按对象去重得到科内患者清单
  const deptPatients = Array.from(new Set(patients.values()));
  const byMrn = new Map<string, DepartmentPatient>();
  const byBed = new Map<string, DepartmentPatient>();
  const byName = new Map<string, DepartmentPatient | null>(); // null = 重名，不参与匹配
  for (const patient of deptPatients) {
    const mrn = text(patient.mrn);
    if (mrn && !byMrn.has(mrn)) { byMrn.set(mrn, patient); }
    const bed = bedDigits(patient.hisBed ?? patient.bedNo);
    if (bed && !byBed.has(bed)) { byBed.set(bed, patient); }
    const name = text(patient.name);
    if (name) { byName.set(name, byName.has(name) ? null : patient); }
  }

  const beds: string[] = [];
  for (const event of events) {
    const ts = scoreTimeMs(event.DRQSJ);
    if (!Number.isFinite(ts) || ts < range.start.getTime() || ts >= range.end.getTime()) { continue; }
    const mrn = text(event.CZYH);
    const patient = mrn
      ? byMrn.get(mrn) ?? null
      : byBed.get(bedDigits(event.CCH)) ?? byName.get(text(event.CXM)) ?? null;
    if (!patient) { continue; }
    const bed = patientBed(patient);
    if (bed) { beds.push(bed); }
  }
  return formatBeds(beds);
}

/**
 * 体温≥38℃：取数口径为班次内体温 ≥38℃。
 * 展示：1床(39.1℃—37.6℃)，前值为班次内 ≥38℃ 的最高体温，后值为班次内最新一次体温；
 * 两者数值相同时只展示一次：1床(39.1℃)。
 */
function temperatureBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const THRESHOLD = 38;

  interface TempReading {
    value: number;
    display: string;
    time: number;
  }

  const readingsByPid = new Map<string, TempReading[]>();
  for (const record of snapshot.bedsideRecords) {
    if (record.valid === false) { continue; }
    if (record.code !== 'param_T') { continue; }
    if (!inRange(record.time, range)) { continue; }
    const value = numberValue(record.strVal);
    if (!Number.isFinite(value)) { continue; }
    const list = readingsByPid.get(record.pid) ?? [];
    list.push({ value, display: text(record.strVal), time: timestamp(record.time) });
    readingsByPid.set(record.pid, list);
  }

  const entries: Array<{ bed: string; display: string }> = [];
  for (const [pid, readings] of readingsByPid) {
    const feverReadings = readings.filter(item => item.value >= THRESHOLD);
    if (feverReadings.length === 0) { continue; }
    const patient = patients.get(text(pid));
    if (!patient) { continue; }
    const bed = patientBed(patient);
    if (!bed) { continue; }

    const peak = feverReadings.reduce((max, item) => (item.value > max.value ? item : max));
    const latest = readings.reduce((last, item) => (item.time >= last.time ? item : last));
    const peakText = `${peak.display}℃`;
    const latestText = `${latest.display}℃`;
    entries.push({
      bed,
      display: `${bed}(${peak.value === latest.value ? peakText : `${peakText}—${latestText}`})`,
    });
  }

  entries.sort((left, right) => {
    const numberDiff = bedNumber(left.bed) - bedNumber(right.bed);
    return numberDiff !== 0 ? numberDiff : left.bed.localeCompare(right.bed, 'zh-CN');
  });
  return entries.map(entry => entry.display).join('、');
}

function bloodSugarBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const pids = snapshot.bloodSugarRecords
    .filter(record => record.valid !== false)
    .filter(record => inRange(record.time, range))
    .filter(record => {
      const result = numberValue(record.result);
      return Number.isFinite(result) && result < 3.9;
    })
    .map(record => record.pid);
  return bedsFromPids(pids, patients);
}

function tubeBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
  type: string,
): string {
  const pids = snapshot.tubeExecutions
    .filter(item => item.valid !== false)
    .filter(item => text(item.type) === type)
    .filter(item => inRange(item.startTime, range))
    .map(item => item.pid);
  return bedsFromPids(pids, patients);
}

/**
 * 气管导管拔管：以气管插管的**结束时间（endTime）**判定，而不是开始时间。
 * - endTime 为空字符串或字段缺失 ⇒ 视为该导管尚未拔除，不计入本指标
 *   （这是与「新增气管插管」的关键区别：后者按 startTime 判定置管事件）；
 * - 拔管时刻（endTime）落在哪个班次，就计入哪个班次；
 * - endTime 非法（无法解析为时间）同样不计入。
 */
function tubeRemovalBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const pids = snapshot.tubeExecutions
    .filter(item => item.valid !== false)
    .filter(item => text(item.type) === '气管插管')
    .filter(item => text(item.endTime).length > 0)
    .filter(item => inRange(item.endTime, range))
    .map(item => item.pid);
  return bedsFromPids(pids, patients);
}

function ventilatorWeaningBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const currentRecords = snapshot.bedsideRecords
    .filter(record => record.valid !== false)
    .filter(record => record.code === 'param_XiYangTuJing')
    .filter(record => inRange(record.time, range))
    .filter(record => text(record.strVal) === '气管套管内吸氧');

  const result: string[] = [];
  for (const current of currentRecords) {
    const currentTime = timestamp(current.time);
    const hadInvasiveBefore = snapshot.bedsideRecords.some(record =>
      record.valid !== false &&
      record.pid === current.pid &&
      record.code === 'param_XiYangTuJing' &&
      text(record.strVal) === '有创' &&
      timestamp(record.time) < currentTime
    );
    if (hadInvasiveBefore) { result.push(current.pid); }
  }
  return bedsFromPids(result, patients);
}

function reintubationBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
): string {
  const grouped = new Map<string, TubeExecution[]>();
  for (const item of snapshot.tubeExecutions) {
    if (item.valid === false || text(item.type) !== '气管插管') { continue; }
    const list = grouped.get(item.pid) ?? [];
    list.push(item);
    grouped.set(item.pid, list);
  }

  const matchedPids: string[] = [];
  const maxInterval = 48 * 60 * 60 * 1000;

  for (const [pid, items] of grouped) {
    items.sort((left, right) => timestamp(left.startTime) - timestamp(right.startTime));
    for (let index = 1; index < items.length; index++) {
      const previous = items[index - 1];
      const current = items[index];
      const previousEnd = timestamp(previous.endTime);
      const currentStart = timestamp(current.startTime);
      if (!Number.isFinite(previousEnd) || !Number.isFinite(currentStart)) { continue; }
      const interval = currentStart - previousEnd;
      if (interval >= 0 && interval <= maxInterval && inRange(current.startTime, range)) {
        matchedPids.push(pid);
        break;
      }
    }
  }
  return bedsFromPids(matchedPids, patients);
}

/**
 * 膀胱冲洗：按 orderType（临时/长期）、zyyz 频次（freq）与停止时间决定每个班次是否展示。
 * - status 为"作废"的医嘱不计入；
 * - 出科排除：已出科患者（出科时间早于报表窗口结束）不再统计，见 dischargedFromReport；
 * - 临时医嘱：仅在开立时间所在的班次展示，不看频次与停止时间；
 * - 长期医嘱（orderType 缺失按长期处理）：
 *   - freq "1"=仅白班，"2"=白班+中班，"3"=三个班；缺失/非法值按 3 处理；
 *   - 医嘱名称含"持续膀胱冲洗"的忽略频次，只要未停止每个班次都展示；
 *   - 开立时间需早于班次结束（开立时间包含查询时间）；
 *   - 有停止时间的，停止时间所在班次及其之后的班次不再展示。
 */
function bladderIrrigationBeds(
  snapshot: DepartmentDailySnapshot,
  range: ShiftRange,
  reportEnd: number,
): string {
  const patientByMrn = new Map<string, DepartmentPatient>();
  for (const patient of snapshot.patients) {
    if (dischargedFromReport(patient, reportEnd)) { continue; }
    const mrn = text(patient.mrn);
    if (mrn) { patientByMrn.set(mrn, patient); }
  }

  const shiftIndex: Record<ShiftKey, number> = { day: 0, evening: 1, night: 2 };
  const currentShiftIndex = shiftIndex[range.key];
  const rangeStart = range.start.getTime();
  const rangeEnd = range.end.getTime();

  const beds: string[] = [];
  for (const order of snapshot.orders) {
    // 作废医嘱不计入
    if (text(order.status) === '作废') { continue; }
    const name = text(order.orderName);
    if (!name.includes('膀胱冲洗')) { continue; }
    const start = timestamp(order.orderTime);
    if (!Number.isFinite(start)) { continue; }
    const patient = patientByMrn.get(text(order.mrn));
    if (!patient) { continue; }
    if (text(order.orderType).includes('临时')) {
      // 临时医嘱：开立时间落在本班次内才展示
      if (start < rangeStart || start >= rangeEnd) { continue; }
    } else {
      // 长期医嘱：开立早于班次结束 + 停止时间 + 频次
      if (start >= rangeEnd) { continue; }
      if (order.stopTime) {
        const stop = timestamp(order.stopTime);
        if (Number.isFinite(stop) && stop < rangeEnd) { continue; }
      }
      if (!name.includes('持续膀胱冲洗')) {
        const freq = Number.parseInt(text(order.freq), 10);
        const freqShifts = Number.isFinite(freq) && freq >= 1 && freq <= 3 ? freq : 3;
        if (currentShiftIndex >= freqShifts) { continue; }
      }
    }
    beds.push(patientBed(patient));
  }
  return formatBeds(beds);
}

/**
 * 多重耐药菌床旁隔离医嘱：医嘱名称包含"接触隔离"。
 * 开始时间（orderTime）→ 新增多重耐药菌感染；结束时间（stopTime）→ 解除多重耐药菌床旁隔离。
 * 嘱托（notes）过滤：数据中有嘱托的隔离医嘱时，过滤掉有嘱托的，只保留没有嘱托的；
 * 数据里没有嘱托（源库未同步该字段）时无医嘱可过滤，自然保持原口径。
 * status 为"作废"的医嘱不计入。
 */
function isolationOrderBeds(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  range: ShiftRange,
  timeField: 'orderTime' | 'stopTime',
  reportEnd: number,
): string {
  const patientByMrn = new Map<string, DepartmentPatient>();
  for (const patient of snapshot.patients) {
    if (dischargedFromReport(patient, reportEnd)) { continue; }
    const mrn = text(patient.mrn);
    if (mrn) { patientByMrn.set(mrn, patient); }
  }

  const isolationOrders = snapshot.orders.filter(order => text(order.orderName).includes('接触隔离'));

  const beds: string[] = [];
  for (const order of isolationOrders) {
    // 作废医嘱不计入
    if (text(order.status) === '作废') { continue; }
    // 有嘱托的过滤掉，只保留没有嘱托的
    if (text(order.notes) !== '') { continue; }
    const eventTime = timeField === 'orderTime' ? order.orderTime : order.stopTime;
    if (!inRange(eventTime, range)) { continue; }
    const patient = patientByMrn.get(text(order.mrn));
    if (patient) { beds.push(patientBed(patient)); }
  }
  return formatBeds(beds);
}

function nonPlannedAdmissionBeds(
  snapshot: DepartmentDailySnapshot,
  range: ShiftRange,
  reportEnd: number,
): string {
  return formatBeds(
    snapshot.patients
      .filter(patient => text(patient.admissionPlan) === '非计划转入')
      .filter(patient => inRange(patient.icuAdmissionTime, range))
      .filter(patient => !dischargedFromReport(patient, reportEnd))
      .map(patient => patientBed(patient)),
  );
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * 转出后重返ICU：同一患者（mrn）多次入科，patient 里会有多条记录。
 * 当次入科时间 − 上一次出科时间 的间隔：
 *   24小时重返 → 间隔 0～24h（含）
 *   48小时重返 → 间隔 24h～48h（含 48h，不含 24h，避免与 24h 档重复）
 * 当次入科时间落在班次内则计入当班。status 为 invalid 的记录排除。
 * 出科排除只作用于展示的当次记录（上一次出科记录仅用于间隔计算，须保留分组）。
 */
function returnIcuBeds(
  snapshot: DepartmentDailySnapshot,
  range: ShiftRange,
  bandMinHours: number,
  bandMaxHours: number,
  reportEnd: number,
): string {
  const grouped = new Map<string, DepartmentPatient[]>();
  for (const patient of snapshot.patients) {
    if (text(patient.status).toLowerCase() === 'invalid') { continue; }
    const mrn = text(patient.mrn);
    if (!mrn) { continue; }
    const list = grouped.get(mrn) ?? [];
    list.push(patient);
    grouped.set(mrn, list);
  }

  const minGap = bandMinHours * HOUR_MS;
  const maxGap = bandMaxHours * HOUR_MS;

  const beds: string[] = [];
  for (const list of grouped.values()) {
    if (list.length < 2) { continue; }
    list.sort((left, right) => timestamp(left.icuAdmissionTime) - timestamp(right.icuAdmissionTime));
    for (let index = 1; index < list.length; index++) {
      const previous = list[index - 1];
      const current = list[index];
      const previousOut = timestamp(previous.icuDischargeTime);
      const currentIn = timestamp(current.icuAdmissionTime);
      if (!Number.isFinite(previousOut) || !Number.isFinite(currentIn)) { continue; }
      const gap = currentIn - previousOut;
      // 0～24h 档含下界；24～48h 档不含 24h、含 48h
      const inBand = bandMinHours === 0
        ? gap >= 0 && gap <= maxGap
        : gap > minGap && gap <= maxGap;
      if (!inBand) { continue; }
      if (!inRange(current.icuAdmissionTime, range)) { continue; }
      if (dischargedFromReport(current, reportEnd)) { continue; }
      const bed = patientBed(current);
      if (bed) { beds.push(bed); }
    }
  }
  return formatBeds(beds);
}

/**
 * 计算手工指标的值（使用嵌套结构）。
 */
function getManualMetricValue(
  snapshot: DepartmentDailySnapshot,
  metricKey: string,
  shift: ShiftKey,
): string {
  const nested = snapshot.draft.manualMetrics[metricKey];
  if (!nested) { return ''; }
  return nested[shift] ?? '';
}

/**
 * 构建单个自动指标的值。
 */
function buildAutoMetricValues(
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  ranges: Record<ShiftKey, ShiftRange>,
  calculate: (range: ShiftRange, shift: ShiftKey) => string,
): Record<ShiftKey, string> {
  return {
    day: calculate(ranges.day, 'day'),
    evening: calculate(ranges.evening, 'evening'),
    night: calculate(ranges.night, 'night'),
  };
}

/**
 * 根据SAFETY_REPORT_SCHEMA计算自动指标的值。
 */
function calculateAutoMetricValues(
  key: string,
  snapshot: DepartmentDailySnapshot,
  patients: Map<string, DepartmentPatient>,
  ranges: Record<ShiftKey, ShiftRange>,
  reportEnd: number,
): Record<ShiftKey, string> | null {
  const buildValues = (calculate: (range: ShiftRange) => string) =>
    buildAutoMetricValues(snapshot, patients, ranges, (range) => calculate(range));

  switch (key) {
    case 'temperatureAbove38':
      return buildValues(range => temperatureBeds(snapshot, patients, range));
    case 'hypoglycemia':
      return buildValues(range => bloodSugarBeds(snapshot, patients, range));
    case 'bladderIrrigation':
      return buildValues(range => formatCountedBeds(bladderIrrigationBeds(snapshot, range, reportEnd)));
    case 'invasiveVentilation':
      return buildValues(range => formatCountedBeds(bedsideBeds(snapshot, patients, range, 'param_XiYangTuJing', value => value === '有创')));
    case 'newNasoentericTube':
      return buildValues(range => tubeBeds(snapshot, patients, range, '鼻肠管'));
    case 'newTrachealIntubation':
      return buildValues(range => tubeBeds(snapshot, patients, range, '气管插管'));
    case 'newTracheotomy':
      return buildValues(range => tubeBeds(snapshot, patients, range, '气切导管'));
    case 'ventilatorWeaning':
      return buildValues(range => ventilatorWeaningBeds(snapshot, patients, range));
    case 'trachealTubeRemoval':
      return buildValues(range => tubeRemovalBeds(snapshot, patients, range));
    case 'reintubationWithin48Hours':
      return buildValues(range => reintubationBeds(snapshot, patients, range));
    case 'invasiveBloodPressure':
      return buildValues(range => formatCountedBeds(bedsideBeds(snapshot, patients, range, 'param_ibp_d', value => value.length > 0)));
    case 'crrtTreatment':
      return buildValues(range => bedsideBeds(snapshot, patients, range, 'param_CBP_Mode', value => value.length > 0));
    case 'proneVentilation':
      return buildValues(range => bedsideBeds(snapshot, patients, range, 'param_TiWei', value => value === '俯卧位'));
    case 'iabpTreatment':
      return buildValues(range => bedsideBeds(snapshot, patients, range, 'param_iabp心率', value => value.length > 0));
    case 'piccoMonitoring':
      return buildValues(range => bedsideBeds(snapshot, patients, range, 'param_CCI', value => value.length > 0));
    case 'ecmoTreatment':
      return buildValues(range => bedsideBeds(snapshot, patients, range, 'param_ECMOMoShi', value => value.length > 0));
    case 'newMultidrugResistantInfection':
      return buildValues(range => isolationOrderBeds(snapshot, patients, range, 'orderTime', reportEnd));
    case 'removeIsolation':
      return buildValues(range => isolationOrderBeds(snapshot, patients, range, 'stopTime', reportEnd));
    // 以下 5 项改从 score 集合提取（床头卡同源量表），不再读 bedside 参数
    case 'pressureInjuryHighRisk':
      return buildValues(range => scoreBeds(snapshot, patients, range, 'bradenScore', isHighRiskConclusion));
    case 'fallHighRisk':
      return buildValues(range => scoreBeds(snapshot, patients, range, 'patientFallDangerLJRMYY', isHighRiskConclusion));
    case 'unplannedExtubationHighRisk':
      return buildValues(range => scoreBeds(snapshot, patients, range, 'unPlannedCGZYYScore', isHighRiskConclusion));
    case 'suicideHighRisk':
      return buildValues(range => scoreBeds(snapshot, patients, range, 'commitSuicideScore', isHighRiskConclusion));
    case 'incontinenceDermatitis':
      // 主口径：对端接口事件（后端按报表日调阅，切日期会重新调阅）；
      // iadEvents 缺失（调阅失败/旧后端）时降级回 score 集合的 incontinenceScore 口径
      return buildValues(range => snapshot.iadEvents
        ? iadBeds(snapshot, patients, range)
        : scoreBeds(snapshot, patients, range, 'incontinenceScore', isHighRiskConclusion));
    case 'unplannedPostoperativeAdmission':
      return buildValues(range => nonPlannedAdmissionBeds(snapshot, range, reportEnd));
    case 'returnIcuWithin24Hours':
      return buildValues(range => returnIcuBeds(snapshot, range, 0, 24, reportEnd));
    case 'returnIcuWithin48Hours':
      return buildValues(range => returnIcuBeds(snapshot, range, 24, 48, reportEnd));
    case 'noDefecationThreeDays':
      // 连续3个护理日汇总大便次数均为0或0/E：仅夜班列展示床号（第4天仍为0继续展示）
      return { day: '', evening: '', night: noDefecationThreeDaysBeds(snapshot, patients, ranges) };
    default:
      return null;
  }
}

/**
 * 生成rowspan信息，按连续分类计算。
 */
function computeCategoryRowSpans(metrics: MetricRow[]): MetricRow[] {
  let currentCategory = '';
  let categoryStartIndex = -1;

  for (let i = 0; i < metrics.length; i++) {
    const metric = metrics[i];
    if (metric.category !== currentCategory) {
      // 新分类开始
      if (currentCategory !== '' && categoryStartIndex >= 0) {
        // 设置前一个分类的rowspan
        const rowSpan = i - categoryStartIndex;
        for (let j = categoryStartIndex; j < i; j++) {
          metrics[j].categoryRowSpan = rowSpan;
        }
      }
      currentCategory = metric.category;
      categoryStartIndex = i;
      metric.showCategory = true;
    } else {
      metric.showCategory = false;
    }
  }

  // 处理最后一个分类
  if (currentCategory !== '' && categoryStartIndex >= 0) {
    const rowSpan = metrics.length - categoryStartIndex;
    for (let j = categoryStartIndex; j < metrics.length; j++) {
      metrics[j].categoryRowSpan = rowSpan;
    }
  }

  return metrics;
}

/**
 * 根据SAFETY_REPORT_SCHEMA构建安全指标，严格按照固定顺序和分类。
 */
export function buildSafetyMetrics(
  snapshot: DepartmentDailySnapshot,
  ranges: Record<ShiftKey, ShiftRange>,
): MetricRow[] {
  // 报表窗口结束时刻（报表日次日08:00，即夜班 end）：出科早于此时刻的患者整日排除
  const reportEnd = ranges.night.end.getTime();
  const patients = patientMap(snapshot, reportEnd);

  const metrics: MetricRow[] = SAFETY_REPORT_SCHEMA.map(definition => {
    let values: Record<ShiftKey, string>;

    if (definition.mode === 'manual') {
      // 手工指标从嵌套结构读取
      values = {
        day: getManualMetricValue(snapshot, definition.key, 'day'),
        evening: getManualMetricValue(snapshot, definition.key, 'evening'),
        night: getManualMetricValue(snapshot, definition.key, 'night'),
      };
    } else {
      // 自动指标计算
      const calculatedValues = calculateAutoMetricValues(
        definition.key,
        snapshot,
        patients,
        ranges,
        reportEnd,
      );
      values = calculatedValues ?? { day: '', evening: '', night: '' };
    }

    return {
      ...definition,
      categoryRowSpan: 1,
      showCategory: false,
      values,
    };
  });

  // 计算分类rowspan
  return computeCategoryRowSpans(metrics);
}
