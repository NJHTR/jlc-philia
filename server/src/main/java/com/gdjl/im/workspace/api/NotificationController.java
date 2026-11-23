package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.workspace.dto.NotificationListResponse;
import com.gdjl.im.workspace.dto.UnreadCountResponse;
import com.gdjl.im.workspace.service.NotificationService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.NOTIFICATIONS)
public class NotificationController implements NotificationApi {

    private final NotificationService notificationService;

    public NotificationController(NotificationService notificationService) {
        this.notificationService = notificationService;
    }

    @Override
    @GetMapping
    public NotificationListResponse list(@AuthenticationPrincipal UserEntity user,
            @RequestParam(defaultValue = "20") int limit) {
        return notificationService.list(user.getId(), limit);
    }

    @Override
    @GetMapping("/unread-count")
    public UnreadCountResponse unreadCount(@AuthenticationPrincipal UserEntity user) {
        return new UnreadCountResponse(notificationService.unreadCount(user.getId()));
    }

    @Override
    @PostMapping("/{notificationId}/read")
    public ResponseEntity<Void> markRead(@AuthenticationPrincipal UserEntity user, @PathVariable long notificationId) {
        notificationService.markRead(user.getId(), notificationId);
        return ResponseEntity.noContent().build();
    }

    @Override
    @PostMapping("/read-all")
    public ResponseEntity<Void> markAllRead(@AuthenticationPrincipal UserEntity user) {
        notificationService.markAllRead(user.getId());
        return ResponseEntity.noContent().build();
    }
}