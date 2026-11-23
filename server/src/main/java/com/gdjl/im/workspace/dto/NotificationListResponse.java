package com.gdjl.im.workspace.dto;

import java.util.List;

public record NotificationListResponse(int unreadCount, List<NotificationResponse> items) { }