package com.gdjl.im.mail.dto;

import java.time.Instant;

public record MailSummaryResponse(
        long id, String senderName, String subject, String preview, Instant sentAt,
        boolean read, boolean starred) { }