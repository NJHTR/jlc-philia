package com.gdjl.im.mail.mapper.row;

import java.time.LocalDateTime;

public class MailRecipientSuggestionRow {

    private Long id;
    private String displayName;
    private String email;
    private String department;
    private String jobTitle;
    private String avatarColor;
    private Long sentCount;
    private LocalDateTime lastSentAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public String getDisplayName() { return displayName; }
    public void setDisplayName(String displayName) { this.displayName = displayName; }
    public String getEmail() { return email; }
    public void setEmail(String email) { this.email = email; }
    public String getDepartment() { return department; }
    public void setDepartment(String department) { this.department = department; }
    public String getJobTitle() { return jobTitle; }
    public void setJobTitle(String jobTitle) { this.jobTitle = jobTitle; }
    public String getAvatarColor() { return avatarColor; }
    public void setAvatarColor(String avatarColor) { this.avatarColor = avatarColor; }
    public Long getSentCount() { return sentCount; }
    public void setSentCount(Long sentCount) { this.sentCount = sentCount; }
    public LocalDateTime getLastSentAt() { return lastSentAt; }
    public void setLastSentAt(LocalDateTime lastSentAt) { this.lastSentAt = lastSentAt; }
}
