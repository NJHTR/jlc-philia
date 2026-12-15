package com.gdjl.im.auth.service.impl;

import java.time.Duration;

import com.gdjl.im.auth.service.RegistrationEmailSender;
import com.gdjl.im.common.config.AuthProperties;
import org.springframework.mail.MailException;
import org.springframework.mail.SimpleMailMessage;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.stereotype.Component;

@Component
public class SmtpRegistrationEmailSender implements RegistrationEmailSender {

    private final JavaMailSender mailSender;
    private final AuthProperties properties;

    public SmtpRegistrationEmailSender(JavaMailSender mailSender, AuthProperties properties) {
        this.mailSender = mailSender;
        this.properties = properties;
    }

    @Override
    public void sendCode(String recipient, String code, Duration validity) {
        SimpleMailMessage message = new SimpleMailMessage();
        message.setFrom(properties.getMailFrom());
        message.setTo(recipient);
        message.setSubject("JLC Philia 邮箱验证码");
        message.setText("您好，您的 JLC Philia 注册验证码为：" + code + "。验证码将在 "
                + Math.max(1, validity.toMinutes()) + " 分钟后失效，请勿向他人透露。");
        try {
            mailSender.send(message);
        } catch (MailException exception) {
            throw exception;
        }
    }
}
