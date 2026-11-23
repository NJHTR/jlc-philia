package com.gdjl.im.mail.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

public record ReplyMailRequest(@NotBlank @Size(max = 20000) String body) { }