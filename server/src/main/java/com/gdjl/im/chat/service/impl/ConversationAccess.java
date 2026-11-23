package com.gdjl.im.chat.service.impl;

import com.gdjl.im.chat.entity.ConversationEntity;
import com.gdjl.im.chat.mapper.ConversationMapper;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import org.springframework.stereotype.Component;

@Component
public class ConversationAccess {

    private final ConversationMapper conversationMapper;

    public ConversationAccess(ConversationMapper conversationMapper) {
        this.conversationMapper = conversationMapper;
    }

    public ConversationEntity requireMembership(long conversationId, long userId) {
        ConversationEntity conversation = conversationMapper.findById(conversationId);
        if (conversation == null) {
            throw new ApiException(BusinessErrorCode.CONVERSATION_NOT_FOUND);
        }
        if (conversationMapper.countMembership(conversationId, userId) == 0) {
            throw new ApiException(BusinessErrorCode.CONVERSATION_ACCESS_DENIED);
        }
        return conversation;
    }
}