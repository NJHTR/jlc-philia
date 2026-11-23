package com.gdjl.im.mail.dto;

import java.time.Instant;

public record MailRecipientSuggestionResponse(
        long id, String displayName, String initial, String email, String department, String jobTitle,
        String avatarColor, long sentCount, Instant lastSentAt) { }
