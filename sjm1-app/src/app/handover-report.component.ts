import { AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, OnDestroy, OnInit, QueryList, ViewChildren } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Observable, ReplaySubject, Subject, combineLatest, EMPTY } from 'rxjs';
import { catchError, debounceTime, distinctUntilChanged, finalize, map, switchMap, takeUntil } from 'rxjs/operators';
import {
  DepartmentContext,
  DepartmentDailySnapshot,
  DepartmentPatient,
  DraftConflictError,
  HandoverDraft,
  HandoverPatientRow,
  HandoverReportViewModel,
  MetricRow,
  NurseRecord,
  NurseRecordOption,
  ShiftKey,
} from './handover-report.models';
import { HandoverReportService } from './handover-report.service';
import { HostPatientService } from './services/host-patient.service';
import { IcuFormViewerContextService } from './icu-form-viewer-context.service';
import { buildHandoverReport } from './handover-report.utils';
import { printHandoverReport, cleanupPrintDom, resolveNurseName, formatChineseDate } from './handover-report-print.util';

/**
 * 保存状态类型。
 */
type SaveStatus = 'idle' | 'saving' | 'saved' | 'error' | 'conflict';

/**
 * 草稿保存队列操作。
 */
interface DraftSaveOp {
  /** 真正执行时才构造请求，保证 baseVersion 取的是发送时刻的最新版本。 */
  execute: () => Observable<HandoverDraft>;
  /** 把本次操作的乐观值重新套到服务端返回的新草稿上，防止被上一次响应覆盖回旧值。 */
  apply?: (draft: HandoverDraft) => void;
  /** 保存成功回调（可选）。 */
  onSuccess?: (draft: HandoverDraft) => void;
  /** 保存失败回调（可选，未提供时使用默认错误提示）。 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onError?: (error: any) => void;
  /** 无论成功失败都会执行（清理 saving 标记等）。 */
  onSettled?: () => void;
}

@Component({
  standalone: false,
  selector: 'app-handover-report',
  templateUrl: './handover-report.component.html',
  styleUrls: ['./handover-report.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class HandoverReportComponent implements OnInit, AfterViewInit, OnDestroy {
  private readonly destroy$ = new Subject<void>();
  private readonly reload$ = new ReplaySubject<void>(1);
  private readonly dateInput$ = new ReplaySubject<string>(1);

  @ViewChildren('autoResizeTextarea')
  private autoResizeTextareas!: QueryList<ElementRef<HTMLTextAreaElement>>;

  selectedDate = new Date();
  dateInput = this.toDateInput(this.selectedDate);
  departmentContext: DepartmentContext | null = null;

  loading = false;
  error = '';

  /**
   * 保存状态：idle | saving | saved | error | conflict
   */
  saveStatus: SaveStatus = 'idle';

  /**
   * 保存错误信息。
   */
  saveError = '';

  /**
   * 草稿保存队列：同一时间只允许一个补丁请求在途。
   * 避免连续操作（如重新选择签名）因版本过期被 409 丢弃，
   * 或先返回的响应把后一次的乐观值覆盖回旧值。
   */
  private draftSaveQueue: DraftSaveOp[] = [];
  private draftSaveBusy = false;

  /**
   * 护士长签名输入的最新值（保存响应不应覆盖用户正在输入的内容）。
   */
  headNurseValue = '';
  private headNurseSaveTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 是否有未保存的修改。
   */
  hasUnsavedChanges = false;

  /**
   * 过滤掉"他科带入"、"外院带入"、"其它"的护士账号列表。
   */
  get filteredNurseAccounts() {
    const excluded = ['他科带入', '外院带入', '其他'];
    return (this.snapshot?.nurseAccounts || []).filter(a => !excluded.includes(a.trueName));
  }

  // ==================== 时间控制 ====================

  /**
   * 报告对应夜班日期的当前北京时间小时数（0-23）。
   * 夜班是跨天的（selectedDate 00:00 ~ selectedDate+1 08:00），
   * 所以需要判断 selectedDate+1 那天的时间。
   * - 夜班日期 < 今天：已过，始终展示（返回24）
   * - 夜班日期 = 今天：按当前小时判断（≥6展示生命体征，≥7展示出入量）
   * - 夜班日期 > 今天：还没到，不展示（返回0）
   */
  get currentHour(): number {
    const now = new Date();
    // selectedDate+1 的日期字符串（北京时间）
    const nightDate = new Date(this.selectedDate);
    nightDate.setDate(nightDate.getDate() + 1);
    const nightDateStr = nightDate.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
    const todayStr = now.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
    // 夜班日期 > 今天：还没到，不展示
    if (nightDateStr > todayStr) return 0;
    // 夜班日期 < 今天：已过，始终展示
    if (nightDateStr < todayStr) return 24;
    // 夜班日期 = 今天：按当前小时判断
    return now.toLocaleString('en-US', { timeZone: 'Asia/Shanghai', hour: 'numeric', hour12: false }) as unknown as number;
  }

  // ==================== 打印 ====================

  /**
   * 是否正在准备打印（测量、分页中）。
   */
  isPreparingPrint = false;

  /**
   * 是否处于打印状态（beforeprint ～ afterprint）。
   */
  isPrinting = false;

  snapshot?: DepartmentDailySnapshot;
  vm?: HandoverReportViewModel;

  // ==================== 危重患者选择 ====================

  criticalDialogVisible = false;

  /**
   * 临时选择的患者ID集合，用于弹窗中的两阶段选择。
   */
  pendingCriticalPatientIds = new Set<string>();

  /**
   * 危重患者保存中状态。
   */
  criticalSelectionSaving = false;

  /**
   * 危重患者选择错误信息。
   */
  criticalSelectionError = '';

  /**
   * 当前登录用户ID，用于selectedBy字段。
   */
  currentAccountId = '';

  // ==================== 护理记录弹窗 ====================

  nurseRecordDialogVisible = false;
  recordTarget?: { row: HandoverPatientRow; shift: ShiftKey };
  nurseRecords: NurseRecordOption[] = [];
  selectedRecordIds = new Set<string>();
  nurseRecordLoading = false;
  nurseRecordError = '';

  /** 防止上一个患者的请求晚返回覆盖当前弹窗 */
  private nurseRecordRequestSequence = 0;

  // 报告类型：report1=护士交接班病情报告本，report2=重症医学科病区交班报告
  reportType: 'report1' | 'report2' = 'report1';

  // Viewer 模式标志
  isViewerMode = false;

  constructor(
    private readonly service: HandoverReportService,
    private readonly hostPatient: HostPatientService,
    private readonly cdr: ChangeDetectorRef,
    private readonly contextService: IcuFormViewerContextService,
    private readonly route: ActivatedRoute,
  ) {}

  ngOnInit(): void {
    // 根据路由路径判断报告类型
    const routePath = this.route.snapshot.routeConfig?.path || '';
    if (routePath === 'handoverReport2') {
      this.reportType = 'report2';
    }

    // 检测 viewer 模式，并同步 viewer 传入的日期
    this.contextService.getContext$().pipe(
      takeUntil(this.destroy$),
    ).subscribe(ctx => {
      this.isViewerMode = ctx.isViewerMode;

      // viewer 模式下，使用传入的日期（单日）替换默认日期
      if (ctx.isViewerMode && ctx.startDateStr) {
        const d = new Date(`${ctx.startDateStr}T00:00:00`);
        if (!isNaN(d.getTime())) {
          this.selectedDate = d;
          this.dateInput = ctx.startDateStr;
        }
      }

      this.cdr.markForCheck();
    });

    // 科室上下文：combineLatest patient$ + account$
    combineLatest({
      patient: this.hostPatient.patient$.pipe(map((p: any) => p ?? null)),
      account: this.hostPatient.account$.pipe(map((a: any) => a ?? null)),
    }).pipe(
      takeUntil(this.destroy$),
      map(({ patient, account }) => {
        // 提取当前用户ID
        if (account?.id) {
          this.currentAccountId = account.id;
        } else if (account?.userId) {
          this.currentAccountId = account.userId;
        }
        return this.resolveDepartmentContext(patient, account) as DepartmentContext | null;
      }),
      distinctUntilChanged((a: DepartmentContext | null, b: DepartmentContext | null) => {
        if (!a && !b) return true;
        if (!a || !b) return false;
        return a.departmentName === b.departmentName && a.departmentCode === b.departmentCode;
      }),
    ).subscribe((ctx: DepartmentContext | null) => {
      this.departmentContext = ctx;
      if (!ctx) {
        this.error = '未获取到当前科室，请检查患者或账号的科室配置。';
        this.cdr.markForCheck();
        return;
      }
      const isDev = typeof location !== 'undefined' && /localhost|127\.0\.0\.1/.test(location.hostname);
      if (isDev) { console.info('[HANDOVER][department]', ctx); }
      this.reload$.next();
    });

    // 加载触发
    this.reload$.pipe(
      takeUntil(this.destroy$),
      map(() => ({ reportDate: this.dateInput, department: this.departmentContext?.departmentName, departmentCode: this.departmentContext?.departmentCode })),
      switchMap(condition => {
        this.loading = true;
        this.error = '';
        this.cdr.markForCheck();
        return this.service.loadDaily(condition).pipe(finalize(() => { this.loading = false; this.cdr.markForCheck(); }));
      }),
    ).subscribe({
      next: snapshot => {
        // 丢弃针对旧草稿的未发出保存与防抖定时器，避免串到新日期/新科室的草稿
        this.discardPendingSaves();
        this.snapshot = snapshot;
        this.headNurseValue = snapshot.draft?.headNurseSignature || '';
        this.hasUnsavedChanges = false;
        this.saveStatus = 'idle';
        this.rebuild();
      },
      error: error => { this.error = error?.message || '交班报告加载失败'; this.cdr.markForCheck(); },
    });
  }

  ngOnDestroy(): void {
    // 检查未保存内容
    if (this.hasUnsavedChanges) {
      console.warn('[HANDOVER] 页面关闭时存在未保存内容');
    }

    // 清理打印资源（Fix 6：确保销毁时移除打印 DOM 和样式）
    cleanupPrintDom();
    this.isPrinting = false;

    this.destroy$.next();
    this.destroy$.complete();
  }

  ngAfterViewInit(): void {
    this.resizeAllTextareas();
    this.autoResizeTextareas?.changes
      .pipe(takeUntil(this.destroy$))
      .subscribe(() => {
        this.resizeAllTextareas();
      });
  }

  // ==================== textarea 自动高度 ====================

  autoResizeTextarea(textarea: HTMLTextAreaElement): void {
    if (!textarea) { return; }
    textarea.style.height = 'auto';
    const minHeight = parseFloat(getComputedStyle(textarea).minHeight) || 30;
    textarea.style.height = `${Math.max(textarea.scrollHeight, minHeight)}px`;
  }

  onTextareaInput(event: Event): void {
    const textarea = event.target as HTMLTextAreaElement | null;
    if (!textarea) { return; }
    this.autoResizeTextarea(textarea);
  }

  private resizeAllTextareas(): void {
    requestAnimationFrame(() => {
      this.autoResizeTextareas?.forEach(ref => {
        this.autoResizeTextarea(ref.nativeElement);
      });
    });
  }

  previousDay(): void { this.moveDate(-1); }
  nextDay(): void { this.moveDate(1); }
  today(): void { this.selectedDate = new Date(); this.dateInput = this.toDateInput(this.selectedDate); this.dateInput$.next(this.dateInput); this.reload$.next(); }
  onDateChange(value: string): void {
    if (this.hasUnsavedChanges) {
      if (!confirm('当前有未保存的修改，切换日期将丢失这些修改。是否继续？')) {
        return;
      }
    }
    const d = new Date(`${value}T00:00:00`);
    if (isNaN(d.getTime())) return;
    this.selectedDate = d;
    this.dateInput = value;
    this.dateInput$.next(value);
    this.reload$.next();
  }

  // ==================== 危重患者选择（两阶段选择） ====================

  /**
   * 打开危重患者选择弹窗，复制数据库中的选择到临时集合。
   */
  openCriticalDialog(): void {
    const selectedIds = this.snapshot?.draft.criticalPatients
      ?.map(item => String(item.patientId ?? '').trim())
      .filter(Boolean) ?? [];

    this.pendingCriticalPatientIds = new Set(selectedIds);
    this.criticalSelectionError = '';
    this.criticalDialogVisible = true;
    this.cdr.markForCheck();
  }

  /**
   * 关闭危重患者选择弹窗（取消）。
   */
  closeCriticalDialog(): void {
    this.cancelCriticalSelection();
  }

  /**
   * 取消危重患者选择，完全丢弃临时修改。
   */
  cancelCriticalSelection(): void {
    this.pendingCriticalPatientIds.clear();
    this.criticalSelectionError = '';
    this.criticalDialogVisible = false;
    this.cdr.markForCheck();
  }

  /**
   * 统一获得患者唯一ID。
   * 优先使用id，其次使用_id。
   * 防御性处理：过滤无效值如 [object Object]、undefined、null。
   */
  patientKey(patient: DepartmentPatient): string {
    const raw = patient.id ?? patient._id ?? '';
    const id = String(raw).trim();
    // 过滤无效值：[object Object]、undefined、null 的字符串形式
    if (!id || id === '[object Object]' || id === 'undefined' || id === 'null') {
      return '';
    }
    return id;
  }

  /**
   * 检查患者是否有有效的唯一ID。
   */
  hasPatientKey(patient: DepartmentPatient): boolean {
    return this.patientKey(patient).length > 0;
  }

  /**
   * 检查患者是否可选为危重患者。
   * 排除出科时间早于报表覆盖窗口（当天08:00）的患者——快照为重返ICU比对
   * 会回溯48h带出已出科患者，这些患者已不在本科，不可再选为危重。
   * 同时排除当日入院/转入/出院/转出/死亡的患者。
   */
  isCriticalSelectable(patient: DepartmentPatient): boolean {
    const ranges = this.vm?.ranges;
    if (!ranges) return false;

    // 出科早于报表窗口开始（当天08:00）：报表期间已不在本科
    if (patient.icuDischargeTime) {
      const dischargeTs = new Date(patient.icuDischargeTime).getTime();
      if (Number.isFinite(dischargeTs) && dischargeTs < ranges.day.start.getTime()) {
        return false;
      }
    }

    const admissionShift = this.resolvePatientEventShift(patient.icuAdmissionTime, ranges);
    const dischargeShift = this.resolvePatientEventShift(patient.icuDischargeTime, ranges);

    const admissionType = String(patient.admissionType ?? '');
    const dischargedType = String(patient.dischargedType ?? '');

    const isSameDayAdmission = !!admissionShift && (admissionType.includes('入院') || admissionType.includes('转入'));
    const isSameDayDischarge = !!dischargeShift && (
      dischargedType.includes('出院') ||
      dischargedType.includes('转出') ||
      dischargedType.includes('转科') ||
      dischargedType.includes('死亡')
    );

    return !isSameDayAdmission && !isSameDayDischarge;
  }

  /**
   * 解析患者事件发生的班次。
   */
  private resolvePatientEventShift(time: string | undefined, ranges: Record<string, { start: Date; end: Date }>): string | null {
    if (!time) return null;
    const ts = new Date(time).getTime();
    if (isNaN(ts)) return null;

    for (const [key, range] of Object.entries(ranges)) {
      if (ts >= range.start.getTime() && ts < range.end.getTime()) {
        return key;
      }
    }
    return null;
  }

  /**
   * 检查患者是否在临时选择中。
   */
  isPendingCriticalSelected(patient: DepartmentPatient): boolean {
    const id = this.patientKey(patient);
    return !!id && this.pendingCriticalPatientIds.has(id);
  }

  /**
   * 获取可选为危重患者的患者列表。
   * 排除已出科（出科时间早于报表窗口）及当日入院/转入/出院/转出/死亡的患者。
   */
  get criticalCandidatePatients(): DepartmentPatient[] {
    return this.snapshot?.patients?.filter(p => this.isCriticalSelectable(p)) ?? [];
  }

  /**
   * 切换临时选择状态。
   */
  togglePendingCritical(patient: DepartmentPatient, checked: boolean): void {
    const id = this.patientKey(patient);
    if (!id) {
      this.criticalSelectionError = '该患者缺少唯一ID，无法选择。';
      this.cdr.markForCheck();
      return;
    }

    const next = new Set(this.pendingCriticalPatientIds);
    if (checked) {
      next.add(id);
    } else {
      next.delete(id);
    }
    this.pendingCriticalPatientIds = next;
    this.criticalSelectionError = '';
    this.cdr.markForCheck();
  }

  /**
   * 确认危重患者选择，提交到数据库。
   */
  confirmCriticalSelection(): void {
    if (!this.snapshot || this.criticalSelectionSaving) {
      return;
    }

    const patientIds = Array.from(this.pendingCriticalPatientIds);

    // 校验每个患者ID非空且唯一
    const uniqueIds = new Set(patientIds);
    if (uniqueIds.size !== patientIds.length) {
      this.criticalSelectionError = '存在重复的患者ID，请检查选择。';
      this.cdr.markForCheck();
      return;
    }

    this.criticalSelectionSaving = true;
    this.criticalSelectionError = '';
    this.cdr.markForCheck();

    this.enqueueDraftSave({
      execute: () => this.service.replaceCriticalPatients({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        patientIds,
        selectedBy: this.currentAccountId,
      }),
      onSuccess: () => {
        this.criticalDialogVisible = false;
        this.pendingCriticalPatientIds.clear();
        this.rebuild();
      },
      onError: error => {
        if (error instanceof DraftConflictError || error?.status === 409 || error?.status === 412) {
          this.criticalSelectionError = '危重患者选择已被其他用户修改，请重新加载后再提交。';
        } else {
          this.criticalSelectionError = error?.error?.message || '危重患者选择保存失败';
        }
        // 不清空pendingCriticalPatientIds，保留用户本次选择
      },
      onSettled: () => {
        this.criticalSelectionSaving = false;
      },
    });
  }

  // ==================== 患者交班文本 ====================

  canEditShift(row: HandoverPatientRow, shift: ShiftKey): boolean {
    return row.editableShifts.includes(shift);
  }

  /**
   * 更新患者交班文本，使用字段级补丁保存。
   */
  updatePatientText(row: HandoverPatientRow, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    // 更新 draft
    if (!this.snapshot.draft.patientTexts[row.key]) {
      this.snapshot.draft.patientTexts[row.key] = {};
    }
    this.snapshot.draft.patientTexts[row.key][shift] = value;

    // 关键：立即同步当前表格显示
    row.shiftTexts = {
      ...row.shiftTexts,
      [shift]: value,
    };

    this.hasUnsavedChanges = true;
    this.cdr.markForCheck();

    // 使用防抖字段级保存
    this.debouncedSavePatientText(row.key, shift, value);
  }

  /**
   * 防抖保存患者交班文本。
   */
  private savePatientTextTimers = new Map<string, any>();

  private debouncedSavePatientText(rowKey: string, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    const timerKey = `${rowKey}.${shift}`;
    if (this.savePatientTextTimers.has(timerKey)) {
      clearTimeout(this.savePatientTextTimers.get(timerKey));
    }

    const timerId = setTimeout(() => {
      this.savePatientTextTimers.delete(timerKey);
      this.doSavePatientText(rowKey, shift, value);
    }, 500);

    this.savePatientTextTimers.set(timerKey, timerId);
  }

  private doSavePatientText(rowKey: string, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    this.enqueueDraftSave({
      execute: () => this.service.setPatientText({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        rowKey,
        shift,
        value,
      }),
      apply: draft => {
        if (!draft.patientTexts) { draft.patientTexts = {}; }
        if (!draft.patientTexts[rowKey]) { draft.patientTexts[rowKey] = {}; }
        draft.patientTexts[rowKey][shift] = value;
      },
    });
  }

  // ==================== 护理记录 ====================

  openNurseRecords(row: HandoverPatientRow, shift: ShiftKey): void {
    const range = this.vm?.ranges?.[shift];

    this.recordTarget = { row, shift };
    this.selectedRecordIds = new Set<string>();
    this.nurseRecords = [];
    this.nurseRecordError = '';
    this.nurseRecordDialogVisible = true;

    if (!range) {
      this.nurseRecordError = '未获取到当前班次时间范围';
      this.cdr.markForCheck();
      return;
    }

    const pid = String(row.nurseRecordPid ?? row.patientId ?? '').trim();
    if (!pid) {
      this.nurseRecordError = '当前患者缺少护理记录关联ID，无法查询护理记录';
      this.cdr.markForCheck();
      return;
    }

    const requestSequence = ++this.nurseRecordRequestSequence;
    this.nurseRecordLoading = true;
    this.cdr.markForCheck();

    this.service.loadNurseRecords(pid, range.start, range.end).pipe(
      takeUntil(this.destroy$),
      map(records => records.map((record, index) => this.toNurseRecordOption(record, index))),
      catchError(error => {
        if (requestSequence !== this.nurseRecordRequestSequence) { return EMPTY; }
        this.nurseRecordError = error?.error?.message || error?.message || '护理记录查询失败，请稍后重试';
        this.nurseRecords = [];
        return EMPTY;
      }),
      finalize(() => {
        if (requestSequence === this.nurseRecordRequestSequence) {
          this.nurseRecordLoading = false;
          this.cdr.markForCheck();
        }
      }),
    ).subscribe(records => {
      if (requestSequence !== this.nurseRecordRequestSequence) { return; }
      this.nurseRecords = records;

      const isDev = typeof location !== 'undefined' && /localhost|127\.0\.0\.1/.test(location.hostname);
      if (isDev) {
        console.info('[HANDOVER][nurse-records]', {
          patientName: row.name,
          patientId: row.patientId,
          nurseRecordPid: pid,
          shift,
          startTime: range.start.toISOString(),
          endTime: range.end.toISOString(),
          count: records.length,
        });
      }

      this.cdr.markForCheck();
    });
  }

  closeNurseRecordDialog(): void {
    this.nurseRecordRequestSequence++;
    this.nurseRecordDialogVisible = false;
    this.nurseRecordLoading = false;
    this.nurseRecordError = '';
    this.nurseRecords = [];
    this.selectedRecordIds = new Set<string>();
    this.recordTarget = undefined;
    this.cdr.markForCheck();
  }

  toggleNurseRecord(recordId: string, checked: boolean): void {
    const next = new Set(this.selectedRecordIds);
    if (checked) {
      next.add(recordId);
    } else {
      next.delete(recordId);
    }
    this.selectedRecordIds = next;
    this.cdr.markForCheck();
  }

  applyNurseRecords(): void {
    if (!this.recordTarget || this.selectedRecordIds.size === 0) { return; }

    const selectedText = this.nurseRecords
      .filter(record => this.selectedRecordIds.has(record.id))
      .map(record => this.formatNurseRecordForInsert(record))
      .filter(Boolean)
      .join('\n');

    if (!selectedText) { return; }

    const { row, shift } = this.recordTarget;
    const oldText = String(row.shiftTexts[shift] ?? '').trimEnd();
    const nextText = oldText ? `${oldText}\n${selectedText}` : selectedText;

    this.updatePatientText(row, shift, nextText);
    this.closeNurseRecordDialog();
  }

  // ==================== 安全指标 ====================

  readonly metricShifts: ShiftKey[] = ['day', 'evening', 'night'];

  private saveRemarkTimers = new Map<string, any>();

  /**
   * 更新手工安全指标，使用字段级补丁保存。
   */
  updateManualMetric(metricKey: string, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    // 更新本地视图（嵌套结构）
    if (!this.snapshot.draft.manualMetrics[metricKey]) {
      this.snapshot.draft.manualMetrics[metricKey] = {};
    }
    this.snapshot.draft.manualMetrics[metricKey][shift] = value;
    this.hasUnsavedChanges = true;

    // 使用防抖字段级保存
    this.debouncedSaveManualMetric(metricKey, shift, value);
  }

  /**
   * 防抖保存手工指标。
   */
  private saveManualMetricTimers = new Map<string, any>();

  private debouncedSaveManualMetric(metricKey: string, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    const timerKey = `${metricKey}.${shift}`;
    if (this.saveManualMetricTimers.has(timerKey)) {
      clearTimeout(this.saveManualMetricTimers.get(timerKey));
    }

    const timerId = setTimeout(() => {
      this.saveManualMetricTimers.delete(timerKey);
      this.doSaveManualMetric(metricKey, shift, value);
    }, 500);

    this.saveManualMetricTimers.set(timerKey, timerId);
  }

  private doSaveManualMetric(metricKey: string, shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    this.enqueueDraftSave({
      execute: () => this.service.setManualMetric({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        metricKey,
        shift,
        value,
      }),
      apply: draft => {
        if (!draft.manualMetrics) { draft.manualMetrics = {}; }
        if (!draft.manualMetrics[metricKey]) { draft.manualMetrics[metricKey] = {}; }
        draft.manualMetrics[metricKey][shift] = value;
      },
    });
  }

  updateRemark(shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    if (!this.snapshot.draft.remarks) {
      this.snapshot.draft.remarks = {};
    }
    this.snapshot.draft.remarks[shift] = value;
    this.hasUnsavedChanges = true;
    this.cdr.markForCheck();

    const timerKey = `remark.${shift}`;
    if (this.saveRemarkTimers.has(timerKey)) {
      clearTimeout(this.saveRemarkTimers.get(timerKey));
    }

    const timerId = setTimeout(() => {
      this.saveRemarkTimers.delete(timerKey);
      this.doSaveRemark(shift, value);
    }, 500);

    this.saveRemarkTimers.set(timerKey, timerId);
  }

  private doSaveRemark(shift: ShiftKey, value: string): void {
    if (!this.snapshot) { return; }

    this.enqueueDraftSave({
      execute: () => this.service.setRemark({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        shift,
        value,
      }),
      apply: draft => {
        if (!draft.remarks) { draft.remarks = {}; }
        draft.remarks[shift] = value;
      },
      onError: error => {
        if (error instanceof DraftConflictError) {
          this.saveStatus = 'conflict';
          this.saveError = '备注已被其他用户修改，请刷新后重试。';
        } else {
          this.saveStatus = 'error';
          this.saveError = '备注保存失败';
        }
      },
    });
  }

  metricShiftLabel(shift: ShiftKey): string {
    switch (shift) {
      case 'day': return '白班';
      case 'evening': return '中班';
      case 'night': return '夜班';
    }
  }

  shiftLabel(shift: ShiftKey): string {
    switch (shift) {
      case 'day': return '白班';
      case 'evening': return '中班';
      case 'night': return '夜班';
      default: return '';
    }
  }

  trackMetric(_: number, metric: MetricRow): string {
    return metric.key;
  }

  // ==================== 保存队列 ====================

  /**
   * 串行执行草稿补丁保存：同一时间只有一个请求在途，
   * 下一次保存一定基于上一次返回的最新版本号。
   */
  private enqueueDraftSave(op: DraftSaveOp): void {
    this.draftSaveQueue.push(op);
    this.hasUnsavedChanges = true;
    this.saveStatus = 'saving';
    this.cdr.markForCheck();
    this.drainDraftSaveQueue();
  }

  private drainDraftSaveQueue(): void {
    if (this.draftSaveBusy) { return; }

    const op = this.draftSaveQueue.shift();
    if (!op) { return; }
    if (!this.snapshot) { op.onSettled?.(); return; }

    this.draftSaveBusy = true;
    this.cdr.markForCheck();

    op.execute().pipe(takeUntil(this.destroy$)).subscribe({
      next: draft => {
        const current = this.snapshot;
        // 请求在途期间切换了日期/科室：本响应属于旧草稿，不能覆盖本地新草稿
        const sameDraft = !!current
          && draft.departmentId === current.draft.departmentId
          && String(draft.reportDate) === String(current.draft.reportDate);

        if (current && sameDraft) {
          current.draft = draft;
          // 当前操作与队列中尚未发出操作的乐观值重新套用，防止被本次响应回滚成旧值
          op.apply?.(draft);
          for (const pending of this.draftSaveQueue) {
            pending.apply?.(draft);
          }
          op.onSuccess?.(draft);
        }
        this.settleDraftSave(op, true);
      },
      error: error => {
        this.reportDraftSaveError(op, error);
        this.settleDraftSave(op, false);
      },
    });
  }

  private settleDraftSave(op: DraftSaveOp, success: boolean): void {
    op.onSettled?.();
    this.draftSaveBusy = false;

    if (success && this.draftSaveQueue.length === 0) {
      this.hasUnsavedChanges = false;
      this.saveStatus = 'saved';
      setTimeout(() => {
        if (this.saveStatus === 'saved') {
          this.saveStatus = 'idle';
          this.cdr.markForCheck();
        }
      }, 3000);
    }

    this.cdr.markForCheck();
    if (this.draftSaveQueue.length > 0) {
      this.drainDraftSaveQueue();
    }
  }

  private reportDraftSaveError(op: DraftSaveOp, error: unknown): void {
    if (op.onError) {
      op.onError(error);
      // 自定义错误回调可能只更新弹窗等局部状态，避免工具栏卡在“保存中…”
      if (this.saveStatus === 'saving') {
        const status = (error as { status?: number } | null)?.status;
        if (error instanceof DraftConflictError || status === 409 || status === 412) {
          this.saveStatus = 'conflict';
          this.saveError = '数据已被其他用户修改';
        } else {
          this.saveStatus = 'error';
          this.saveError = '保存失败';
        }
      }
      return;
    }
    if (error instanceof DraftConflictError) {
      this.saveStatus = 'conflict';
      this.saveError = '报告已被其他用户更新，请刷新后合并。';
    } else {
      this.saveStatus = 'error';
      this.saveError = '保存失败';
    }
  }

  // ==================== 签名 ====================

  /**
   * 护士长签名输入，防抖保存（原实现每敲一个字就发一次补丁，
   * 请求并发时会互相顶掉版本号，导致后续保存全部 409）。
   */
  onHeadNurseInput(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    if (!this.snapshot || !input) { return; }

    this.headNurseValue = input.value;
    this.snapshot.draft.headNurseSignature = input.value;
    this.hasUnsavedChanges = true;
    this.cdr.markForCheck();

    if (this.headNurseSaveTimer) { clearTimeout(this.headNurseSaveTimer); }
    this.headNurseSaveTimer = setTimeout(() => {
      this.headNurseSaveTimer = null;
      this.saveHeadNurseSignature();
    }, 500);
  }

  /**
   * 保存护士长签名。
   */
  saveHeadNurseSignature(): void {
    if (!this.snapshot) { return; }

    this.enqueueDraftSave({
      execute: () => this.service.setHeadNurseSignature({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        accountId: this.headNurseValue,
      }),
      apply: draft => { draft.headNurseSignature = this.headNurseValue; },
      onError: error => {
        if (error instanceof DraftConflictError) {
          this.saveStatus = 'conflict';
          this.saveError = '签名已被其他用户修改，请刷新后重试。';
        } else {
          this.saveStatus = 'error';
          this.saveError = '签名保存失败';
        }
      },
    });
  }

  /**
   * 设置班次护士签名（白班/中班/夜班各存各的字段）。
   */
  setShiftSignature(shift: ShiftKey, accountId: string): void {
    if (!this.snapshot) { return; }

    if (!this.snapshot.draft.shiftSignatures) {
      this.snapshot.draft.shiftSignatures = {};
    }
    this.snapshot.draft.shiftSignatures[shift] = accountId;
    this.hasUnsavedChanges = true;
    this.cdr.markForCheck();

    this.enqueueDraftSave({
      execute: () => this.service.setShiftSignature({
        departmentId: this.snapshot!.draft.departmentId,
        reportDate: this.snapshot!.draft.reportDate,
        baseVersion: this.snapshot!.draft.version,
        shift,
        accountId,
      }),
      apply: draft => {
        if (!draft.shiftSignatures) { draft.shiftSignatures = {}; }
        draft.shiftSignatures[shift] = accountId;
      },
      onError: error => {
        if (error instanceof DraftConflictError) {
          this.saveStatus = 'conflict';
          this.saveError = '签名已被其他用户修改，请刷新后重试。';
        } else {
          this.saveStatus = 'error';
          this.saveError = '签名保存失败';
        }
      },
    });
  }

  signatureName(shift: ShiftKey): string {
    return resolveNurseName(this.snapshot?.nurseAccounts, this.snapshot?.draft.shiftSignatures[shift]);
  }

  // ==================== 打印 ====================

  /**
   * 打印流程：
   * 1. 捕获当前数据快照
   * 2. 调用独立打印工具创建临时 DOM
   * 3. 触发 window.print()
   * 4. 清理临时 DOM
   */
  async print(): Promise<void> {
    if (this.isPreparingPrint) { return; }
    if (!this.snapshot || !this.vm) { return; }

    this.isPreparingPrint = true;
    this.cdr.markForCheck();

    try {
      // 1. 调整 textarea 高度
      this.resizeAllTextareas();

      // 2. 等待字体加载
      try { await document.fonts.ready; } catch { /* 静默跳过 */ }

      // 3. 调用独立打印工具（传入生命周期回调）
      await printHandoverReport(
        this.snapshot,
        this.vm,
        this.dateInput,
        () => {
          this.isPrinting = true;
          this.cdr.markForCheck();
        },
        () => {
          this.isPrinting = false;
          this.cdr.markForCheck();
        },
        this.reportType,
      );
    } catch (err) {
      console.error('[HANDOVER] 打印准备失败', err);
      alert('打印准备失败：' + (err instanceof Error ? err.message : String(err)));
    } finally {
      this.isPreparingPrint = false;
      this.isPrinting = false;
      this.cdr.markForCheck();
    }
  }

  // ==================== 其他工具方法 ====================

  trackRow(_: number, row: HandoverPatientRow): string { return row.key; }
  statusText(status: string): string {
    // 合并状态（如“转入、手术”）命中任一组件词即整体加引号
    return ['死亡', '转入', '入院', '手术'].some(k => status.includes(k)) ? `"${status}"` : status;
  }

  /**
   * 重新加载草稿（解决冲突时使用）。
   */
  reloadDraft(): void {
    this.discardPendingSaves();
    this.hasUnsavedChanges = false;
    this.saveStatus = 'idle';
    this.saveError = '';
    this.reload$.next();
  }

  /**
   * 丢弃尚未发出的保存（排队中的补丁 + 各字段防抖定时器）。
   * 切换日期/科室/重新加载后，旧草稿上的待保存内容不应写入新草稿。
   */
  private discardPendingSaves(): void {
    this.draftSaveQueue.length = 0;
    for (const timer of this.savePatientTextTimers.values()) { clearTimeout(timer); }
    this.savePatientTextTimers.clear();
    for (const timer of this.saveManualMetricTimers.values()) { clearTimeout(timer); }
    this.saveManualMetricTimers.clear();
    for (const timer of this.saveRemarkTimers.values()) { clearTimeout(timer); }
    this.saveRemarkTimers.clear();
    if (this.headNurseSaveTimer) {
      clearTimeout(this.headNurseSaveTimer);
      this.headNurseSaveTimer = null;
    }
  }

  private resolveDepartmentContext(patient: any, account: any): DepartmentContext | null {
    const patientDept = String(patient?.dept ?? '').trim();
    const patientDeptCode = String(patient?.deptCode ?? '').trim();
    const accountDeptCode = String(account?.departmentCode ?? '').trim();
    if (patientDept) return { departmentName: patientDept, departmentCode: patientDeptCode || accountDeptCode, queryValue: patientDept, source: 'patient.dept' };
    if (patientDeptCode) return { departmentName: patientDeptCode, departmentCode: patientDeptCode, queryValue: patientDeptCode, source: 'patient.deptCode' };
    if (accountDeptCode) return { departmentName: accountDeptCode, departmentCode: accountDeptCode, queryValue: accountDeptCode, source: 'account.departmentCode' };
    return null;
  }

  private toNurseRecordOption(record: NurseRecord, index: number): NurseRecordOption {
    const pid = String(record?.pid ?? '').trim();
    const time = String(record?.time ?? '').trim();
    const desc = String(record?.desc ?? '').trim();

    const rawId = String(record?.id ?? record?._id ?? '').trim();
    const sourceId =
      rawId &&
      rawId !== '[object Object]' &&
      rawId !== 'undefined' &&
      rawId !== 'null'
        ? rawId
        : '';

    const id = sourceId || `${pid}:${time}:${index}`;

    const recorder = String(
      record?.username ??
      record?.trueName ??
      record?.editUser ??
      record?.userId ??
      ''
    ).trim();

    return {
      id,
      pid,
      time,
      desc,
      recorder,
      valid: record?.valid !== false,
    };
  }

  private formatNurseRecordForInsert(record: NurseRecordOption): string {
    const timeText = this.formatRecordTime(record.time);
    const recorderText = record.recorder ? ` ${record.recorder}` : '';
    return [timeText, record.desc, recorderText].filter(Boolean).join(' ').trim();
  }

  formatRecordTime(value: string): string {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) { return value; }
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  private rebuild(): void {
    if (!this.snapshot) { this.vm = undefined; return; }
    this.vm = buildHandoverReport(this.snapshot, this.selectedDate);
    const isDev = typeof location !== 'undefined' && /localhost|127\.0\.0\.1/.test(location.hostname);
    if (isDev) {
      console.info('[HANDOVER][source-counts]', {
        patients: this.snapshot.patients.length,
        bedsideRecords: this.snapshot.bedsideRecords.length,
        bloodSugarRecords: this.snapshot.bloodSugarRecords.length,
        orders: this.snapshot.orders.length,
        scoreRecords: this.snapshot.scoreRecords?.length ?? 0,
        tubeExecutions: this.snapshot.tubeExecutions.length,
        nurseRecords: this.snapshot.nurseRecords.length,
        nurseAccounts: this.snapshot.nurseAccounts.length,
      });
    }
    this.cdr.markForCheck();
    queueMicrotask(() => {
      this.resizeAllTextareas();
    });
  }

  /** 报告日期的中文写法（2026年10月7日），用于病区交班报告抬头右侧 */
  get reportDateText(): string {
    return formatChineseDate(this.dateInput);
  }

  private moveDate(days: number): void {
    if (this.hasUnsavedChanges) {
      if (!confirm('当前有未保存的修改，切换日期将丢失这些修改。是否继续？')) {
        return;
      }
    }
    const d = new Date(this.selectedDate);
    d.setDate(d.getDate() + days);
    this.selectedDate = d;
    this.dateInput = this.toDateInput(d);
    this.dateInput$.next(this.dateInput);
    this.reload$.next();
  }

  private toDateInput(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
}
