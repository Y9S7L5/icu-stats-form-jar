package com.smartcare.backend.controller;

import com.smartcare.backend.dto.AssessmentPendingResponse;
import com.smartcare.backend.service.AssessmentPendingService;
import org.springframework.web.bind.annotation.*;

/**
 * 重症医学科文书待测表单矩阵接口。
 * 行=当前在科患者，列=7个评估表，单元格为按当前时间计算的评估状态。
 */
@RestController
@RequestMapping("/api/v1/icu/assessment-pending")
@CrossOrigin(origins = {"*"})
public class AssessmentPendingController {

    private final AssessmentPendingService assessmentPendingService;

    public AssessmentPendingController(AssessmentPendingService assessmentPendingService) {
        this.assessmentPendingService = assessmentPendingService;
    }

    @GetMapping
    public AssessmentPendingResponse get() {
        return assessmentPendingService.build();
    }
}
