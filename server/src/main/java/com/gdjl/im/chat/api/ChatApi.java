package com.gdjl.im.chat.api;

import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.chat.dto.ChatMessageResponse;
import com.gdjl.im.chat.dto.ContactResponse;
import com.gdjl.im.chat.dto.ConversationDetailResponse;
import com.gdjl.im.chat.dto.ConversationMemberResponse;
import com.gdjl.im.chat.dto.ConversationSummaryResponse;
import com.gdjl.im.chat.dto.CreateConversationRequest;
import com.gdjl.im.chat.dto.SendMessageRequest;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestBody;

public interface ChatApi {
    List<ConversationSummaryResponse> conversations(UserEntity user);
    List<ContactResponse> contacts(UserEntity user);
    ConversationDetailResponse detail(UserEntity user, @PathVariable long conversationId);
    List<ConversationMemberResponse> readStates(UserEntity user, @PathVariable long conversationId);
    ResponseEntity<ConversationDetailResponse> create(UserEntity user,
            @Valid @RequestBody CreateConversationRequest request);
    ResponseEntity<ChatMessageResponse> send(UserEntity user, @PathVariable long conversationId,
            @Valid @RequestBody SendMessageRequest request);
    ResponseEntity<Void> markRead(UserEntity user, @PathVariable long conversationId);
}
