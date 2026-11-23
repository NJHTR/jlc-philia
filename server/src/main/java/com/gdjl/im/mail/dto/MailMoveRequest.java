package com.gdjl.im.mail.dto;

import jakarta.validation.constraints.NotBlank;

public record MailMoveRequest(@NotBlank String folder) { }