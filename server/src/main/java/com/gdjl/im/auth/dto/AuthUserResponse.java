package com.gdjl.im.auth.dto;

import com.gdjl.im.auth.entity.UserEntity;

public record AuthUserResponse(long id, String email, String displayName, String role,
        String department, String jobTitle, String avatarColor) {

    public static AuthUserResponse from(UserEntity user) {
        return new AuthUserResponse(user.getId(), user.getEmail(), user.getDisplayName(), user.getRole().name(),
                user.getDepartment(), user.getJobTitle(), user.getAvatarColor());
    }
}