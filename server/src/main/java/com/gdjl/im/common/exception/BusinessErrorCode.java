package com.gdjl.im.common.exception;

import org.springframework.http.HttpStatus;

public enum BusinessErrorCode implements ApiErrorCode {
    CONVERSATION_NOT_FOUND(HttpStatus.NOT_FOUND, "会话不存在或已被移除。"),
    CONVERSATION_ACCESS_DENIED(HttpStatus.FORBIDDEN, "你不在该会话中。"),
    INVALID_CONVERSATION(HttpStatus.BAD_REQUEST, "会话成员或名称无效。"),
    INVALID_MESSAGE(HttpStatus.BAD_REQUEST, "消息内容不能为空。"),
    CONTACT_NOT_FOUND(HttpStatus.NOT_FOUND, "所选联系人不存在。"),
    MAIL_NOT_FOUND(HttpStatus.NOT_FOUND, "邮件不存在或已被移除。"),
    MAIL_ACCESS_DENIED(HttpStatus.FORBIDDEN, "你没有访问该邮件的权限。"),
    MAIL_FOLDER_INVALID(HttpStatus.BAD_REQUEST, "邮箱目录无效。"),
    INVALID_MAIL(HttpStatus.BAD_REQUEST, "邮件内容不完整。"),
    MODULE_NOT_FOUND(HttpStatus.NOT_FOUND, "业务模块不存在或已停用。"),
    WORK_ITEM_NOT_FOUND(HttpStatus.NOT_FOUND, "待办不存在或已处理。"),
    NOTIFICATION_NOT_FOUND(HttpStatus.NOT_FOUND, "提醒不存在。"),
    SEARCH_QUERY_REQUIRED(HttpStatus.BAD_REQUEST, "请输入搜索关键词。"),
    CONFLICT(HttpStatus.CONFLICT, "数据状态已发生变化，请刷新后重试。"),
    REQUEST_FAILED(HttpStatus.INTERNAL_SERVER_ERROR, "服务暂时不可用，请稍后重试。");

    private final HttpStatus status;
    private final String message;

    BusinessErrorCode(HttpStatus status, String message) {
        this.status = status;
        this.message = message;
    }

    @Override public HttpStatus getStatus() { return status; }
    @Override public String getMessage() { return message; }
}