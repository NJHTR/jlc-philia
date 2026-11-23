package com.gdjl.im.mail.mapper.row;

import java.time.LocalDateTime;

import com.gdjl.im.common.dictionary.MailFolder;

public class MailSummaryRow {

    private Long entryId;
    private Long mailId;
    private Long senderId;
    private String senderName;
    private String senderEmail;
    private String subject;
    private String body;
    private String preview;
    private LocalDateTime sentAt;
    private LocalDateTime readAt;
    private LocalDateTime starredAt;
    private MailFolder folder;

    public Long getEntryId() { return entryId; }
    public void setEntryId(Long entryId) { this.entryId = entryId; }
    public Long getMailId() { return mailId; }
    public void setMailId(Long mailId) { this.mailId = mailId; }
    public Long getSenderId() { return senderId; }
    public void setSenderId(Long senderId) { this.senderId = senderId; }
    public String getSenderName() { return senderName; }
    public void setSenderName(String senderName) { this.senderName = senderName; }
    public String getSenderEmail() { return senderEmail; }
    public void setSenderEmail(String senderEmail) { this.senderEmail = senderEmail; }
    public String getSubject() { return subject; }
    public void setSubject(String subject) { this.subject = subject; }
    public String getBody() { return body; }
    public void setBody(String body) { this.body = body; }
    public String getPreview() { return preview; }
    public void setPreview(String preview) { this.preview = preview; }
    public LocalDateTime getSentAt() { return sentAt; }
    public void setSentAt(LocalDateTime sentAt) { this.sentAt = sentAt; }
    public LocalDateTime getReadAt() { return readAt; }
    public void setReadAt(LocalDateTime readAt) { this.readAt = readAt; }
    public LocalDateTime getStarredAt() { return starredAt; }
    public void setStarredAt(LocalDateTime starredAt) { this.starredAt = starredAt; }
    public MailFolder getFolder() { return folder; }
    public void setFolder(MailFolder folder) { this.folder = folder; }
}