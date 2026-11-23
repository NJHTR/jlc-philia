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
import com.gdjl.im.chat.service.ConversationService;
import com.gdjl.im.chat.service.MessageService;
import com.gdjl.im.common.constant.ApiPaths;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.CHAT)
public class ChatController implements ChatApi {

    private final ConversationService conversationService;
    private final MessageService messageService;

    public ChatController(ConversationService conversationService, MessageService messageService) {
        this.conversationService = conversationService;
        this.messageService = messageService;
    }

    @Override
    @GetMapping("/conversations")
    public List<ConversationSummaryResponse> conversations(@AuthenticationPrincipal UserEntity user) {
        return conversationService.list(user.getId());
    }

    @Override
    @GetMapping("/contacts")
    public List<ContactResponse> contacts(@AuthenticationPrincipal UserEntity user) {
        return conversationService.contacts(user.getId());
    }

    @Override
    @GetMapping("/conversations/{conversationId}")
    public ConversationDetailResponse detail(@AuthenticationPrincipal UserEntity user,
            @PathVariable long conversationId) {
        return conversationService.detail(user.getId(), conversationId);
    }

    @Override
    @GetMapping("/conversations/{conversationId}/read-states")
    public List<ConversationMemberResponse> readStates(@AuthenticationPrincipal UserEntity user,
            @PathVariable long conversationId) {
        return conversationService.readStates(user.getId(), conversationId);
    }

    @Override
    @PostMapping("/conversations")
    public ResponseEntity<ConversationDetailResponse> create(@AuthenticationPrincipal UserEntity user,
            @Valid @RequestBody CreateConversationRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED).body(conversationService.create(user.getId(), request));
    }

    @Override
    @PostMapping("/conversations/{conversationId}/messages")
    public ResponseEntity<ChatMessageResponse> send(@AuthenticationPrincipal UserEntity user,
            @PathVariable long conversationId, @Valid @RequestBody SendMessageRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED)
                .body(messageService.send(user.getId(), conversationId, request));
    }

    @Override
    @PostMapping("/conversations/{conversationId}/read")
    public ResponseEntity<Void> markRead(@AuthenticationPrincipal UserEntity user, @PathVariable long conversationId) {
        conversationService.markRead(user.getId(), conversationId);
        return ResponseEntity.noContent().build();
    }
}
