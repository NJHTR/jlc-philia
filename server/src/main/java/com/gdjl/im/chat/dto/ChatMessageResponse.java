package com.gdjl.im.chat.dto;

import java.time.Instant;

public record ChatMessageResponse(
        long id, long senderId, String senderName, String content, Instant createdAt, boolean own, boolean system) { }