package com.gdjl.im.chat.dto;

import java.util.List;

public record ConversationDetailResponse(
        long id, String name, boolean group, List<ConversationMemberResponse> members,
        List<ChatMessageResponse> messages) { }