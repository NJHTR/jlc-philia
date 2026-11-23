package com.gdjl.im.auth.security;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Locale;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

import com.gdjl.im.common.config.AuthProperties;
import org.springframework.stereotype.Component;

@Component
public class AuthHashService {

    private final AuthProperties properties;
    private final SecureRandom random = new SecureRandom();

    public AuthHashService(AuthProperties properties) {
        this.properties = properties;
    }

    public String normalizeEmail(String email) {
        return email == null ? "" : email.trim().toLowerCase(Locale.ROOT);
    }

    public String sha256(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception exception) {
            throw new IllegalStateException("Unable to hash authentication data.", exception);
        }
    }

    public String hmac(String value) {
        try {
            String secret = properties.getOtpHmacSecret();
            if (secret == null || secret.length() < 32) {
                throw new IllegalStateException("IM_AUTH_OTP_SECRET must contain at least 32 characters.");
            }
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            return HexFormat.of().formatHex(mac.doFinal(value.getBytes(StandardCharsets.UTF_8)));
        } catch (IllegalStateException exception) {
            throw exception;
        } catch (Exception exception) {
            throw new IllegalStateException("Unable to protect registration code.", exception);
        }
    }

    public String secureToken() {
        byte[] token = new byte[32];
        random.nextBytes(token);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(token);
    }
}