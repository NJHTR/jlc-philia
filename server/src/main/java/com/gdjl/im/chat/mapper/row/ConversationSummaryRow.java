package com.gdjl.im.chat.mapper.row;

import java.time.LocalDateTime;

import com.gdjl.im.common.dictionary.ConversationType;

public class ConversationSummaryRow {

    private Long id;
    private String displayName;
    private ConversationType conversationType;
    private String preview;
    private String latestSenderName;
    private Integer unreadCount;
    private LocalDateTime updatedAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public String getDisplayName() { return displayName; }
    public void setDisplayName(String displayName) { this.displayName = displayName; }
    public ConversationType getConversationType() { return conversationType; }
    public void setConversationType(ConversationType conversationType) { this.conversationType = conversationType; }
    public String getPreview() { return preview; }
    public void setPreview(String preview) { this.preview = preview; }
    public String getLatestSenderName() { return latestSenderName; }
    public void setLatestSenderName(String latestSenderName) { this.latestSenderName = latestSenderName; }
    public Integer getUnreadCount() { return unreadCount; }
    public void setUnreadCount(Integer unreadCount) { this.unreadCount = unreadCount; }
    public LocalDateTime getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(LocalDateTime updatedAt) { this.updatedAt = updatedAt; }
}