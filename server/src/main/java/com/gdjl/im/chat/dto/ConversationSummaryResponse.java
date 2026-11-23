package com.gdjl.im.chat.dto;

import java.time.Instant;

public record ConversationSummaryResponse(
        long id, String name, String avatarText, String preview, String latestSenderName,
        Instant updatedAt, int unreadCount, boolean group) { }