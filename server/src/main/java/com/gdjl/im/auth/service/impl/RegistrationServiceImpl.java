package com.gdjl.im.auth.service.impl;

import java.time.Clock;
import java.time.LocalDate;
import java.time.LocalDateTime;

import com.gdjl.im.auth.constant.AuthConstants;
import com.gdjl.im.auth.dto.RegistrationRequest;
import com.gdjl.im.auth.entity.EmailVerificationEntity;
import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.enums.Gender;
import com.gdjl.im.auth.enums.UserRole;
import com.gdjl.im.auth.enums.UserStatus;
import com.gdjl.im.auth.mapper.EmailVerificationMapper;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.auth.security.AuthHashService;
import com.gdjl.im.auth.service.RegistrationService;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;
import com.gdjl.im.common.util.Timestamps;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class RegistrationServiceImpl implements RegistrationService {

    private final UserMapper userMapper;
    private final EmailVerificationMapper verificationMapper;
    private final PasswordEncoder passwordEncoder;
    private final AuthHashService hashService;
    private final Clock clock;

    public RegistrationServiceImpl(UserMapper userMapper, EmailVerificationMapper verificationMapper,
            PasswordEncoder passwordEncoder, AuthHashService hashService, Clock clock) {
        this.userMapper = userMapper;
        this.verificationMapper = verificationMapper;
        this.passwordEncoder = passwordEncoder;
        this.hashService = hashService;
        this.clock = clock;
    }

    @Override
    @Transactional
    public void register(RegistrationRequest request) {
        LocalDateTime now = Timestamps.now(clock);
        String tokenHash = hashService.sha256(request.verificationToken());
        EmailVerificationEntity verification = verificationMapper.findByVerifiedTokenForUpdate(tokenHash);
        if (verification == null || verification.getVerifiedTokenExpiresAt() == null
                || !verification.getVerifiedTokenExpiresAt().isAfter(now)) {
            throw new ApiException(AuthErrorCode.REGISTRATION_VERIFICATION_EXPIRED);
        }

        String email = hashService.normalizeEmail(verification.getEmail());
        if (userMapper.findByEmail(email) != null) {
            throw new ApiException(AuthErrorCode.EMAIL_ALREADY_REGISTERED);
        }
        LocalDate birthday = parseBirthday(request.birthday());
        String displayName = request.displayName().trim();
        if (displayName.isEmpty()) {
            throw new ApiException(AuthErrorCode.INVALID_REGISTRATION_DETAILS);
        }

        UserEntity user = new UserEntity();
        user.setEmail(email);
        user.setDisplayName(displayName);
        user.setDepartment(AuthConstants.DEFAULT_DEPARTMENT);
        user.setJobTitle(AuthConstants.DEFAULT_JOB_TITLE);
        user.setAvatarColor(AuthConstants.DEFAULT_AVATAR_COLOR);
        user.setPasswordHash(passwordEncoder.encode(request.password()));
        user.setBirthday(birthday);
        user.setGender(Gender.fromValue(request.gender()));
        user.setRole(UserRole.MEMBER);
        user.setStatus(UserStatus.ACTIVE);
        user.setCreatedAt(now);
        user.setUpdatedAt(now);
        try {
            userMapper.insert(user);
        } catch (DuplicateKeyException exception) {
            throw new ApiException(AuthErrorCode.EMAIL_ALREADY_REGISTERED);
        }
        verificationMapper.deleteByEmail(email);
    }

    private LocalDate parseBirthday(String rawBirthday) {
        try {
            LocalDate birthday = LocalDate.parse(rawBirthday);
            LocalDate today = LocalDate.now(clock);
            if (birthday.isAfter(today) || birthday.isAfter(today.minusYears(13))) {
                throw new ApiException(AuthErrorCode.INVALID_REGISTRATION_DETAILS);
            }
            return birthday;
        } catch (java.time.DateTimeException exception) {
            throw new ApiException(AuthErrorCode.INVALID_REGISTRATION_DETAILS);
        }
    }
}