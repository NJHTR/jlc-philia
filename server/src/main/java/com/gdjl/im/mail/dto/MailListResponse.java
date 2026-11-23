package com.gdjl.im.mail.dto;

import java.util.List;

public record MailListResponse(String folder, String label, List<MailSummaryResponse> items) { }