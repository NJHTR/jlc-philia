package com.gdjl.im.chat.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.chat.dto.ChatMessageResponse;
import com.gdjl.im.chat.dto.SendMessageRequest;
import com.gdjl.im.chat.entity.ConversationEntity;
import com.gdjl.im.chat.entity.MessageEntity;
import com.gdjl.im.chat.mapper.ConversationMapper;
import com.gdjl.im.chat.mapper.MessageMapper;
import com.gdjl.im.chat.service.MessageService;
import com.gdjl.im.common.dictionary.ConversationType;
import com.gdjl.im.common.dictionary.MessageType;
import com.gdjl.im.common.dictionary.NotificationType;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.TextUtils;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.workspace.service.NotificationService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class MessageServiceImpl implements MessageService {

    private final ConversationMapper conversationMapper;
    private final MessageMapper messageMapper;
    private final UserMapper userMapper;
    private final ConversationAccess conversationAccess;
    private final NotificationService notificationService;
    private final Clock clock;

    public MessageServiceImpl(ConversationMapper conversationMapper, MessageMapper messageMapper,
            UserMapper userMapper, ConversationAccess conversationAccess,
            NotificationService notificationService, Clock clock) {
        this.conversationMapper = conversationMapper;
        this.messageMapper = messageMapper;
        this.userMapper = userMapper;
        this.conversationAccess = conversationAccess;
        this.notificationService = notificationService;
        this.clock = clock;
    }

    @Override
    @Transactional
    public ChatMessageResponse send(long userId, long conversationId, SendMessageRequest request) {
        ConversationEntity conversation = conversationAccess.requireMembership(conversationId, userId);
        String content = request.content().trim();
        if (content.isEmpty()) {
            throw new ApiException(BusinessErrorCode.INVALID_MESSAGE);
        }
        LocalDateTime now = Timestamps.now(clock);
        MessageEntity message = new MessageEntity();
        message.setConversationId(conversationId);
        message.setSenderId(userId);
        message.setMessageType(MessageType.TEXT);
        message.setContent(content);
        message.setCreatedAt(now);
        messageMapper.insert(message);
        conversationMapper.touch(conversationId, now);

        UserEntity sender = userMapper.findActiveById(userId);
        String senderName = sender == null ? "成员" : sender.getDisplayName();
        List<Long> recipients = conversationMapper.findMemberIds(conversationId).stream()
                .filter(memberId -> memberId != userId).toList();
        String title = conversation.getConversationType() == ConversationType.GROUP
                ? conversation.getName() + "有新消息" : senderName + " 发来新消息";
        notificationService.notifyUsers(recipients, NotificationType.MESSAGE, title,
                content, "messages", conversationId);
        return new ChatMessageResponse(message.getId(), userId, senderName, content,
                Timestamps.toInstant(now, clock), true, false);
    }
}