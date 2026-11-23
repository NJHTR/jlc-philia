package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record ProjectResponse(
        long id, String name, String category, String location, String status, int progress,
        String imageUrl, String imageAlt, Instant updatedAt) { }