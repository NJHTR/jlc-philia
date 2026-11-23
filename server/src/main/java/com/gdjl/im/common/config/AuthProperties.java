package com.gdjl.im.common.config;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;

import org.springframework.boot.context.properties.ConfigurationProperties;

@ConfigurationProperties(prefix = "im.auth")
public class AuthProperties {

    private String otpHmacSecret;
    private String mailFrom;
    private Duration registrationCodeTtl = Duration.ofMinutes(10);
    private Duration registrationResendDelay = Duration.ofSeconds(60);
    private Duration verifiedTokenTtl = Duration.ofMinutes(10);
    private Duration rateLimitWindow = Duration.ofMinutes(15);
    private Duration sessionTtl = Duration.ofHours(12);
    private int maxCodeRequestsPerIp = 10;
    private int maxCodeAttempts = 5;
    private List<String> allowedOrigins = new ArrayList<>();

    public String getOtpHmacSecret() { return otpHmacSecret; }
    public void setOtpHmacSecret(String otpHmacSecret) { this.otpHmacSecret = otpHmacSecret; }
    public String getMailFrom() { return mailFrom; }
    public void setMailFrom(String mailFrom) { this.mailFrom = mailFrom; }
    public Duration getRegistrationCodeTtl() { return registrationCodeTtl; }
    public void setRegistrationCodeTtl(Duration registrationCodeTtl) { this.registrationCodeTtl = registrationCodeTtl; }
    public Duration getRegistrationResendDelay() { return registrationResendDelay; }
    public void setRegistrationResendDelay(Duration registrationResendDelay) { this.registrationResendDelay = registrationResendDelay; }
    public Duration getVerifiedTokenTtl() { return verifiedTokenTtl; }
    public void setVerifiedTokenTtl(Duration verifiedTokenTtl) { this.verifiedTokenTtl = verifiedTokenTtl; }
    public Duration getRateLimitWindow() { return rateLimitWindow; }
    public void setRateLimitWindow(Duration rateLimitWindow) { this.rateLimitWindow = rateLimitWindow; }
    public Duration getSessionTtl() { return sessionTtl; }
    public void setSessionTtl(Duration sessionTtl) { this.sessionTtl = sessionTtl; }
    public int getMaxCodeRequestsPerIp() { return maxCodeRequestsPerIp; }
    public void setMaxCodeRequestsPerIp(int maxCodeRequestsPerIp) { this.maxCodeRequestsPerIp = maxCodeRequestsPerIp; }
    public int getMaxCodeAttempts() { return maxCodeAttempts; }
    public void setMaxCodeAttempts(int maxCodeAttempts) { this.maxCodeAttempts = maxCodeAttempts; }
    public List<String> getAllowedOrigins() { return allowedOrigins; }
    public void setAllowedOrigins(List<String> allowedOrigins) { this.allowedOrigins = allowedOrigins; }
}
