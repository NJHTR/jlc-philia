package com.gdjl.im.auth.service;

import com.gdjl.im.auth.dto.RegistrationRequest;

public interface RegistrationService {
    void register(RegistrationRequest request);
}