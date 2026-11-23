package com.gdjl.im.mail.dto;

import java.util.List;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;

public record SendMailRequest(
        @NotEmpty @Size(max = 20) List<Long> recipientIds,
        @NotBlank @Size(max = 200) String subject,
        @NotBlank @Size(max = 20000) String body) { }