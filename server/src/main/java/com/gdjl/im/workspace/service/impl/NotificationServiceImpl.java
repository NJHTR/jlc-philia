package com.gdjl.im.workspace.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.Collection;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;

import com.gdjl.im.common.constant.BusinessConstants;
import com.gdjl.im.common.dictionary.NotificationType;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.TextUtils;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.workspace.dto.NotificationListResponse;
import com.gdjl.im.workspace.dto.NotificationResponse;
import com.gdjl.im.workspace.entity.NotificationEntity;
import com.gdjl.im.workspace.mapper.NotificationMapper;
import com.gdjl.im.workspace.service.NotificationService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class NotificationServiceImpl implements NotificationService {

    private final NotificationMapper notificationMapper;
    private final Clock clock;

    public NotificationServiceImpl(NotificationMapper notificationMapper, Clock clock) {
        this.notificationMapper = notificationMapper;
        this.clock = clock;
    }

    @Override
    @Transactional
    public void notifyUsers(Collection<Long> userIds, NotificationType type, String title, String summary,
            String targetView, Long targetId) {
        if (userIds == null || userIds.isEmpty()) {
            return;
        }
        Set<Long> recipients = new LinkedHashSet<>();
        userIds.stream().filter(Objects::nonNull).forEach(recipients::add);
        LocalDateTime now = Timestamps.now(clock);
        for (Long userId : recipients) {
            NotificationEntity notification = new NotificationEntity();
            notification.setOwnerId(userId);
            notification.setNotificationType(type);
            notification.setTitle(TextUtils.snippet(title, 180));
            notification.setSummary(TextUtils.snippet(summary, 300));
            notification.setTargetView(targetView);
            notification.setTargetId(targetId);
            notification.setCreatedAt(now);
            notificationMapper.insert(notification);
        }
    }

    @Override
    @Transactional(readOnly = true)
    public NotificationListResponse list(long userId, int limit) {
        int pageSize = Math.max(1, Math.min(limit, BusinessConstants.MAX_PAGE_SIZE));
        List<NotificationResponse> items = notificationMapper.findByOwner(userId, pageSize).stream()
                .map(this::toResponse)
                .toList();
        return new NotificationListResponse(notificationMapper.countUnread(userId), items);
    }

    @Override
    @Transactional(readOnly = true)
    public int unreadCount(long userId) {
        return notificationMapper.countUnread(userId);
    }

    @Override
    @Transactional
    public void markRead(long userId, long notificationId) {
        if (notificationMapper.markRead(notificationId, userId, Timestamps.now(clock)) == 0) {
            throw new ApiException(BusinessErrorCode.NOTIFICATION_NOT_FOUND);
        }
    }

    @Override
    @Transactional
    public void markAllRead(long userId) {
        notificationMapper.markAllRead(userId, Timestamps.now(clock));
    }

    private NotificationResponse toResponse(NotificationEntity entity) {
        return new NotificationResponse(entity.getId(), entity.getNotificationType().name(), entity.getTitle(),
                entity.getSummary(), entity.getTargetView(), entity.getTargetId(), entity.getReadAt() != null,
                Timestamps.toInstant(entity.getCreatedAt(), clock));
    }
}