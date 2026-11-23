package com.gdjl.im.chat.service;

import java.util.List;

import com.gdjl.im.chat.dto.ContactResponse;
import com.gdjl.im.chat.dto.ConversationDetailResponse;
import com.gdjl.im.chat.dto.ConversationMemberResponse;
import com.gdjl.im.chat.dto.ConversationSummaryResponse;
import com.gdjl.im.chat.dto.CreateConversationRequest;

public interface ConversationService {
    List<ConversationSummaryResponse> list(long userId);
    List<ContactResponse> contacts(long userId);
    ConversationDetailResponse create(long userId, CreateConversationRequest request);
    ConversationDetailResponse detail(long userId, long conversationId);
    List<ConversationMemberResponse> readStates(long userId, long conversationId);
    void markRead(long userId, long conversationId);
}
