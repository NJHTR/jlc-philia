package com.gdjl.im.common.dictionary;

import java.util.Locale;

import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;

public enum ModuleKey {
    APPROVAL,
    DOCUMENTS,
    CALENDAR,
    ANALYTICS,
    ASSETS,
    DIRECTORY,
    MEETINGS,
    APPS;

    public String key() { return name().toLowerCase(Locale.ROOT); }

    public static ModuleKey fromKey(String value) {
        if (value == null || value.isBlank()) {
            throw new ApiException(BusinessErrorCode.MODULE_NOT_FOUND);
        }
        try {
            return valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new ApiException(BusinessErrorCode.MODULE_NOT_FOUND);
        }
    }
}