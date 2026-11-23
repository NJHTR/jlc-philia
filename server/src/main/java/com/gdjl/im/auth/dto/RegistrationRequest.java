package com.gdjl.im.auth.dto;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

public record RegistrationRequest(
        @NotBlank @Size(max = 64) String verificationToken,
        @NotBlank @Size(max = 80) String displayName,
        @NotBlank @Size(min = 10, max = 128) String password,
        @NotNull @Pattern(regexp = "\\d{4}-\\d{2}-\\d{2}") String birthday,
        @NotBlank @Pattern(regexp = "female|male|other|unspecified") String gender) { }
