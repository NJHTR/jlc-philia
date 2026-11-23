package com.gdjl.im.chat.entity;

import java.time.LocalDateTime;

import com.gdjl.im.common.dictionary.ConversationMemberRole;

public class ConversationMemberEntity {

    private Long conversationId;
    private Long userId;
    private ConversationMemberRole memberRole;
    private LocalDateTime joinedAt;
    private Long lastReadMessageId;

    public Long getConversationId() { return conversationId; }
    public void setConversationId(Long conversationId) { this.conversationId = conversationId; }
    public Long getUserId() { return userId; }
    public void setUserId(Long userId) { this.userId = userId; }
    public ConversationMemberRole getMemberRole() { return memberRole; }
    public void setMemberRole(ConversationMemberRole memberRole) { this.memberRole = memberRole; }
    public LocalDateTime getJoinedAt() { return joinedAt; }
    public void setJoinedAt(LocalDateTime joinedAt) { this.joinedAt = joinedAt; }
    public Long getLastReadMessageId() { return lastReadMessageId; }
    public void setLastReadMessageId(Long lastReadMessageId) { this.lastReadMessageId = lastReadMessageId; }
}