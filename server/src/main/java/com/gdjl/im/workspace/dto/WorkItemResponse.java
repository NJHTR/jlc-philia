package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record WorkItemResponse(
        long id, String type, String title, String detail, String status, Instant dueAt,
        String moduleKey, Instant updatedAt) { }