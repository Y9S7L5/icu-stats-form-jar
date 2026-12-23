export type ShiftKey = 'night' | 'day' | 'evening';

export interface DepartmentContext {
  departmentName: string;
  departmentCode: string;
  queryValue: string;
  source: 'patient.dept' | 'patient.deptCode' | 'account.departmentCode';
}

export type HandoverStatus = '出院' | '转出' | '死亡' | '转入' | '入院' | '病危' | '手术' | '转入、手术' | '入院、手术';

export interface ShiftRange {
  key: ShiftKey;
  label: string;
  start: Date;
  end: Date;
  settlementTime: Date;
}

export interface DepartmentPatient {
  id?: string;
  _id?: string;

  /**
   * 患者记录状态，invalid 表示作废记录。
   */
  status?: string;

  /**
   * 后端根据真实数据库关联关系生成。
   * 护理记录、床旁数据、血糖和管道查询统一使用该字段。
   */
  nurseRecordPid?: string;

  departmentId?: string;
  mrn?: string;
  /** 评分/床旁记录可能使用的患者关联键（score.pid 等） */
  pid?: string;
  hisPid?: string;
  patientId?: string;
  name?: string;
  hisBed?: string;
  bedNo?: string;
  clinicalDiagnosis?: string;
  diagnosis?: string;
  admissionDiagnosis?: string;

  /** 诊断历史（后端 patient 文档原样返回），供按日期匹配诊断 */
  diagnosisHistoryList?: Array<{
    time?: string;
    editor?: string;
    diagnosis?: string;
    diagnosisCodeList?: string[];
  }>;
  icuAdmissionTime?: string;
  icuDischargeTime?: string;
  admissionType?: string;
  admissionPlan?: string;
  dischargedType?: string;
  dischargedDepartment?: string;
  patientOperations?: Array<{
    id?: string;
    name?: string;
    startTime?: string;
    endTime?: string;
    valid?: boolean;
  }>;
}

export interface BedsideRecord {
  id?: string;
  pid: string;
  time: string;
  code: string;
  strVal?: string | number;
  valid?: boolean;
}

export interface BloodSugarRecord {
  id?: string;
  pid: string;
  time: string;
  result: string | number;
  valid?: boolean;
}

/**
 * score 集合风险评估记录（/api/v1/icu/score，与床头卡同源）。
 * 交班报告用 scoreType + conclusion 判定高风险，time 落在班次内才计入。
 */
export interface ScoreRecord {
  id?: string;
  pid: string;
  time: string;
  scoreType?: string;
  conclusion?: string;
  total?: number | string;
  valid?: boolean;
}

export interface OrderRecord {
  orderID?: string;
  pid?: string;
  mrn?: string;
  orderName?: string;
  /** 医嘱类型：含"临时"→仅开立班次展示；否则按长期医嘱（频次+停止时间）处理 */
  orderType?: string;
  orderTime?: string;
  stopTime?: string;
  /** 医嘱状态：为"作废"时不计入多重耐药菌指标，见 isolationOrderBeds */
  status?: string;
  /** zyyz 频次（字符串）："1"=仅白班，"2"=白班+中班，"3"=三个班 */
  freq?: string;
  /** 嘱托（zyyz 嘱托列）：非空的接触隔离医嘱在多重耐药菌指标中被过滤掉，见 isolationOrderBeds */
  notes?: string;
}

export interface TubeExecution {
  id?: string;
  _id?: string;
  pid: string;
  type?: string;
  name?: string;
  startTime?: string;
  endTime?: string;
  valid?: boolean;
}

export interface NurseRecord {
  id?: string;
  _id?: string;
  pid: string;
  time: string;
  desc?: string;
  username?: string;
  trueName?: string;
  userId?: string;
  editUser?: string;
  valid?: boolean;
}

export interface NurseRecordOption {
  id: string;
  pid: string;
  time: string;
  desc: string;
  recorder: string;
  valid: boolean;
}

export interface NurseAccount {
  /**
   * 账号ID。后端返回的Mongo原始账户文档只有 _id，
   * 由服务层/后端归一化补上 id，两者都可能出现在数据里。
   */
  id?: string;
  _id?: string;
  trueName: string;
  profession: string;
}

export interface CriticalPatientSelection {
  patientId: string;
  selectedAt: string;
  selectedBy: string;
}

/**
 * 嵌套结构的手工指标，避免MongoDB点号路径问题。
 * 例如：manualMetrics.arrearsPatients.day
 */
export interface ManualMetricsNested {
  [metricKey: string]: {
    day?: string;
    evening?: string;
    night?: string;
  };
}

/**
 * 嵌套结构的患者交班文本，避免MongoDB点号路径问题。
 * 例如：patientTexts.rowKey.day
 */
export interface PatientTextsNested {
  [rowKey: string]: {
    day?: string;
    evening?: string;
    night?: string;
  };
}

/**
 * 字段版本号，用于并发控制。
 * 例如：fieldVersions.manualMetrics.arrearsPatients.day = 2
 */
export interface FieldVersions {
  [fieldPath: string]: number;
}

export interface HandoverDraft {
  departmentId: string;
  reportDate: string;
  version: number;
  departmentName?: string;
  headNurseSignature?: string;
  criticalPatients: CriticalPatientSelection[];

  /**
   * 嵌套结构的患者交班文本，避免MongoDB点号路径问题。
   */
  patientTexts: PatientTextsNested;

  /**
   * 嵌套结构的手工指标，避免MongoDB点号路径问题。
   */
  manualMetrics: ManualMetricsNested;

  shiftSignatures: Partial<Record<ShiftKey, string>>;

  /**
   * 备注信息。
   */
  remarks?: Partial<Record<ShiftKey, string>>;

  /**
   * "其它"内容。
   */
  otherTexts?: Partial<Record<ShiftKey, string>>;

  /**
   * 字段版本号，用于并发控制。
   */
  fieldVersions?: FieldVersions;
}

/**
 * 失禁性皮炎事件：对端护理管理系统 v_ae_other_wound_icu 分页接口返回行。
 * 后端按 [报表日, 报表日+2) 调阅后注入快照，班次过滤在前端做。
 */
export interface IadEvent {
  /** 记录日期时间 "yyyy-MM-dd HH:mm:ss" */
  DRQSJ?: string;
  /** 住院号（对端字段，只对 patient.mrn 匹配，不按患者ID别名匹配） */
  CZYH?: string;
  /** 姓名 */
  CXM?: string;
  /** 床号（不带"床"字，如 "18"） */
  CCH?: string;
}

export interface DepartmentDailySnapshot {
  departmentId: string;
  departmentName: string;
  reportDate: string;
  patients: DepartmentPatient[];
  bedsideRecords: BedsideRecord[];
  bloodSugarRecords: BloodSugarRecord[];
  orders: OrderRecord[];
  /** 风险评估 score 记录（压力性损伤/跌倒/意外拔管/自杀；失禁性皮炎已改走 iadEvents） */
  scoreRecords?: ScoreRecord[];
  /**
   * 失禁性皮炎事件（对端接口）。仅在后端调阅成功时存在；
   * 字段缺失（调阅失败/旧后端）时指标降级回 scoreRecords 的 incontinenceScore 口径。
   */
  iadEvents?: IadEvent[];
  tubeExecutions: TubeExecution[];
  nurseRecords: NurseRecord[];
  nurseAccounts: NurseAccount[];
  draft: HandoverDraft;
}

export interface HandoverPatientRow {
  key: string;

  /**
   * 用于草稿、危重患者选择等交班报告内部关联。
   */
  patientId: string;

  /**
   * 用于护理记录和临床数据查询。
   */
  nurseRecordPid: string;

  bedNo: string;
  name: string;
  mrn: string;
  diagnosis: string;
  status: HandoverStatus;
  eventTime: number;
  eventShift: ShiftKey;
  editableShifts: ShiftKey[];
  shiftTexts: Partial<Record<ShiftKey, string>>;

  /** 患者的生命体征数据（夜班6点） */
  nightVitalSigns?: NightVitalSigns;

  /** 患者的出入量总结 */
  nightFluidSummary?: NightFluidSummary;

  /** 出入量统计小时数（非24小时时显示） */
  fluidHours?: number;
}

export interface ShiftStatistics {
  total: number;
  discharged: number;
  transferredOut: number;
  death: number;
  transferredIn: number;
  admission: number;
  operation: number;
  critical: number;
  specialCare: number;
}

export type MetricMode = 'manual' | 'auto';

export type MetricValueType = 'text' | 'number' | 'beds';

/**
 * 安全指标定义，维护固定顺序和分类。
 */
export interface SafetyMetricDefinition {
  key: string;
  category: string;
  label: string;
  mode: MetricMode;
  valueType: MetricValueType;
  emphasize?: boolean;
}

/**
 * 安全指标行，包含分类和rowspan信息。
 */
export interface MetricRow extends SafetyMetricDefinition {
  categoryRowSpan: number;
  showCategory: boolean;
  values: Record<ShiftKey, string>;

  /**
   * 数据源不可用或规则尚未确认时显示。
   */
  warning?: string;
}

/**
 * 安全交班报告的固定Schema，严格按照用户截图的分类和顺序。
 */
export const SAFETY_REPORT_SCHEMA: SafetyMetricDefinition[] = [
  // 一、表头前独立项目
  {
    key: 'responsibleNurseCount',
    category: '',
    label: '管床责任护士人数',
    mode: 'manual',
    valueType: 'number',
  },

  // 二、患者安全
  {
    key: 'temperatureAbove38',
    category: '患者安全',
    label: '体温≥38℃(备注：当班班次最高体温-当班班次降温后体温)',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'hypoglycemia',
    category: '患者安全',
    label: '低血糖',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'diarrhea',
    category: '患者安全',
    label: '腹泻',
    mode: 'manual',
    valueType: 'text',
  },
  {
    // 自动：bedside param_汇总大便次数 连续3个护理日均为0或0/E，仅夜班列展示床号
    key: 'noDefecationThreeDays',
    category: '患者安全',
    label: '3天未解大便',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'bladderIrrigation',
    category: '患者安全',
    label: '膀胱冲洗',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'invasiveVentilation',
    category: '患者安全',
    label: '有创机械通气人数',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'newNasoentericTube',
    category: '患者安全',
    label: '新增鼻肠营养管',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'newTrachealIntubation',
    category: '患者安全',
    label: '新增气管插管',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'newTracheotomy',
    category: '患者安全',
    label: '新增气管切开',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'ventilatorWeaning',
    category: '患者安全',
    label: '呼吸机脱机',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'trachealTubeRemoval',
    category: '患者安全',
    label: '气管导管拔管',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'reintubationWithin48Hours',
    category: '患者安全',
    label: '拔管后48h再插管',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'invasiveBloodPressure',
    category: '患者安全',
    label: '有创血压监测',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'crrtTreatment',
    category: '患者安全',
    label: 'CRRT治疗',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'proneVentilation',
    category: '患者安全',
    label: '俯卧位通气',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'iabpTreatment',
    category: '患者安全',
    label: 'IABP治疗',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'piccoMonitoring',
    category: '患者安全',
    label: 'PICCO监测',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'ecmoTreatment',
    category: '患者安全',
    label: 'ECMO治疗',
    mode: 'auto',
    valueType: 'beds',
    emphasize: true,
  },
  {
    key: 'newMultidrugResistantInfection',
    category: '患者安全',
    label: '新增多重耐药菌感染',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'removeIsolation',
    category: '患者安全',
    label: '解除多重耐药菌床旁隔离',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'pressureInjuryHighRisk',
    category: '患者安全',
    label: '压力性损伤高风险',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'fallHighRisk',
    category: '患者安全',
    label: '跌倒/坠床高风险',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'unplannedExtubationHighRisk',
    category: '患者安全',
    label: '意外拔管高风险',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'suicideHighRisk',
    category: '患者安全',
    label: '自杀高风险',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'thrombosisHighRisk',
    category: '患者安全',
    label: '血栓高风险',
    mode: 'manual',
    valueType: 'text',
    emphasize: true,
  },
  {
    key: 'criticalValue',
    category: '患者安全',
    label: '危急值（含特殊感染疾病）',
    mode: 'manual',
    valueType: 'text',
  },

  // 三、转出后重返ICU
  {
    key: 'returnIcuWithin24Hours',
    category: '转出后重返ICU',
    label: '24小时重返ICU',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'returnIcuWithin48Hours',
    category: '转出后重返ICU',
    label: '48小时重返ICU',
    mode: 'auto',
    valueType: 'beds',
  },

  // 四、病区安全
  {
    key: 'arrearsPatients',
    category: '病区安全',
    label: '欠费患者',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'medicalDisputeRisk',
    category: '病区安全',
    label: '医疗纠纷隐患',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'equipmentSafety',
    category: '病区安全',
    label: '仪器、设备安全',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'fireFacilitySafety',
    category: '病区安全',
    label: '消防、设施安全',
    mode: 'manual',
    valueType: 'text',
  },

  // 五、不良事件
  {
    key: 'unplannedExtubation',
    category: '不良事件',
    label: '非计划拔管',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'deepVeinCatheterBlockage',
    category: '不良事件',
    label: '深静脉导管堵塞',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'gradeThreePhlebitis',
    category: '不良事件',
    label: '液体外渗发生三级静脉炎',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'pressureInjuryOccurred',
    category: '不良事件',
    label: '发生压力性损伤',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'vteOccurred',
    category: '不良事件',
    label: '发生VTE',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'aspirationOccurred',
    category: '不良事件',
    label: '误吸',
    mode: 'manual',
    valueType: 'text',
  },
  {
    key: 'incontinenceDermatitis',
    category: '不良事件',
    label: '发生失禁性皮炎',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'occupationalExposure',
    category: '不良事件',
    label: '职业暴露',
    mode: 'manual',
    valueType: 'text',
  },

  // 六、独立项目
  {
    key: 'unplannedPostoperativeAdmission',
    category: '',
    label: '术后患者非计划转入ICU',
    mode: 'auto',
    valueType: 'beds',
  },
  {
    key: 'otherText',
    category: '',
    label: '其它',
    mode: 'manual',
    valueType: 'text',
  },
];

export interface HandoverReportViewModel {
  ranges: Record<ShiftKey, ShiftRange>;
  rows: HandoverPatientRow[];
  statistics: Record<ShiftKey, ShiftStatistics>;
  metrics: MetricRow[];
  nightVitalSigns?: NightVitalSigns;
  nightFluidSummary?: NightFluidSummary;
}

/**
 * 夜班生命体征数据（6点采集）
 */
export interface NightVitalSigns {
  temperature?: string;      // 体温 param_T
  heartRate?: string;        // 心率 param_HR
  respiration?: string;      // 呼吸 param_resp
  spO2?: string;             // 血氧饱和度 param_spo2
  nibpSystolic?: string;     // 无创收缩压 param_nibp_s
  nibpDiastolic?: string;    // 无创舒张压 param_nibp_d
  ibpSystolic?: string;      // 有创收缩压 param_ibp_s
  ibpDiastolic?: string;     // 有创舒张压 param_ibp_d
  cvp?: string;              // 中心静脉压 param_cvp
}

/**
 * 夜班出入量总结
 */
export interface NightFluidSummary {
  totalInput: number;            // 总入量
  medicationInput: number;       // 药物治疗(param_YaoYeti_in_hour)
  gastrointestinalInput: number; // 胃肠摄入(param_YaoStomach_in_hour + 口服 + 鼻饲)
  totalOutput: number;           // 总出量
  urineOutput: number;           // 尿量
  ultrafiltrationOutput: number; // 净超滤量
  drainageOutput: number;        // 引流液总量
  drainageItems: { name: string; amount: number }[]; // 引流液明细
  excretionOutput: number;       // 排出物总量
  excretionItems: { name: string; amount: number }[]; // 排出物明细
  balance: number;               // 平衡量
}

// ==================== 打印分页模型 ====================

/**
 * 患者行打印片段。
 * 长患者行可拆分为多个片段，每个片段包含部分班次文本。
 */
export interface HandoverPatientPrintFragment {
  /** 片段唯一标识 */
  fragmentKey: string;
  /** 来源患者行 key */
  sourceRowKey: string;
  /** 片段序号（从 0 开始） */
  fragmentIndex: number;
  /** 是否为该患者的第一个片段 */
  isFirstFragment: boolean;
  /** 是否为该患者的最后一个片段 */
  isLastFragment: boolean;

  /** 固定信息列 */
  bedNo: string;
  name: string;
  status: string;
  mrn: string;
  diagnosis: string;

  /** 班次文本（拆分后的部分） */
  shiftTexts: Partial<Record<ShiftKey, string>>;
}

/**
 * 打印页。
 */
export interface HandoverPatientPrintPage {
  pageIndex: number;
  /** 是否显示报告标题和统计表 */
  showReportHeader: boolean;
  /** 是否显示患者表表头 */
  showPatientHeader: boolean;
  /** 是否显示护士签名 */
  showSignature: boolean;
  /** 该页的患者片段列表 */
  fragments: HandoverPatientPrintFragment[];
}

// ==================== 并发补丁相关类型 ====================

export type DraftChange =
  | {
      type: 'replaceCriticalPatients';
      patientIds: string[];
      selectedBy: string;
    }
  | {
      type: 'setPatientText';
      rowKey: string;
      shift: ShiftKey;
      value: string;
      expectedFieldVersion?: number;
    }
  | {
      type: 'setManualMetric';
      metricKey: string;
      shift: ShiftKey;
      value: string;
      expectedFieldVersion?: number;
    }
  | {
      type: 'setShiftSignature';
      shift: ShiftKey;
      accountId: string;
      expectedFieldVersion?: number;
    }
  | {
      type: 'setHeadNurseSignature';
      accountId: string;
      expectedFieldVersion?: number;
    }
  | {
      type: 'setRemark';
      shift: ShiftKey;
      value: string;
      expectedFieldVersion?: number;
    }
  | {
      type: 'setOtherText';
      shift: ShiftKey;
      value: string;
      expectedFieldVersion?: number;
    };

export interface DraftPatchRequest {
  departmentId: string;
  reportDate: string;
  baseVersion: number;
  changes: DraftChange[];
}

export class DraftConflictError extends Error {
  constructor(public latestDraft: HandoverDraft) {
    super('报告已被其他用户更新');
  }
}
