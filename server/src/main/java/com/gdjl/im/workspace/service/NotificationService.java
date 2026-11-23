package com.gdjl.im.workspace.service;

import java.util.Collection;

import com.gdjl.im.common.dictionary.NotificationType;
import com.gdjl.im.workspace.dto.NotificationListResponse;

public interface NotificationService {
    void notifyUsers(Collection<Long> userIds, NotificationType type, String title, String summary,
            String targetView, Long targetId);
    NotificationListResponse list(long userId, int limit);
    int unreadCount(long userId);
    void markRead(long userId, long notificationId);
    void markAllRead(long userId);
}