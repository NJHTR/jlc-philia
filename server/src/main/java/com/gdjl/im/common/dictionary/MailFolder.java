package com.gdjl.im.common.dictionary;

import java.util.Locale;

import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;

public enum MailFolder {
    INBOX("收件箱", false),
    STARRED("星标邮件", true),
    DRAFT("草稿箱", false),
    SENT("已发送", false),
    TRASH("已删除", false),
    SPAM("垃圾邮件", false);

    private final String label;
    private final boolean virtual;

    MailFolder(String label, boolean virtual) {
        this.label = label;
        this.virtual = virtual;
    }

    public String getLabel() { return label; }
    public boolean isVirtual() { return virtual; }

    public static MailFolder fromKey(String value) {
        if (value == null || value.isBlank()) {
            return INBOX;
        }
        try {
            return valueOf(value.trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException exception) {
            throw new ApiException(BusinessErrorCode.MAIL_FOLDER_INVALID);
        }
    }
}