package com.gdjl.im.common.exception;

import java.time.Instant;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;

@RestControllerAdvice
public class ApiExceptionHandler {

    @ExceptionHandler(ApiException.class)
    ResponseEntity<ApiErrorResponse> handleApiException(ApiException exception, HttpServletRequest request) {
        return ResponseEntity.status(exception.getErrorCode().getStatus())
                .body(response(exception.getErrorCode(), request));
    }

    @ExceptionHandler({MethodArgumentNotValidException.class, HttpMessageNotReadableException.class})
    ResponseEntity<ApiErrorResponse> handleInvalidRequest(Exception exception, HttpServletRequest request) {
        return ResponseEntity.status(AuthErrorCode.VALIDATION_FAILED.getStatus())
                .body(response(AuthErrorCode.VALIDATION_FAILED, request));
    }

    @ExceptionHandler(DataIntegrityViolationException.class)
    ResponseEntity<ApiErrorResponse> handleConflict(DataIntegrityViolationException exception, HttpServletRequest request) {
        return ResponseEntity.status(BusinessErrorCode.CONFLICT.getStatus())
                .body(response(BusinessErrorCode.CONFLICT, request));
    }

    private ApiErrorResponse response(ApiErrorCode code, HttpServletRequest request) {
        String codeName = code instanceof Enum<?> enumCode ? enumCode.name() : BusinessErrorCode.REQUEST_FAILED.name();
        return new ApiErrorResponse(Instant.now(), code.getStatus().value(), codeName, code.getMessage(), request.getRequestURI());
    }
}