package com.gdjl.im.auth.service;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.entity.UserEntity;

public interface SessionService {
    AuthSessionResponse login(LoginRequest request);
    UserEntity findByAccessToken(String token);
    void logout(String token);
}