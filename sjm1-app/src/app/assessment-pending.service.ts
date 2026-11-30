import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { AssessmentPendingResponse } from './assessment-pending.models';

@Injectable()
export class AssessmentPendingService {
  private readonly baseUrl = '/api/v1/icu/assessment-pending';

  constructor(private readonly http: HttpClient) {}

  load(): Observable<AssessmentPendingResponse> {
    return this.http.get<AssessmentPendingResponse>(this.baseUrl);
  }
}
