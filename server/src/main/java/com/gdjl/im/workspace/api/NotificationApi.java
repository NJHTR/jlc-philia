package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.workspace.dto.NotificationListResponse;
import com.gdjl.im.workspace.dto.UnreadCountResponse;
import org.springframework.http.ResponseEntity;

public interface NotificationApi {
    NotificationListResponse list(UserEntity user, int limit);
    UnreadCountResponse unreadCount(UserEntity user);
    ResponseEntity<Void> markRead(UserEntity user, long notificationId);
    ResponseEntity<Void> markAllRead(UserEntity user);
}