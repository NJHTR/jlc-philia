package com.gdjl.im.common.exception;

import org.springframework.http.HttpStatus;

public enum AuthErrorCode implements ApiErrorCode {
    INVALID_CREDENTIALS(HttpStatus.UNAUTHORIZED, "邮箱或密码不正确。"),
    ACCOUNT_DISABLED(HttpStatus.FORBIDDEN, "该账号暂时不可用，请联系管理员。"),
    REGISTRATION_RATE_LIMITED(HttpStatus.TOO_MANY_REQUESTS, "验证码请求过于频繁，请稍后重试。"),
    REGISTRATION_CODE_COOLDOWN(HttpStatus.TOO_MANY_REQUESTS, "请稍后再试。"),
    REGISTRATION_CODE_INVALID(HttpStatus.BAD_REQUEST, "验证码无效，请重试。"),
    REGISTRATION_CODE_EXPIRED(HttpStatus.BAD_REQUEST, "验证码已过期，请重新获取。"),
    REGISTRATION_VERIFICATION_EXPIRED(HttpStatus.BAD_REQUEST, "邮箱验证已过期，请重新获取验证码。"),
    EMAIL_ALREADY_REGISTERED(HttpStatus.CONFLICT, "该邮箱已注册，请返回登录。"),
    INVALID_REGISTRATION_DETAILS(HttpStatus.BAD_REQUEST, "注册信息无效，请检查后重试。"),
    MAIL_UNAVAILABLE(HttpStatus.SERVICE_UNAVAILABLE, "验证码邮件暂时无法发送，请稍后重试。"),
    AUTHENTICATION_REQUIRED(HttpStatus.UNAUTHORIZED, "请先登录后继续。"),
    VALIDATION_FAILED(HttpStatus.BAD_REQUEST, "提交的信息不完整或格式不正确。"),
    REQUEST_FAILED(HttpStatus.INTERNAL_SERVER_ERROR, "服务暂时不可用，请稍后重试。");

    private final HttpStatus status;
    private final String message;

    AuthErrorCode(HttpStatus status, String message) {
        this.status = status;
        this.message = message;
    }

    @Override public HttpStatus getStatus() { return status; }
    @Override public String getMessage() { return message; }
}