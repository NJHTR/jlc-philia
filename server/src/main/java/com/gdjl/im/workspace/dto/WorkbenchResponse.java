package com.gdjl.im.workspace.dto;

import java.util.List;

public record WorkbenchResponse(
        UserProfileResponse user, String greeting, List<ModuleResponse> modules,
        List<ProjectResponse> projects, List<AnnouncementResponse> announcements,
        WorkItemSummaryResponse workItems, List<ActivityResponse> recent,
        UnreadSummaryResponse unread) { }