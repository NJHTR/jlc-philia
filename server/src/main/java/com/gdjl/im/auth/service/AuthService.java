package com.gdjl.im.auth.service;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.dto.RegistrationRequest;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;
import com.gdjl.im.auth.entity.UserEntity;

public interface AuthService {
    String requestRegistrationCode(RegistrationCodeRequest request, String clientAddress);
    VerificationResponse verifyRegistrationCode(VerifyRegistrationCodeRequest request);
    void register(RegistrationRequest request);
    AuthSessionResponse login(LoginRequest request);
    UserEntity findByAccessToken(String token);
    void logout(String token);
}
