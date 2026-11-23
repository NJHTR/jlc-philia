package com.gdjl.im.mail.entity;

import java.time.LocalDateTime;

import com.gdjl.im.common.dictionary.MailFolder;

public class MailEntryEntity {

    private Long id;
    private Long mailId;
    private Long ownerId;
    private MailFolder folder;
    private LocalDateTime readAt;
    private LocalDateTime starredAt;
    private LocalDateTime createdAt;
    private LocalDateTime updatedAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public Long getMailId() { return mailId; }
    public void setMailId(Long mailId) { this.mailId = mailId; }
    public Long getOwnerId() { return ownerId; }
    public void setOwnerId(Long ownerId) { this.ownerId = ownerId; }
    public MailFolder getFolder() { return folder; }
    public void setFolder(MailFolder folder) { this.folder = folder; }
    public LocalDateTime getReadAt() { return readAt; }
    public void setReadAt(LocalDateTime readAt) { this.readAt = readAt; }
    public LocalDateTime getStarredAt() { return starredAt; }
    public void setStarredAt(LocalDateTime starredAt) { this.starredAt = starredAt; }
    public LocalDateTime getCreatedAt() { return createdAt; }
    public void setCreatedAt(LocalDateTime createdAt) { this.createdAt = createdAt; }
    public LocalDateTime getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(LocalDateTime updatedAt) { this.updatedAt = updatedAt; }
}