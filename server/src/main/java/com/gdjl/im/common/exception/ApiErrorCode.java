package com.gdjl.im.common.exception;

import org.springframework.http.HttpStatus;

public interface ApiErrorCode {
    HttpStatus getStatus();
    String getMessage();
}