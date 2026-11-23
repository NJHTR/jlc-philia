package com.gdjl.im.mail.dto;

public record MailFolderResponse(String key, String label, long total, long unread) { }