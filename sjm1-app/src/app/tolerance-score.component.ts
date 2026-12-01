/**
 * 肠内营养耐受性评分表 —— Angular 组件
 * 访问路径：/form/toleranceForm
 *
 * A4 横向；行=评分项（分值×症状 + 汇总行），列=每次评估（Score 记录）
 * 字体/间距/打印/缩放与 YdwzlTemperatureComponent 保持一致
 *
 * 【可扩展】后续新增评估表：复制本文件 → 修改「配置区」(SCORE_TYPE / SCORE_GROUPS / SYMPTOMS)
 * → 在 app.routes.ts、app.module.ts 各加一行即可。
 */

import { HttpClient } from '@angular/common/http';
import {
  AfterViewInit,
  ChangeDetectorRef,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { Subject } from 'rxjs';
import { distinctUntilChanged, filter, finalize, map, switchMap, takeUntil, tap } from 'rxjs/operators';
import { HostPatientService } from './services/host-patient.service';
import { databaseTimeValue, formatShanghaiDate, formatShanghaiDateTime, formatShanghaiTime } from './form-date.util';
import { normalizePrintPages, shouldPrintPage } from './form-print-pages.util';
import { IcuFormViewerContextService } from './icu-form-viewer-context.service';
import { firstDiagnosisSegment, resolvePageDiagnosis } from './diagnosis-history.util';
import { DiagnosisHistoryService } from './diagnosis-history.service';

/** 审核护士签名持久化（复用 fall-danger-extra，按 pid+formCode 区分表单） */
const FORM_CODE = 'toleranceForm';
const API_EXTRA_LATEST = '/api/v1/icu/fall-danger-extra/latest';
const API_EXTRA_SAVE = '/api/v1/icu/fall-danger-extra/save';
const API_ACCOUNT_ALL = '/api/v1/icu/accounts';

/* ============================= 配置区（新增评估表时改这里） ============================= */

const SCORE_TYPE = 'toleranceScoreV2';
const SCORE_GROUPS = [5, 2, 1, 0]; // 分值分组，从高到低

interface SymptomDef {
  key: 'bellySerious' | 'nausea' | 'diarrhea';
  label: string;
  descs: Record<number, string>; // 各分值对应的症状描述
}

const SYMPTOMS: SymptomDef[] = [
  {
    key: 'bellySerious',
    label: '腹胀/腹痛',
    descs: {
      5: '严重腹胀/腹痛，无法自行缓解或腹内压＞20mmHg',
      2: '感觉明显腹胀、腹痛，会自行缓解或腹内压15~20mmHg',
      1: '轻度',
      0: '无',
    },
  },
  {
    key: 'nausea',
    label: '恶心/呕吐',
    descs: {
      5: '呕吐，需要胃肠减压或胃残余量（GRV）＞500ml',
      2: '恶心呕吐，但不需要胃肠减压或胃残余量＞250ml',
      1: '有轻微恶心，无呕吐',
      0: '无',
    },
  },
  {
    key: 'diarrhea',
    label: '腹泻',
    descs: {
      5: '稀便5次/d，且量≥1500ml',
      2: '稀便＞5次/d，且量500~1500ml',
      1: '3-5次稀便/d，量＜500ml',
      0: '无',
    },
  },
];

/* ============================= 数据模型 ============================= */

interface NurseMeasure { code?: string; value?: boolean; }
interface ToleranceScore {
  nausea?: number;
  diarrhea?: number;
  bellySerious?: number;
  yySpeed?: number | string;
}
interface ScoreRecord {
  _id?: string;
  pid?: string;
  time?: string;
  scoreType?: string;
  total?: number;
  valid?: boolean;
  inputUserId?: string;
  inputUser?: string;
  nurseMeasureList?: NurseMeasure[];
  toleranceScore?: ToleranceScore;
}

interface EvalColumn {
  time: string;
  bellySerious: number | null;
  nausea: number | null;
  diarrhea: number | null;
  total: number | null;
  yySpeed: string;
  measures: string[];
  signUserId?: string;
  signName?: string;
}

interface MatrixRow {
  group: number;
  groupLabel: string;
  rowspan: number; // 该组首行=组内症状数，其余=0（被合并）
  symptomKey: string;
  symptomLabel: string;
  desc: string;
}

interface RenderPage { index: number; cols: EvalColumn[]; diagnosis?: string; }

@Component({
  standalone: false,
  selector: 'app-tolerance-score',
  template: `
    <div class="toolbar no-print" *ngIf="!isViewerMode">
      <div class="toolbar-right">
        <span class="auditor-field">
          <span class="auditor-label">审核护士签名：</span>
          <span class="auditor-combo">
            <input class="auditor-input" type="text" [(ngModel)]="auditorQuery"
                   [placeholder]="auditorName || '搜索并选择'"
                   (focus)="onAuditorFocus()" (blur)="onAuditorBlur()" />
            <ul class="auditor-menu" *ngIf="auditorOpen">
              <li class="auditor-opt empty-opt" (mousedown)="onClearAuditorMouseDown($event)">（空）</li>
              <li class="auditor-opt" *ngFor="let a of filteredAccounts" (mousedown)="onAuditorOptionMouseDown($event, a)">{{ a.accountName }}</li>
              <li class="auditor-opt no-opt" *ngIf="filteredAccounts.length === 0">无匹配账号</li>
            </ul>
          </span>
        </span>
        <app-print-page-multi-select
          [totalPages]="pages.length"
          [(selectedPages)]="selectedPrintPages"
          [disabled]="loading"
        ></app-print-page-multi-select>
        <button class="btn" (click)="onPrint()">打印</button>
      </div>
    </div>

    <div class="loading" *ngIf="loading">加载中…</div>

    <div class="sheet" *ngFor="let page of pages" [class.sheet-hidden]="!isPrintPageSelected(page.index)">
        <div class="sheet-head">
          <div class="title-line">{{hospitalName}}肠内营养耐受性评分表</div>
        </div>

        <div class="patient-info-row">
          <span class="info-item"><b>科室：</b>{{patient?.dept || ''}}</span>
          <span class="info-item"><b>姓名：</b>{{patient?.name || ''}}</span>
          <span class="info-item"><b>床号：</b>{{patient?.hisBed ? (patient.hisBed.endsWith('床') ? patient.hisBed : patient.hisBed + '床') : ''}}</span>
          <span class="info-item"><b>住院号：</b>{{patient?.mrn || ''}}</span>
          <span class="info-item"><b>年龄：</b>{{age ?? ''}}</span>
          <span class="info-item"><b>性别：</b>{{genderText(patient?.gender)}}</span>
          <span class="info-item diagnosis-item"><b>诊断：</b>{{page.diagnosis || diagnosisDisplay}}</span>
        </div>

        <table class="record-table" [style.width.px]="toleranceTableWidth">
          <colgroup>
            <col class="score-col">
            <col class="item-col">
            <col class="desc-col">
            <col class="data-col" *ngFor="let c of pagePaddedCols(page)">
          </colgroup>
          <thead>
            <tr>
              <th class="score-col">分值</th>
              <th class="item-col">项目</th>
              <th class="desc-col">症状/评估时间</th>
              <th class="data-col" *ngFor="let c of pagePaddedCols(page)">
                <div class="dt-date">{{ c ? fmtDate(c.time) : '' }}</div>
                <div class="dt-time">{{ c ? fmtTime(c.time) : '' }}</div>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr *ngFor="let r of matrix">
              <td class="score-col" *ngIf="r.rowspan > 0" [attr.rowspan]="r.rowspan">{{r.groupLabel}}</td>
              <td class="item-col">{{r.symptomLabel}}</td>
              <td class="desc-cell">{{r.desc}}</td>
              <td class="data-col" *ngFor="let c of pagePaddedCols(page)">{{ check(c, r.symptomKey, r.group) }}</td>
            </tr>

            <tr>
              <td class="sum-label" colspan="3">总分</td>
              <td class="data-col" *ngFor="let c of pagePaddedCols(page)">{{ c && c.total !== null ? c.total : '' }}</td>
            </tr>
            <tr>
              <td class="sum-label" colspan="3">营养泵输入速度（ml/h）</td>
              <td class="data-col" *ngFor="let c of pagePaddedCols(page)">{{ c ? c.yySpeed : '' }}</td>
            </tr>
            <tr>
              <td class="measure-label" colspan="3">措施：A：暂停肠内营养  B：减慢速度  C：维持原速度  D：增加速度</td>
              <td class="data-col" *ngFor="let c of pagePaddedCols(page)">{{ measureText(c) }}</td>
            </tr>
            <tr>
              <td class="sum-label" colspan="3">评估者签字</td>
              <td class="data-col" *ngFor="let c of pagePaddedCols(page)">{{ c ? (c.signName || '') : '' }}</td>
            </tr>
            <!-- 备注行：在 table 内，跨所有列 -->
            <tr>
              <td class="footnote-cell" [attr.colspan]="colsPerPage + 3">
                <div class="fn">总分：0-2分：继续肠内营养，维持原速度或增加速度，对症治疗，每班评估一次<br>3-4分：继续肠内营养，减慢速度，2h后新评估<br>≥5分：暂停肠内营养，重新评估或更换输入途径</div>
              </td>
            </tr>
          </tbody>
        </table>

        <div class="review-sign" *ngIf="page.index === pages.length">审核护士签名：{{ auditorName || '__________' }}</div>
        <div class="sheet-pageno">第 {{page.index}} 页</div>
      </div>
  `,
  styles: [`
    :host { display:block; background:#f0f2f5; height:100vh; overflow:auto;     }
    .toolbar { display:flex; justify-content:flex-end; align-items:center; padding:10px 16px; background:#fff; border-bottom:1px solid #eee; position:sticky; top:0; z-index:50; }
    .toolbar-right { display:flex; align-items:center; gap:12px; }
    .page-select select { padding:4px 8px; }
    .btn { padding:5px 16px; border:1px solid #1890ff; background:#1890ff; color:#fff; border-radius:4px; cursor:pointer; }

    /* 审核护士签名下拉（工具栏，参考 braden-form） */
    .auditor-field { display:flex; align-items:center; }
    .auditor-label { font-family:'SimSun','宋体',serif; font-size:14px; white-space:nowrap; }
    .auditor-combo { position:relative; display:inline-block; }
    .auditor-input { box-sizing:border-box; width:150px; padding:4px 8px; border:1px solid #ccc; border-radius:4px; font-size:14px; }
    .auditor-menu { position:absolute; top:100%; left:0; right:0; z-index:100; margin:2px 0 0; padding:4px 0; max-height:240px; overflow-y:auto; list-style:none; background:#fff; border:1px solid #d9d9d9; border-radius:4px; box-shadow:0 2px 8px rgba(0,0,0,0.15); }
    .auditor-opt { padding:5px 10px; font-size:14px; white-space:nowrap; cursor:pointer; }
    .auditor-opt:hover { background:#f0f7ff; }
    .auditor-opt.empty-opt, .auditor-opt.no-opt { color:#999; }
    .auditor-opt.no-opt { cursor:default; }
    .loading { padding:16px; font-family:'SimSun', '宋体', serif; }
    .sheet-hidden { display:none; }

    /* A4 横向，与亚低温一致。
       版式与打印弹窗（onPrint css 串）保持一致：字号/边距/行高取打印值；
       弹窗是 quirks 模式（height 含 padding），屏幕标准模式用 box-sizing:border-box 等价 */
    .sheet { box-sizing:border-box; width:297mm; min-height:210mm; margin:16px auto; padding:4mm 10mm 12mm; background:#fff; box-shadow:0 2px 8px rgba(0,0,0,0.15); position:relative; color:#000; }
    .sheet-head { text-align:center; padding-bottom:6px; }
    .title-line { font-family:'SimHei', '黑体', sans-serif; font-weight:700; font-size:22pt; line-height:1.35; }

    .patient-info-row { display:flex; align-items:center; width:100%; gap:18px; font-family:'SimSun', '宋体', serif; font-size:12pt; font-weight:400; white-space:nowrap; margin:2px 0; color:#000; }
    .info-item { flex:0 0 auto; white-space:nowrap; }
    .info-item b { font-weight:700; }
    .info-item b, .info-item strong { font-family:inherit; font-size:inherit; font-style:inherit; line-height:inherit; color:inherit; font-weight:700; }
    .diagnosis-item { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; }

    .record-table { width:100%; border-collapse:collapse; font-family:'SimSun', '宋体', serif; font-size:9pt; table-layout:fixed; }
    .record-table th,.record-table td { box-sizing:border-box; border:1px solid #000; text-align:center; padding:4px 3px; word-break:break-all; height:30px; }
    .record-table th { background:transparent; font-weight:700; }
    .record-table th,
    .record-table td { color:#000; }
    .record-table th { font-weight:700; }
    .record-table td { font-weight:400; }
    /* 纵向左侧固定列 + 汇总行左标签:加粗纯黑,与表头统一 */
    .record-table td.score-col,
    .record-table td.item-col,
    .record-table td.desc-cell,
    .record-table td.sum-label,
    .record-table td.measure-label { font-weight:700; color:#000; }
    .score-col { width:58px; }
    .item-col { width:78px; }
    .desc-col, .desc-cell { width:300px; text-align:left; padding-left:6px; }
    .sum-label, .measure-label { text-align:left; padding-left:6px; font-weight:700; }
    .data-col { width:88px; min-width:88px; max-width:88px; }
    .record-table th.data-col,
    .record-table td.data-col { width:88px; min-width:88px; max-width:88px; padding-left:2px; padding-right:2px; white-space:nowrap; word-break:normal; }

    /* 表格内的备注行 */
    .dt-date,.dt-time{display:block;white-space:nowrap;line-height:1.2;}

    /* 表格内的备注行 */
    .record-table td.footnote-cell{text-align:left;vertical-align:top;padding:6px 8px;font-family:'SimSun', '宋体', serif;font-size:8pt;line-height:1.3;font-weight:400;color:#000;word-break:break-all;margin-bottom:10mm;}
    .footnote-cell .fn{padding-left:3em;text-indent:-3em;}

    .sheet-pageno { position:absolute; right:0; bottom:35px; left:0; width:auto; margin:0; padding:0; box-sizing:border-box; text-align:center; font-family:'SimSun', '宋体', serif; font-size:12pt; font-weight:400; line-height:1; color:#000; white-space:nowrap; pointer-events:none; z-index:20; }
    /* 末页审核护士签名：与页码同基线右对齐（页码居中不冲突）。
       right:10mm = sheet 左右 padding，右缘与内容右缘对齐（与打印弹窗一致）；绝对定位不占文档流 */
    .review-sign { position:absolute; right:10mm; bottom:35px; margin:0; color:#000; font-family:'SimSun', '宋体', serif; font-size:12pt; font-weight:400; line-height:1; text-align:right; white-space:nowrap; z-index:20; }
    @media screen { .sheet { zoom:var(--sheet-scale,1); } }
    @media print { .no-print { display:none !important; } .sheet-hidden { display:none !important; } }
  `],
})
export class ToleranceScoreComponent implements OnInit, AfterViewInit, OnDestroy {
  private readonly API_SCORE = '/api/v1/icu/score/listByPid';
  private readonly API_HOSPITAL = '/api/v1/config/hospital';
  private readonly API_ACCOUNT = '/api/v1/icu/accounts/listByIds';

  loading = true;
  patient: any = null;
  deptName = '';
  hospitalName = '重钢总医院';
  diagnosisDisplay = '';
  age: number | null = null;

  records: ScoreRecord[] = [];
  columns: EvalColumn[] = [];
  pages: RenderPage[] = [];
  selectedPrintPages: number[] = [];
  isViewerMode = false;

  // 审核者签名
  auditorName = ''; auditorId = ''; auditorQuery = ''; auditorOpen = false;
  accountList: { accountId: string; accountName: string }[] = [];
  private blurTimer: any = null;
  private readonly AUDITOR_BLOCK = ['工程师', '美康', '他科带入', '外院带入', '其他账号'];

  readonly matrix: MatrixRow[] = SCORE_GROUPS.flatMap(g =>
    SYMPTOMS.map((s, i) => ({
      group: g,
      groupLabel: `${g}分/项`,
      rowspan: i === 0 ? SYMPTOMS.length : 0,
      symptomKey: s.key,
      symptomLabel: s.label,
      desc: s.descs[g] ?? '',
    })),
  );

  readonly colsPerPage = 6;
  readonly toleranceFixedWidth = 58 + 78 + 300;
  readonly toleranceDataColWidth = 88;
  get toleranceTableWidth(): number { return this.toleranceFixedWidth + this.colsPerPage * this.toleranceDataColWidth; }
  private pid = '';
  private destroy$ = new Subject<void>();
  private ro?: ResizeObserver;
  private __lastPid: string | null = null;

  constructor(
    private http: HttpClient,
    private hostPatient: HostPatientService,
    private cdr: ChangeDetectorRef,
    private host: ElementRef,
    private contextService: IcuFormViewerContextService,
    private diagHistory: DiagnosisHistoryService,
  ) {}

  ngOnInit(): void {
    this.contextService.getContext$().pipe(
      takeUntil(this.destroy$),
    ).subscribe(ctx => {
      this.isViewerMode = ctx.isViewerMode;
      this.cdr.markForCheck();
    });
    this.loadHospitalName();
    this.loadAccountList();
    this.hostPatient.patient$.pipe(
      filter(p => !!p),
      map(p => ({ p, pid: String(p.id || '').trim() })),
      filter(({ pid }) => !!pid),
      tap(({ pid }) => { if (pid !== this.__lastPid) this.__lastPid = pid; }),
      distinctUntilChanged((a, b) => a.pid === b.pid),
      switchMap(({ p, pid }) => this.diagHistory.ensurePatient(p).pipe(map(ep => ({ p: ep, pid })))),
      tap(({ p, pid }) => {
        this.resetForm();
        this.patient = p;
        this.pid = pid;
        this.age = this.calcAge(p.birthday);
        this.diagnosisDisplay = this.formatDiagnosis(p.clinicalDiagnosis);
        this.loadAuditor();
      }),
      switchMap(({ pid }) => this.loadFromServer(pid)),
      takeUntil(this.destroy$),
    ).subscribe();
  }

  ngAfterViewInit(): void {
    this.fitScale();
    this.ro = new ResizeObserver(() => this.fitScale());
    this.ro.observe(this.host.nativeElement);
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
    this.ro?.disconnect();
  }

  /** 切换患者时清空所有界面状态并立即刷新（数据链路可能不在 Angular zone 内） */
  private resetForm(): void {
    this.records = [];
    this.columns = [];
    this.pages = [];
    this.selectedPrintPages = [];
    this.age = null;
    this.diagnosisDisplay = '';
    this.auditorName = ''; this.auditorId = ''; this.auditorQuery = ''; this.auditorOpen = false;
    this.cdr.detectChanges();
  }

  private loadFromServer(pid: string) {
    this.loading = true;
    return this.http
      .get<ScoreRecord[]>(this.API_SCORE, { params: { pid, scoreType: SCORE_TYPE } })
      .pipe(
        tap((res) => {
          const list = Array.isArray(res) ? res : res ? [res as any] : [];
          this.records = list.filter(r => r && r.valid === true && r.scoreType === SCORE_TYPE);
          this.buildColumns();
        }),
        finalize(() => { this.loading = false; this.cdr.detectChanges(); }),
      );
  }

  private buildColumns(): void {
    const cols: EvalColumn[] = this.records
      .filter(r => !!r.time)
      .map(r => ({
        time: r.time!,
        bellySerious: this.num(r.toleranceScore?.bellySerious),
        nausea: this.num(r.toleranceScore?.nausea),
        diarrhea: this.num(r.toleranceScore?.diarrhea),
        total: this.num(r.total),
        yySpeed: this.str(r.toleranceScore?.yySpeed),
        measures: this.parseMeasures(r.nurseMeasureList),
        signUserId: r.inputUserId,
        signName: r.inputUser || '',
      }))
      .sort((a, b) => this.ts(a.time) - this.ts(b.time));
    this.columns = cols;

    const userIds = [...new Set(cols.map(c => c.signUserId).filter(Boolean) as string[])];
    if (userIds.length) {
      this.http.get<any[]>(this.API_ACCOUNT, { params: { ids: userIds.join(',') } }).subscribe({
        next: (accounts) => {
          const nameMap = new Map<string, string>();
          if (Array.isArray(accounts)) {
            for (const a of accounts) {
              const aid = a?._id || a?.id;
              if (aid) nameMap.set(String(aid), a?.trueName || '');
            }
          }
          for (const col of this.columns) {
            if (col.signUserId && nameMap.has(col.signUserId)) {
              col.signName = nameMap.get(col.signUserId) || col.signName;
            }
          }
          this.paginate();
    this.cdr.detectChanges();
          this.cdr.detectChanges();
        },
        error: () => { this.paginate();
    this.cdr.detectChanges(); this.cdr.detectChanges(); },
      });
    } else {
      this.paginate();
    this.cdr.detectChanges();
    }
  }

  /** 某列某症状是否在该分值行打√ */
  check(col: EvalColumn | null, key: string, group: number): string {
    if (!col) return '';
    return (col as any)[key] === group ? '√' : '';
  }

  measureText(col: EvalColumn | null): string {
    return col ? col.measures.join('、') : '';
  }

  private parseMeasures(list?: NurseMeasure[]): string[] {
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const m of list) {
      if (!m || m.value !== true) continue;
      const ch = (m.code || '').trim().charAt(0).toUpperCase();
      if (['A', 'B', 'C', 'D'].includes(ch)) out.push(ch);
    }
    return [...new Set(out)];
  }

private paginate(): void {
    const per = this.colsPerPage;
    const pages: RenderPage[] = [];
    if (!this.columns.length) {
      pages.push({ index: 1, cols: [], diagnosis: this.diagnosisForPage(null) });
    } else {
      for (let i = 0; i < this.columns.length; i += per) {
        const cols = this.columns.slice(i, i + per);
        pages.push({ index: pages.length + 1, cols, diagnosis: this.diagnosisForPage(cols[0]) });
      }
    }
    this.pages = pages;
    this.normalizeSelectedPrintPages(pages.length);
  }

  pagePaddedCols(page: RenderPage): (EvalColumn | null)[] {
    const result: (EvalColumn | null)[] = page.cols.slice(0, this.colsPerPage);
    while (result.length < this.colsPerPage) result.push(null);
    return result;
  }

  private fitScale(): void {
    const SHEET_W = 297 * (96 / 25.4);
    const avail = this.host.nativeElement.clientWidth - 32;
    const scale = Math.min(1, avail / SHEET_W);
    this.host.nativeElement.style.setProperty('--sheet-scale', String(scale));
  }

  private loadHospitalName(): void {
    this.http.get<{ hospitalName: string }>(this.API_HOSPITAL).subscribe({
      next: (res) => { if (res?.hospitalName) { this.hospitalName = res.hospitalName; this.cdr.detectChanges(); } },
      error: () => {},
    });
  }

  /* ===== 审核者下拉（可检索 + 屏蔽 + 登录者置顶），参考 braden-form ===== */
  private get baseAccounts() { return this.accountList.filter(a => a.accountName && !this.AUDITOR_BLOCK.includes(a.accountName.trim())); }
  get orderedAccounts(): { accountId: string; accountName: string }[] {
    const login = this.hostPatient.getAccount(); const loginName = (login?.trueName || '').trim();
    const list = [...this.baseAccounts];
    if (loginName && !this.AUDITOR_BLOCK.includes(loginName)) {
      const idx = list.findIndex(a => a.accountName === loginName);
      const opt = idx >= 0 ? list.splice(idx, 1)[0] : { accountId: login.username || login.accountId || login.id || '', accountName: loginName };
      return [opt, ...list];
    }
    return list;
  }
  get filteredAccounts() {
    const q = (this.auditorQuery || '').trim().toLowerCase();
    const base = this.orderedAccounts;
    return q ? base.filter(a => a.accountName.toLowerCase().includes(q)) : base;
  }
  onAuditorFocus(): void { if (this.blurTimer) { clearTimeout(this.blurTimer); this.blurTimer = null; } this.auditorOpen = true; this.auditorQuery = ''; }
  onAuditorBlur(): void { this.blurTimer = setTimeout(() => { this.auditorOpen = false; this.auditorQuery = this.auditorName; this.cdr.detectChanges(); }, 150); }
  onAuditorOptionMouseDown(event: MouseEvent, account: { accountId: string; accountName: string }): void {
    event.preventDefault();
    event.stopPropagation();
    this.selectAuditor(account);
  }
  onClearAuditorMouseDown(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.clearAuditor();
  }
  selectAuditor(a: { accountId: string; accountName: string }): void { this.auditorName = a.accountName; this.auditorId = a.accountId; this.auditorQuery = a.accountName; this.auditorOpen = false; this.saveAuditor(); }
  clearAuditor(): void { this.auditorName = ''; this.auditorId = ''; this.auditorQuery = ''; this.auditorOpen = false; this.saveAuditor(); }
  private saveAuditor(): void {
    if (!this.pid) return;
    this.http.post(API_EXTRA_SAVE, {
      pid: this.pid, formCode: FORM_CODE,
      auditorId: this.auditorId, auditorName: this.auditorName,
    }).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {},
      error: (e) => console.error('[toleranceScore] saveAuditor failed', { formCode: FORM_CODE, pid: this.pid, auditorId: this.auditorId, error: e }),
    });
  }
  private loadAuditor(): void {
    if (!this.pid) return;
    this.http.get<any>(API_EXTRA_LATEST, { params: { pid: this.pid, formCode: FORM_CODE } }).pipe(takeUntil(this.destroy$)).subscribe({
      next: (d) => {
        if (d) { this.auditorName = d.auditorName || ''; this.auditorId = d.auditorId || ''; }
        this.auditorQuery = this.auditorName;
        this.cdr.detectChanges();
      },
      error: () => this.cdr.detectChanges(),
    });
  }
  private loadAccountList(): void {
    this.http.get<any[]>(API_ACCOUNT_ALL).pipe(takeUntil(this.destroy$)).subscribe({
      next: (list) => {
        const seen = new Set<string>();
        this.accountList = (Array.isArray(list) ? list : [])
          .map(a => ({ accountId: a?.accountId || a?.username || a?.id || a?._id || '', accountName: a?.accountName || a?.trueName || a?.name || '' }))
          .filter(a => a.accountName)
          .filter(a => {
            const key = (a.accountId || '') + '|' + a.accountName;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        this.cdr.detectChanges();
      },
      error: (e) => console.error('[toleranceScore] loadAccountList failed', e),
    });
  }

  genderText(g?: string): string { if (g === 'Male' || g === 'M' || g === '男') return '男'; if (g === 'Female' || g === 'F' || g === '女') return '女'; return g || ''; }
  private calcAge(birthday?: string): number | null { if (!birthday) return null; const b = new Date(birthday); if (isNaN(b.getTime())) return null; const now = new Date(); let age = now.getFullYear() - b.getFullYear(); if (now.getMonth() < b.getMonth() || (now.getMonth() === b.getMonth() && now.getDate() < b.getDate())) age--; return age >= 0 ? age : null; }

  private formatDiagnosis(diagnosis?: string): string {
    return firstDiagnosisSegment(diagnosis, 'legacy');
  }

  /** 页诊断 = 该页第一条数据所在时间区间的诊断 */
  private diagnosisForPage(firstRecord: any): string {
    return resolvePageDiagnosis(this.patient, firstRecord, ['time'], this.diagnosisDisplay);
  }

  isPrintPageSelected(pageNumber: number, totalPages = this.pages.length): boolean {
    return shouldPrintPage(pageNumber, this.selectedPrintPages, totalPages);
  }
  private normalizeSelectedPrintPages(totalPages: number): void {
    const normalized = normalizePrintPages(this.selectedPrintPages, totalPages);
    this.selectedPrintPages = (normalized.length === totalPages && totalPages > 0) ? [] : normalized;
  }

  onPrint(): void {
    const allSheets = Array.from(this.host.nativeElement.querySelectorAll('.sheet')) as HTMLElement[];
    if (!allSheets.length) return;
    const sheets = this.pages;
    let body = '';
    allSheets.forEach((s: HTMLElement, idx: number) => {
      const pageIndex = idx + 1;
      if (!shouldPrintPage(pageIndex, this.selectedPrintPages, sheets.length)) return;
      const c = s.cloneNode(true) as HTMLElement;
      c.classList.remove('sheet-hidden');
      c.querySelectorAll('.no-print,.toolbar').forEach(el => el.remove());
      c.style.zoom = '1'; c.style.transform = 'none';
      body += '<div class="print-page" data-page-index="' + pageIndex + '">' + c.outerHTML + '</div>';
    });
    const css = `
      @page { size: A4 landscape; margin:0; }
      html,body{margin:0;padding:0;}
      body{color:#000;font-family:'SimSun','宋体',serif;}
      .print-page{box-sizing:border-box;width:297mm;height:210mm;margin:0;overflow:hidden;page-break-after:always;background:#fff;}
      .print-page:last-of-type{page-break-after:auto;}
      .sheet{box-sizing:border-box;position:relative;width:297mm;max-width:297mm;height:210mm;max-height:210mm;margin:0;padding:4mm 10mm 12mm;overflow:hidden;box-shadow:none;background:#fff;color:#000;transform:none!important;zoom:1!important;filter:none!important;text-shadow:none!important;}
      .sheet-head{text-align:center;padding-bottom:6px;}
      .title-line{font-family:'SimHei','黑体',sans-serif;font-weight:700;font-size:22pt;line-height:1.35;}
      .patient-info-row{display:flex;align-items:center;width:100%;gap:18px;font-size:12pt;font-weight:400;white-space:nowrap;margin:2px 0;color:#000;}
      .info-item{flex:0 0 auto;white-space:nowrap;}
      .diagnosis-item{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;}
      .record-table{width:100%;border-collapse:collapse;font-size:9pt;table-layout:fixed;}
      .record-table th,.record-table td{border:1px solid #000;text-align:center;padding:4px 3px;height:30px;word-break:break-all;}
      .record-table th{background:transparent;font-weight:700;} .record-table th,.record-table td{color:#000;} .record-table th{font-weight:700;} .record-table td{font-weight:400;}
      .record-table td.score-col,.record-table td.item-col,.record-table td.desc-cell,.record-table td.sum-label,.record-table td.measure-label{font-weight:700;color:#000;}
      .score-col{width:58px;} .item-col{width:78px;} .desc-col,.desc-cell{width:300px;text-align:left;padding-left:6px;}
      .sum-label,.measure-label{text-align:left;padding-left:6px;font-weight:700;}
      .data-col{width:88px;min-width:88px;max-width:88px;}
      .record-table th.data-col,.record-table td.data-col{width:88px;min-width:88px;max-width:88px;padding-left:2px;padding-right:2px;white-space:nowrap;word-break:normal;}
      .dt-date,.dt-time{display:block;white-space:nowrap;text-align:center;line-height:1.2;}
      .record-table td.footnote-cell{text-align:left;vertical-align:top;padding:6px 8px;font-size:8pt;line-height:1.3;margin-bottom:10mm;font-weight:400;color:#000;word-break:break-all;}
      .footnote-cell .fn{padding-left:3em;text-indent:-3em;}
      .sheet-pageno{position:absolute;right:0;bottom:35px;left:0;width:auto;margin:0;padding:0;box-sizing:border-box;text-align:center;font-family:'SimSun','宋体',serif;font-size:12pt;font-weight:400;line-height:1;color:#000;white-space:nowrap;pointer-events:none;z-index:20;}
      .review-sign{position:absolute;right:10mm;bottom:35px;margin:0;color:#000;font-family:'SimSun','宋体',serif;font-size:12pt;font-weight:400;line-height:1;text-align:right;white-space:nowrap;}
    `;
    const win = window.open('', '_blank', 'width=1400,height=900');
    if (!win) { alert('打印窗口被拦截，请允许弹出窗口'); return; }
    win.document.write(`<html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`);
    win.document.close();
    const doPrint = () => {
      const sheets = win.document.querySelectorAll<HTMLElement>('.sheet');
      for (const sheet of Array.from(sheets)) {
        const pn = sheet.querySelector<HTMLElement>('.sheet-pageno');
        if (!pn) { console.error('页码缺失'); }
        if (sheet.scrollWidth > sheet.clientWidth + 1) { console.warn('横向溢出: ' + (sheet.scrollWidth - sheet.clientWidth) + 'px'); }
        if (sheet.scrollHeight > sheet.clientHeight + 1) { console.warn('纵向溢出: ' + (sheet.scrollHeight - sheet.clientHeight) + 'px'); }
      }
      win.focus(); win.print();
    };
    const ready = () => { const doc = win.document as any; if (doc.fonts?.ready) { doc.fonts.ready.then(() => { requestAnimationFrame(() => requestAnimationFrame(doPrint)); }); } else { requestAnimationFrame(() => requestAnimationFrame(doPrint)); } };
    win.addEventListener('afterprint', () => { try { win.close(); } catch(e) {} });
    if ((win.document as any).readyState === 'complete') { ready(); } else { win.addEventListener('load', ready); }
  }

  fmtDate(v?: string): string { return formatShanghaiDate(v) || ''; }
  fmtTime(v?: string): string { return formatShanghaiTime(v) || ''; }
  fmtDateTime(v?: string): string { return formatShanghaiDateTime(v) || v || ''; }

  private num(v: any): number | null {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return isNaN(n) ? null : n;
  }
  private str(v: any): string { return v === null || v === undefined ? '' : String(v); }
  private ts(v?: string): number { return databaseTimeValue(v); }
}
