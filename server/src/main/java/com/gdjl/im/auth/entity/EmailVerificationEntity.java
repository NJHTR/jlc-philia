package com.gdjl.im.auth.entity;

import java.time.LocalDateTime;

public class EmailVerificationEntity {

    private String email;
    private String codeHash;
    private LocalDateTime codeExpiresAt;
    private LocalDateTime resendAvailableAt;
    private int failedAttempts;
    private String verifiedTokenHash;
    private LocalDateTime verifiedTokenExpiresAt;

    public String getEmail() { return email; }
    public void setEmail(String email) { this.email = email; }
    public String getCodeHash() { return codeHash; }
    public void setCodeHash(String codeHash) { this.codeHash = codeHash; }
    public LocalDateTime getCodeExpiresAt() { return codeExpiresAt; }
    public void setCodeExpiresAt(LocalDateTime codeExpiresAt) { this.codeExpiresAt = codeExpiresAt; }
    public LocalDateTime getResendAvailableAt() { return resendAvailableAt; }
    public void setResendAvailableAt(LocalDateTime resendAvailableAt) { this.resendAvailableAt = resendAvailableAt; }
    public int getFailedAttempts() { return failedAttempts; }
    public void setFailedAttempts(int failedAttempts) { this.failedAttempts = failedAttempts; }
    public String getVerifiedTokenHash() { return verifiedTokenHash; }
    public void setVerifiedTokenHash(String verifiedTokenHash) { this.verifiedTokenHash = verifiedTokenHash; }
    public LocalDateTime getVerifiedTokenExpiresAt() { return verifiedTokenExpiresAt; }
    public void setVerifiedTokenExpiresAt(LocalDateTime verifiedTokenExpiresAt) { this.verifiedTokenExpiresAt = verifiedTokenExpiresAt; }
}
