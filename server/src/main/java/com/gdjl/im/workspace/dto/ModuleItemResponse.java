package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record ModuleItemResponse(
        long id, String title, String subtitle, String status, String metaLabel, String metaValue,
        String linkView, Long linkId, Instant updatedAt) { }