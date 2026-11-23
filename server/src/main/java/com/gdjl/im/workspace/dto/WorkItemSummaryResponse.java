package com.gdjl.im.workspace.dto;

import java.util.List;

public record WorkItemSummaryResponse(int openCount, int doneCount, List<WorkItemResponse> items) { }