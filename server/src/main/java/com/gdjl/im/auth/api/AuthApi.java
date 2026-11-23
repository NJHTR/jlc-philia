package com.gdjl.im.auth.api;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.AuthUserResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.dto.MessageResponse;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.RegistrationRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;

public interface AuthApi {
    ResponseEntity<MessageResponse> requestRegistrationCode(@Valid @RequestBody RegistrationCodeRequest request, HttpServletRequest httpRequest);
    VerificationResponse verifyRegistrationCode(@Valid @RequestBody VerifyRegistrationCodeRequest request);
    ResponseEntity<MessageResponse> register(@Valid @RequestBody RegistrationRequest request);
    AuthSessionResponse login(@Valid @RequestBody LoginRequest request);
    AuthUserResponse currentUser(@AuthenticationPrincipal com.gdjl.im.auth.entity.UserEntity user);
    ResponseEntity<Void> logout(@RequestHeader(name = "Authorization", required = false) String authorization);
}
