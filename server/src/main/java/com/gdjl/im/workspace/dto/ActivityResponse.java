package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record ActivityResponse(long id, String action, String target, String targetView, Instant occurredAt) { }