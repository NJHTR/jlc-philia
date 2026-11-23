package com.gdjl.im.auth.dto;

import java.time.Instant;

public record AuthSessionResponse(String accessToken, Instant expiresAt, AuthUserResponse user) { }
