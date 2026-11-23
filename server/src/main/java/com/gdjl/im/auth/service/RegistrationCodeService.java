package com.gdjl.im.auth.service;

import com.gdjl.im.auth.dto.RegistrationCodeRequest;
import com.gdjl.im.auth.dto.VerificationResponse;
import com.gdjl.im.auth.dto.VerifyRegistrationCodeRequest;

public interface RegistrationCodeService {
    String requestCode(RegistrationCodeRequest request, String clientAddress);
    VerificationResponse verifyCode(VerifyRegistrationCodeRequest request);
}