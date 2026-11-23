package com.gdjl.im.chat.dto;

public record ContactResponse(
        long id, String displayName, String initial, String email, String department,
        String jobTitle, String avatarColor) { }