package com.gdjl.im.mail.dto;

import java.time.Instant;

public record MailDetailResponse(
        long id, String senderName, String senderEmail, String subject, String body,
        Instant sentAt, boolean read, boolean starred, String folder) { }