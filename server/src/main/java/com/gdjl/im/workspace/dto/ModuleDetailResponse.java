package com.gdjl.im.workspace.dto;

import java.util.List;

public record ModuleDetailResponse(
        String key, String title, String description, List<ModuleStatResponse> stats,
        List<ModuleItemResponse> items) { }