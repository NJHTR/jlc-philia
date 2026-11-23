package com.gdjl.im.chat.dto;

public record ConversationMemberResponse(
        long id, String name, String initial, String department, String jobTitle, String role,
        Long lastReadMessageId) { }
