import { ChangeDetectorRef, Component, OnDestroy, OnInit } from '@angular/core';
import { AssessmentPendingService } from './assessment-pending.service';
import {
  AssessmentCell,
  AssessmentFormDef,
  AssessmentPatient,
} from './assessment-pending.models';
import { formatShanghaiDateMinute } from './form-date.util';

/**
 * 重症医学科文书待测表单矩阵。
 * 行=当前在科患者，列=7个评估表；状态由后端按当前时间（护理日07:00基准）计算。
 * 无工具栏，每60秒自动刷新以保持时间判断准确。
 */
@Component({
  standalone: false,
  selector: 'app-assessment-pending',
  templateUrl: './assessment-pending.component.html',
  styleUrls: ['./assessment-pending.component.css'],
})
export class AssessmentPendingComponent implements OnInit, OnDestroy {
  loading = true;
  error = '';
  generatedAt = '';
  patients: AssessmentPatient[] = [];
  forms: AssessmentFormDef[] = [];

  private cells: Record<string, Record<string, AssessmentCell>> = {};
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly service: AssessmentPendingService,
    private readonly cdr: ChangeDetectorRef,
  ) {}

  ngOnInit(): void {
    this.reload();
    this.timer = setInterval(() => this.reload(), 60_000);
  }

  ngOnDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  reload(): void {
    this.service.load().subscribe({
      next: res => {
        this.patients = res.patients || [];
        this.forms = res.forms || [];
        this.cells = res.cells || {};
        this.generatedAt = res.generatedAt || '';
        this.error = '';
        this.loading = false;
        this.cdr.detectChanges();
      },
      error: (err: any) => {
        this.error = '加载失败：' + (err?.error?.message || err?.message || '请检查网络/服务');
        this.loading = false;
        this.cdr.detectChanges();
      },
    });
  }

  cellOf(pid: string, formKey: string): AssessmentCell | null {
    return this.cells[pid]?.[formKey] ?? null;
  }

  statusLabel(cell: AssessmentCell | null): string {
    switch (cell?.status) {
      case 'evaluated': return '已评估';
      case 'pending': return '待评估';
      case 'notNeeded': return '无需评估';
      default: return '—';
    }
  }

  formatTime(value?: string | null): string {
    return value ? formatShanghaiDateMinute(value) : '';
  }
}
