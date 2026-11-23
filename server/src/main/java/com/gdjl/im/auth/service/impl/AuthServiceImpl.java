package com.gdjl.im.auth.service.impl;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.RegistrationRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;
import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.service.AuthService;
import com.gdjl.im.auth.service.RegistrationCodeService;
import com.gdjl.im.auth.service.RegistrationService;
import com.gdjl.im.auth.service.SessionService;
import org.springframework.stereotype.Service;

@Service
public class AuthServiceImpl implements AuthService {

    private final RegistrationCodeService registrationCodeService;
    private final RegistrationService registrationService;
    private final SessionService sessionService;

    public AuthServiceImpl(RegistrationCodeService registrationCodeService,
            RegistrationService registrationService, SessionService sessionService) {
        this.registrationCodeService = registrationCodeService;
        this.registrationService = registrationService;
        this.sessionService = sessionService;
    }

    @Override
    public String requestRegistrationCode(RegistrationCodeRequest request, String clientAddress) {
        return registrationCodeService.requestCode(request, clientAddress);
    }

    @Override
    public VerificationResponse verifyRegistrationCode(VerifyRegistrationCodeRequest request) {
        return registrationCodeService.verifyCode(request);
    }

    @Override
    public void register(RegistrationRequest request) {
        registrationService.register(request);
    }

    @Override
    public AuthSessionResponse login(LoginRequest request) {
        return sessionService.login(request);
    }

    @Override
    public UserEntity findByAccessToken(String token) {
        return sessionService.findByAccessToken(token);
    }

    @Override
    public void logout(String token) {
        sessionService.logout(token);
    }
}