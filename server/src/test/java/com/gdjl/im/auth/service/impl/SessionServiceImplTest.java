package com.gdjl.im.auth.service.impl;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.entity.UserSessionEntity;
import com.gdjl.im.auth.enums.Gender;
import com.gdjl.im.auth.enums.UserRole;
import com.gdjl.im.auth.enums.UserStatus;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.auth.mapper.UserSessionMapper;
import com.gdjl.im.auth.security.AuthHashService;
import com.gdjl.im.common.config.AuthProperties;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.security.crypto.password.PasswordEncoder;

@ExtendWith(MockitoExtension.class)
class SessionServiceImplTest {

    private static final Clock CLOCK = Clock.fixed(Instant.parse("2026-11-02T02:00:00Z"),
            ZoneId.of("Asia/Shanghai"));

    @Mock private UserMapper userMapper;
    @Mock private UserSessionMapper sessionMapper;
    @Mock private PasswordEncoder passwordEncoder;

    private SessionServiceImpl sessionService;

    @BeforeEach
    void setUp() {
        AuthProperties properties = new AuthProperties();
        properties.setSessionTtl(Duration.ofHours(12));
        sessionService = new SessionServiceImpl(userMapper, sessionMapper, passwordEncoder,
                new AuthHashService(properties), properties, CLOCK);
    }

    @Test
    void loginPersistsOnlyTheHashOfTheIssuedToken() {
        UserEntity user = activeUser();
        when(userMapper.findByEmail("member@example.com")).thenReturn(user);
        when(passwordEncoder.matches("valid-password", "stored-password-hash")).thenReturn(true);

        AuthSessionResponse response = sessionService.login(new LoginRequest(" Member@Example.com ", "valid-password"));

        ArgumentCaptor<UserSessionEntity> sessionCaptor = ArgumentCaptor.forClass(UserSessionEntity.class);
        verify(sessionMapper).insert(sessionCaptor.capture());
        UserSessionEntity savedSession = sessionCaptor.getValue();
        assertNotEquals(response.accessToken(), savedSession.getTokenHash());
        assertEquals(64, savedSession.getTokenHash().length());
        assertEquals(user.getId(), response.user().id());
        assertEquals("member@example.com", response.user().email());
        assertEquals(LocalDateTime.ofInstant(CLOCK.instant(), CLOCK.getZone()).plusHours(12), savedSession.getExpiresAt());
        assertTrue(savedSession.getCreatedAt().isEqual(LocalDateTime.ofInstant(CLOCK.instant(), CLOCK.getZone())));
    }

    @Test
    void loginUsesTheSameCredentialErrorForAnUnknownEmail() {
        when(userMapper.findByEmail("missing@example.com")).thenReturn(null);
        when(passwordEncoder.matches("valid-password", "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy"))
                .thenReturn(false);

        ApiException exception = assertThrows(ApiException.class,
                () -> sessionService.login(new LoginRequest("missing@example.com", "valid-password")));

        assertEquals(AuthErrorCode.INVALID_CREDENTIALS, exception.getErrorCode());
        verify(sessionMapper, never()).insert(any(UserSessionEntity.class));
    }

    private UserEntity activeUser() {
        UserEntity user = new UserEntity();
        user.setId(42L);
        user.setEmail("member@example.com");
        user.setDisplayName("Team Member");
        user.setPasswordHash("stored-password-hash");
        user.setBirthday(LocalDateTime.of(1998, 5, 4, 0, 0).toLocalDate());
        user.setGender(Gender.UNSPECIFIED);
        user.setRole(UserRole.MEMBER);
        user.setStatus(UserStatus.ACTIVE);
        return user;
    }
}