package com.gdjl.im.auth.constant;

public final class AuthConstants {

    public static final String REGISTRATION_CODE_MESSAGE = "如果该邮箱可以注册，验证码已发送。";
    public static final int REGISTRATION_CODE_LENGTH = 6;
    public static final int REGISTRATION_CODE_SPACE = 1_000_000;
    public static final String DUMMY_PASSWORD_HASH =
            "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";
    public static final String DEFAULT_DEPARTMENT = "新成员";
    public static final String DEFAULT_JOB_TITLE = "待完善";
    public static final String DEFAULT_AVATAR_COLOR = "#5d7285";

    private AuthConstants() { }
}