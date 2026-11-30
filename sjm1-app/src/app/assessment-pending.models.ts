/** 文书待测表单矩阵 —— 与后端 AssessmentPendingResponse 对应 */

export type AssessmentCellStatus = 'evaluated' | 'pending' | 'notNeeded';

export interface AssessmentPatient {
  id: string;
  name: string;
  bed: string;
  admissionTime?: string | null;
}

export interface AssessmentFormDef {
  key: string;
  title: string;
  scoreType: string;
  /** 规则原文（列头悬浮展示，含事件类再评估条款） */
  ruleText: string;
}

export interface AssessmentCell {
  status: AssessmentCellStatus;
  reason?: string;
  /** 最近一次评估的原始 time 字符串（前端按需格式化） */
  lastTime?: string | null;
  lastTotal?: number | null;
  lastConclusion?: string | null;
}

export interface AssessmentPendingResponse {
  generatedAt: string;
  patients: AssessmentPatient[];
  forms: AssessmentFormDef[];
  /** { pid: { formKey: cell } } */
  cells: Record<string, Record<string, AssessmentCell>>;
}
