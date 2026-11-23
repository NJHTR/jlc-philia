package com.gdjl.im.workspace.dto;

import java.time.Instant;

public record AnnouncementResponse(long id, String title, String body, Instant publishedAt) { }