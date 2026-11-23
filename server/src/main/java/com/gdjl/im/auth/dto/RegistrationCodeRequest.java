package com.gdjl.im.auth.dto;

import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Size;

public record RegistrationCodeRequest(
        @NotBlank @Email @Size(max = 254) String email) { }
