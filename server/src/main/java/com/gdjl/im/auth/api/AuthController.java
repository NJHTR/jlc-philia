package com.gdjl.im.auth.api;

import com.gdjl.im.auth.dto.AuthSessionResponse;
import com.gdjl.im.auth.dto.AuthUserResponse;
import com.gdjl.im.auth.dto.LoginRequest;
import com.gdjl.im.auth.dto.MessageResponse;
import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.RegistrationRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;
import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.service.AuthService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/auth")
public class AuthController implements AuthApi {

    private final AuthService authService;

    public AuthController(AuthService authService) {
        this.authService = authService;
    }

    @Override
    @PostMapping("/registration-codes")
    public ResponseEntity<MessageResponse> requestRegistrationCode(
            @Valid @RequestBody RegistrationCodeRequest request, HttpServletRequest httpRequest) {
        String message = authService.requestRegistrationCode(request, httpRequest.getRemoteAddr());
        return ResponseEntity.accepted().body(new MessageResponse(message));
    }

    @Override
    @PostMapping("/registration-codes/verify")
    public VerificationResponse verifyRegistrationCode(@Valid @RequestBody VerifyRegistrationCodeRequest request) {
        return authService.verifyRegistrationCode(request);
    }

    @Override
    @PostMapping("/registrations")
    public ResponseEntity<MessageResponse> register(@Valid @RequestBody RegistrationRequest request) {
        authService.register(request);
        return ResponseEntity.status(HttpStatus.CREATED).body(new MessageResponse("账号已创建，请登录。"));
    }

    @Override
    @PostMapping("/login")
    public AuthSessionResponse login(@Valid @RequestBody LoginRequest request) {
        return authService.login(request);
    }

    @Override
    @GetMapping("/me")
    public AuthUserResponse currentUser(@AuthenticationPrincipal UserEntity user) {
        return AuthUserResponse.from(user);
    }

    @Override
    @PostMapping("/logout")
    public ResponseEntity<Void> logout(@RequestHeader(name = "Authorization", required = false) String authorization) {
        authService.logout(bearerToken(authorization));
        return ResponseEntity.noContent().build();
    }

    private String bearerToken(String authorization) {
        if (authorization == null || !authorization.regionMatches(true, 0, "Bearer ", 0, 7)) {
            return null;
        }
        return authorization.substring(7).trim();
    }
}
