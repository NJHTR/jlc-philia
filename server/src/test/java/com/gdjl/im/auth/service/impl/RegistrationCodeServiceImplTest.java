package com.gdjl.im.auth.service.impl;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;

import com.gdjl.im.auth.constant.AuthConstants;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.entity.EmailVerificationEntity;
import com.gdjl.im.auth.mapper.EmailVerificationMapper;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.auth.security.AuthHashService;
import com.gdjl.im.auth.service.RegistrationEmailSender;
import com.gdjl.im.common.config.AuthProperties;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

@ExtendWith(MockitoExtension.class)
class RegistrationCodeServiceImplTest {

    private static final Clock CLOCK = Clock.fixed(Instant.parse("2026-11-02T02:00:00Z"),
            ZoneId.of("Asia/Shanghai"));

    @Mock private UserMapper userMapper;
    @Mock private EmailVerificationMapper verificationMapper;
    @Mock private RegistrationEmailSender emailSender;

    private RegistrationCodeServiceImpl service;

    @BeforeEach
    void setUp() {
        AuthProperties properties = new AuthProperties();
        properties.setOtpHmacSecret("0123456789abcdef0123456789abcdef");
        properties.setRegistrationCodeTtl(Duration.ofMinutes(10));
        properties.setRegistrationResendDelay(Duration.ofSeconds(60));
        properties.setRateLimitWindow(Duration.ofMinutes(15));
        properties.setMaxCodeRequestsPerIp(10);
        service = new RegistrationCodeServiceImpl(userMapper, verificationMapper, emailSender,
                new AuthHashService(properties), properties, CLOCK);
    }

    @Test
    void requestCodeStoresOnlyAnHmacOfTheDeliveredCode() {
        when(verificationMapper.getIpRequestCount(anyString())).thenReturn(1);
        when(userMapper.findByEmail("new@example.com")).thenReturn(null);
        when(verificationMapper.findByEmailForUpdate("new@example.com")).thenReturn(new EmailVerificationEntity());
        when(verificationMapper.upsertCode(anyString(), anyString(), any(LocalDateTime.class),
                any(LocalDateTime.class), any(LocalDateTime.class))).thenReturn(1);

        String message = service.requestCode(new RegistrationCodeRequest(" New@Example.com "), "127.0.0.1");

        ArgumentCaptor<String> codeCaptor = ArgumentCaptor.forClass(String.class);
        verify(emailSender).sendCode(eq("new@example.com"), codeCaptor.capture(), eq(Duration.ofMinutes(10)));
        ArgumentCaptor<String> hashCaptor = ArgumentCaptor.forClass(String.class);
        verify(verificationMapper).upsertCode(eq("new@example.com"), hashCaptor.capture(),
                any(LocalDateTime.class), any(LocalDateTime.class), any(LocalDateTime.class));

        String code = codeCaptor.getValue();
        String hash = hashCaptor.getValue();
        assertEquals(6, code.length());
        assertNotEquals(code, hash);
        assertEquals(64, hash.length());
        assertTrue(message.contains("验证码已发送"));
        assertEquals(AuthConstants.REGISTRATION_CODE_MESSAGE, message);
    }
}