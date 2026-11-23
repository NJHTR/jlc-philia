package com.gdjl.im.workspace.dto;

public record UserProfileResponse(
        long id, String displayName, String email, String department, String jobTitle,
        String avatarColor, String role) { }