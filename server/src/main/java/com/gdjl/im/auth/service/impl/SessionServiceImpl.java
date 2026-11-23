package com.gdjl.im.auth.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;

import com.gdjl.im.auth.constant.AuthConstants;
import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.AuthUserResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.entity.UserSessionEntity;
import com.gdjl.im.auth.enums.UserStatus;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.auth.mapper.UserSessionMapper;
import com.gdjl.im.auth.security.AuthHashService;
import com.gdjl.im.auth.service.SessionService;
import com.gdjl.im.common.config.AuthProperties;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;
import com.gdjl.im.common.util.Timestamps;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SessionServiceImpl implements SessionService {

    private final UserMapper userMapper;
    private final UserSessionMapper sessionMapper;
    private final PasswordEncoder passwordEncoder;
    private final AuthHashService hashService;
    private final AuthProperties properties;
    private final Clock clock;

    public SessionServiceImpl(UserMapper userMapper, UserSessionMapper sessionMapper,
            PasswordEncoder passwordEncoder, AuthHashService hashService, AuthProperties properties, Clock clock) {
        this.userMapper = userMapper;
        this.sessionMapper = sessionMapper;
        this.passwordEncoder = passwordEncoder;
        this.hashService = hashService;
        this.properties = properties;
        this.clock = clock;
    }

    @Override
    @Transactional
    public AuthSessionResponse login(LoginRequest request) {
        String email = hashService.normalizeEmail(request.email());
        UserEntity user = userMapper.findByEmail(email);
        String encodedPassword = user == null ? AuthConstants.DUMMY_PASSWORD_HASH : user.getPasswordHash();
        boolean passwordMatches = passwordEncoder.matches(request.password(), encodedPassword);
        if (!passwordMatches || user == null) {
            throw new ApiException(AuthErrorCode.INVALID_CREDENTIALS);
        }
        if (user.getStatus() != UserStatus.ACTIVE) {
            throw new ApiException(AuthErrorCode.ACCOUNT_DISABLED);
        }

        LocalDateTime now = Timestamps.now(clock);
        String token = hashService.secureToken();
        LocalDateTime expiresAt = now.plus(properties.getSessionTtl());
        UserSessionEntity session = new UserSessionEntity();
        session.setUserId(user.getId());
        session.setTokenHash(hashService.sha256(token));
        session.setExpiresAt(expiresAt);
        session.setCreatedAt(now);
        sessionMapper.insert(session);
        return new AuthSessionResponse(token, expiresAt.atZone(clock.getZone()).toInstant(), AuthUserResponse.from(user));
    }

    @Override
    @Transactional(readOnly = true)
    public UserEntity findByAccessToken(String token) {
        if (token == null || token.isBlank()) {
            return null;
        }
        return sessionMapper.findActiveUserByTokenHash(hashService.sha256(token), Timestamps.now(clock));
    }

    @Override
    @Transactional
    public void logout(String token) {
        if (token != null && !token.isBlank()) {
            sessionMapper.revoke(hashService.sha256(token), Timestamps.now(clock));
        }
    }
}