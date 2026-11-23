package com.gdjl.im.chat.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Objects;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.chat.dto.ContactResponse;
import com.gdjl.im.chat.dto.ConversationDetailResponse;
import com.gdjl.im.chat.dto.ConversationMemberResponse;
import com.gdjl.im.chat.dto.ConversationSummaryResponse;
import com.gdjl.im.chat.dto.CreateConversationRequest;
import com.gdjl.im.chat.entity.ConversationEntity;
import com.gdjl.im.chat.entity.ConversationMemberEntity;
import com.gdjl.im.chat.entity.MessageEntity;
import com.gdjl.im.chat.mapper.ConversationMapper;
import com.gdjl.im.chat.mapper.MessageMapper;
import com.gdjl.im.chat.mapper.row.ConversationMemberRow;
import com.gdjl.im.chat.service.ConversationService;
import com.gdjl.im.common.constant.BusinessConstants;
import com.gdjl.im.common.dictionary.ConversationMemberRole;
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
public class ConversationServiceImpl implements ConversationService {

    private final ConversationMapper conversationMapper;
    private final MessageMapper messageMapper;
    private final UserMapper userMapper;
    private final NotificationService notificationService;
    private final ConversationAccess conversationAccess;
    private final Clock clock;

    public ConversationServiceImpl(ConversationMapper conversationMapper, MessageMapper messageMapper,
            UserMapper userMapper, NotificationService notificationService,
            ConversationAccess conversationAccess, Clock clock) {
        this.conversationMapper = conversationMapper;
        this.messageMapper = messageMapper;
        this.userMapper = userMapper;
        this.notificationService = notificationService;
        this.conversationAccess = conversationAccess;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public List<ConversationSummaryResponse> list(long userId) {
        return conversationMapper.findForUser(userId).stream().map(row -> {
            String preview = row.getPreview() == null ? "暂无消息" : row.getPreview();
            if (row.getLatestSenderName() != null) {
                preview = row.getLatestSenderName() + "：" + preview;
            }
            return new ConversationSummaryResponse(row.getId(), row.getDisplayName(),
                    TextUtils.initial(row.getDisplayName()), preview, row.getLatestSenderName(),
                    Timestamps.toInstant(row.getUpdatedAt(), clock),
                    row.getUnreadCount() == null ? 0 : row.getUnreadCount(),
                    row.getConversationType() == ConversationType.GROUP);
        }).toList();
    }

    @Override
    @Transactional(readOnly = true)
    public List<ContactResponse> contacts(long userId) {
        return userMapper.findContacts(userId, BusinessConstants.MAX_PAGE_SIZE).stream()
                .map(row -> new ContactResponse(row.getId(), row.getDisplayName(),
                        TextUtils.initial(row.getDisplayName()), row.getEmail(), row.getDepartment(),
                        row.getJobTitle(), row.getAvatarColor()))
                .toList();
    }

    @Override
    @Transactional
    public ConversationDetailResponse create(long userId, CreateConversationRequest request) {
        List<Long> memberIds = request.memberIds().stream().filter(Objects::nonNull)
                .filter(id -> id != userId).distinct().toList();
        if (memberIds.isEmpty() || memberIds.size() > BusinessConstants.MAX_GROUP_MEMBERS) {
            throw new ApiException(BusinessErrorCode.INVALID_CONVERSATION);
        }
        if (userMapper.findActiveByIds(memberIds).size() != memberIds.size()) {
            throw new ApiException(BusinessErrorCode.CONTACT_NOT_FOUND);
        }
        String name = request.name() == null ? null : request.name().trim();
        boolean direct = memberIds.size() == 1 && (name == null || name.isBlank());
        if (direct) {
            ConversationEntity existing = conversationMapper.findDirectBetween(userId, memberIds.get(0));
            if (existing != null) {
                return detail(userId, existing.getId());
            }
        } else if (name == null || name.isBlank()) {
            throw new ApiException(BusinessErrorCode.INVALID_CONVERSATION);
        }

        LocalDateTime now = Timestamps.now(clock);
        ConversationEntity conversation = new ConversationEntity();
        conversation.setName(direct ? null : name);
        conversation.setConversationType(direct ? ConversationType.DIRECT : ConversationType.GROUP);
        conversation.setCreatedBy(userId);
        conversation.setCreatedAt(now);
        conversation.setUpdatedAt(now);
        conversationMapper.insert(conversation);
        insertMember(conversation.getId(), userId, ConversationMemberRole.OWNER, now);
        memberIds.forEach(memberId -> insertMember(conversation.getId(), memberId, ConversationMemberRole.MEMBER, now));

        MessageEntity notice = new MessageEntity();
        notice.setConversationId(conversation.getId());
        notice.setSenderId(userId);
        notice.setMessageType(MessageType.SYSTEM);
        notice.setContent("会话已创建");
        notice.setCreatedAt(now);
        messageMapper.insert(notice);
        conversationMapper.updateLastRead(conversation.getId(), userId, notice.getId());

        UserEntity creator = userMapper.findActiveById(userId);
        String displayName = direct
                ? (creator == null ? "成员" : creator.getDisplayName()) + " 发起了会话"
                : "你被加入会话：" + name;
        notificationService.notifyUsers(memberIds, NotificationType.SYSTEM, "新的会话", displayName,
                "messages", conversation.getId());
        return detail(userId, conversation.getId());
    }

    @Override
    @Transactional(readOnly = true)
    public ConversationDetailResponse detail(long userId, long conversationId) {
        ConversationEntity conversation = conversationAccess.requireMembership(conversationId, userId);
        List<ConversationMemberRow> memberRows = conversationMapper.findMembers(conversationId);
        String name = displayName(conversation, memberRows, userId);
        boolean group = conversation.getConversationType() == ConversationType.GROUP;
        List<ConversationMemberResponse> members = memberResponses(memberRows);
        var messages = messageMapper.findRecent(conversationId, BusinessConstants.MAX_PAGE_SIZE).stream()
                .map(message -> new com.gdjl.im.chat.dto.ChatMessageResponse(message.getId(), message.getSenderId(),
                        message.getSenderName(), message.getContent(),
                        Timestamps.toInstant(message.getCreatedAt(), clock), message.getSenderId() == userId,
                        message.getMessageType() == MessageType.SYSTEM))
                .toList();
        return new ConversationDetailResponse(conversationId, name, group, members, messages);
    }

    @Override
    @Transactional(readOnly = true)
    public List<ConversationMemberResponse> readStates(long userId, long conversationId) {
        conversationAccess.requireMembership(conversationId, userId);
        return memberResponses(conversationMapper.findMembers(conversationId));
    }

    @Override
    @Transactional
    public void markRead(long userId, long conversationId) {
        conversationAccess.requireMembership(conversationId, userId);
        Long latestMessageId = messageMapper.findMaxId(conversationId);
        if (latestMessageId != null && latestMessageId > 0) {
            conversationMapper.updateLastRead(conversationId, userId, latestMessageId);
        }
    }

    private void insertMember(long conversationId, long userId, ConversationMemberRole role, LocalDateTime now) {
        ConversationMemberEntity member = new ConversationMemberEntity();
        member.setConversationId(conversationId);
        member.setUserId(userId);
        member.setMemberRole(role);
        member.setJoinedAt(now);
        conversationMapper.insertMember(member);
    }

    private List<ConversationMemberResponse> memberResponses(List<ConversationMemberRow> memberRows) {
        return memberRows.stream()
                .map(member -> new ConversationMemberResponse(member.getUserId(), member.getDisplayName(),
                        TextUtils.initial(member.getDisplayName()), member.getDepartment(), member.getJobTitle(),
                        member.getMemberRole(), member.getLastReadMessageId() == null ? 0L : member.getLastReadMessageId()))
                .toList();
    }

    private String displayName(ConversationEntity conversation, List<ConversationMemberRow> members, long userId) {
        if (conversation.getConversationType() == ConversationType.GROUP) {
            return conversation.getName();
        }
        return members.stream().filter(member -> member.getUserId() != userId)
                .map(ConversationMemberRow::getDisplayName).findFirst().orElse("私聊");
    }
}
