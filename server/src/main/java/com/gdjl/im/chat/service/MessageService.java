package com.gdjl.im.chat.service;

import com.gdjl.im.chat.dto.ChatMessageResponse;
import com.gdjl.im.chat.dto.SendMessageRequest;

public interface MessageService {
    ChatMessageResponse send(long userId, long conversationId, SendMessageRequest request);
}