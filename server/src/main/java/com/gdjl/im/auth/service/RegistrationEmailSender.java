package com.gdjl.im.auth.service;

import java.time.Duration;

public interface RegistrationEmailSender {
    void sendCode(String recipient, String code, Duration validity);
}
