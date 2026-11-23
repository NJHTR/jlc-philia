package com.gdjl.im.auth.enums;

import java.util.Locale;

import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;

public enum Gender {
    FEMALE,
    MALE,
    OTHER,
    UNSPECIFIED;

    public static Gender fromValue(String value) {
        if (value == null || value.isBlank()) {
            return UNSPECIFIED;
        }
        try {
            return valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException error) {
            throw new ApiException(AuthErrorCode.INVALID_REGISTRATION_DETAILS);
        }
    }
}
