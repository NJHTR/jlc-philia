package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record NotificationResponse(
        long id, String type, String title, String summary, String targetView,
        Long targetId, boolean read, Instant createdAt) { }