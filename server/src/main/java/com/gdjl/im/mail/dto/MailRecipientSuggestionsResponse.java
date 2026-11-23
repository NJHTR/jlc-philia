package com.gdjl.im.mail.dto;

import java.util.List;

public record MailRecipientSuggestionsResponse(
        List<MailRecipientSuggestionResponse> frequent,
        List<MailRecipientSuggestionResponse> recent) { }
