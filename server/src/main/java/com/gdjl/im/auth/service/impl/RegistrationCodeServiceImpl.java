package com.gdjl.im.auth.service.impl;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.LocalDateTime;
import java.util.Locale;

import com.gdjl.im.auth.constant.AuthConstants;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;
import com.gdjl.im.auth.entity.EmailVerificationEntity;
import com.gdjl.im.auth.mapper.EmailVerificationMapper;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.auth.security.AuthHashService;
import com.gdjl.im.auth.service.RegistrationCodeService;
import com.gdjl.im.auth.service.RegistrationEmailSender;
import com.gdjl.im.common.config.AuthProperties;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;
import com.gdjl.im.common.util.Timestamps;
import org.springframework.mail.MailException;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RegistrationCodeServiceImpl implements RegistrationCodeService {

    private final UserMapper userMapper;
    private final EmailVerificationMapper verificationMapper;
    private final RegistrationEmailSender emailSender;
    private final AuthHashService hashService;
    private final AuthProperties properties;
    private final Clock clock;
    private final SecureRandom random = new SecureRandom();

    public RegistrationCodeServiceImpl(UserMapper userMapper, EmailVerificationMapper verificationMapper,
            RegistrationEmailSender emailSender, AuthHashService hashService, AuthProperties properties,
            Clock clock) {
        this.userMapper = userMapper;
        this.verificationMapper = verificationMapper;
        this.emailSender = emailSender;
        this.hashService = hashService;
        this.properties = properties;
        this.clock = clock;
    }

    @Override
    @Transactional(noRollbackFor = ApiException.class)
    public String requestCode(RegistrationCodeRequest request, String clientAddress) {
        LocalDateTime now = Timestamps.now(clock);
        String ipHash = hashService.sha256(
                clientAddress == null || clientAddress.isBlank() ? "unknown" : clientAddress);
        verificationMapper.increaseIpRequestCount(ipHash, now.minus(properties.getRateLimitWindow()), now);
        if (verificationMapper.getIpRequestCount(ipHash) > properties.getMaxCodeRequestsPerIp()) {
            throw new ApiException(AuthErrorCode.REGISTRATION_RATE_LIMITED);
        }

        String email = hashService.normalizeEmail(request.email());
        if (userMapper.findByEmail(email) != null) {
            return AuthConstants.REGISTRATION_CODE_MESSAGE;
        }
        verificationMapper.insertIfAbsent(email, now);
        EmailVerificationEntity existing = verificationMapper.findByEmailForUpdate(email);
        if (existing.getResendAvailableAt() != null && now.isBefore(existing.getResendAvailableAt())) {
            throw new ApiException(AuthErrorCode.REGISTRATION_CODE_COOLDOWN);
        }

        String code = String.format(Locale.ROOT, "%0" + AuthConstants.REGISTRATION_CODE_LENGTH + "d",
                random.nextInt(AuthConstants.REGISTRATION_CODE_SPACE));
        verificationMapper.upsertCode(email, hashService.hmac(email + ":" + code),
                now.plus(properties.getRegistrationCodeTtl()), now.plus(properties.getRegistrationResendDelay()), now);
        try {
            emailSender.sendCode(email, code, properties.getRegistrationCodeTtl());
        } catch (MailException exception) {
            verificationMapper.deleteByEmail(email);
            throw new ApiException(AuthErrorCode.MAIL_UNAVAILABLE);
        }
        return AuthConstants.REGISTRATION_CODE_MESSAGE;
    }

    @Override
    @Transactional(noRollbackFor = ApiException.class)
    public VerificationResponse verifyCode(VerifyRegistrationCodeRequest request) {
        String email = hashService.normalizeEmail(request.email());
        LocalDateTime now = Timestamps.now(clock);
        EmailVerificationEntity verification = verificationMapper.findByEmailForUpdate(email);
        if (verification == null || verification.getCodeHash() == null
                || verification.getCodeExpiresAt() == null || !verification.getCodeExpiresAt().isAfter(now)) {
            throw new ApiException(AuthErrorCode.REGISTRATION_CODE_EXPIRED);
        }
        if (verification.getFailedAttempts() >= properties.getMaxCodeAttempts()) {
            throw new ApiException(AuthErrorCode.REGISTRATION_CODE_INVALID);
        }

        String candidate = hashService.hmac(email + ":" + request.code());
        if (!MessageDigest.isEqual(verification.getCodeHash().getBytes(StandardCharsets.US_ASCII),
                candidate.getBytes(StandardCharsets.US_ASCII))) {
            verificationMapper.incrementFailedAttempts(email, properties.getMaxCodeAttempts());
            throw new ApiException(AuthErrorCode.REGISTRATION_CODE_INVALID);
        }

        String token = hashService.secureToken();
        verificationMapper.setVerifiedToken(email, hashService.sha256(token),
                now.plus(properties.getVerifiedTokenTtl()), now);
        return new VerificationResponse(token);
    }
}