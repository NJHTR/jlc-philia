package com.gdjl.im.workspace.service.impl;

import java.time.Clock;
import java.time.LocalTime;
import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.chat.mapper.ConversationMapper;
import com.gdjl.im.common.constant.BusinessConstants;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.AuthErrorCode;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.mail.mapper.MailEntryMapper;
import com.gdjl.im.workspace.dto.ActivityResponse;
import com.gdjl.im.workspace.dto.AnnouncementResponse;
import com.gdjl.im.workspace.dto.ModuleResponse;
import com.gdjl.im.workspace.dto.ProjectResponse;
import com.gdjl.im.workspace.dto.PublicWorkbenchResponse;
import com.gdjl.im.workspace.dto.UnreadSummaryResponse;
import com.gdjl.im.workspace.dto.UserProfileResponse;
import com.gdjl.im.workspace.dto.WorkItemResponse;
import com.gdjl.im.workspace.dto.WorkItemSummaryResponse;
import com.gdjl.im.workspace.dto.WorkbenchResponse;
import com.gdjl.im.workspace.entity.ModuleEntity;
import com.gdjl.im.workspace.mapper.ActivityMapper;
import com.gdjl.im.workspace.mapper.AnnouncementMapper;
import com.gdjl.im.workspace.mapper.ModuleMapper;
import com.gdjl.im.workspace.mapper.ProjectMapper;
import com.gdjl.im.workspace.mapper.WorkItemMapper;
import com.gdjl.im.workspace.service.NotificationService;
import com.gdjl.im.workspace.service.WorkbenchService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class WorkbenchServiceImpl implements WorkbenchService {

    private final UserMapper userMapper;
    private final ModuleMapper moduleMapper;
    private final ProjectMapper projectMapper;
    private final WorkItemMapper workItemMapper;
    private final AnnouncementMapper announcementMapper;
    private final ActivityMapper activityMapper;
    private final ConversationMapper conversationMapper;
    private final MailEntryMapper mailEntryMapper;
    private final NotificationService notificationService;
    private final Clock clock;

    public WorkbenchServiceImpl(UserMapper userMapper, ModuleMapper moduleMapper, ProjectMapper projectMapper,
            WorkItemMapper workItemMapper, AnnouncementMapper announcementMapper, ActivityMapper activityMapper,
            ConversationMapper conversationMapper, MailEntryMapper mailEntryMapper,
            NotificationService notificationService, Clock clock) {
        this.userMapper = userMapper;
        this.moduleMapper = moduleMapper;
        this.projectMapper = projectMapper;
        this.workItemMapper = workItemMapper;
        this.announcementMapper = announcementMapper;
        this.activityMapper = activityMapper;
        this.conversationMapper = conversationMapper;
        this.mailEntryMapper = mailEntryMapper;
        this.notificationService = notificationService;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public PublicWorkbenchResponse publicWorkbench() {
        return new PublicWorkbenchResponse("广东建设工程监理有限公司", "登录后可查看团队实时数据",
                moduleMapper.findPublicPreview().stream().map(this::toModule).toList());
    }

    @Override
    @Transactional(readOnly = true)
    public WorkbenchResponse workbench(long userId) {
        UserEntity user = userMapper.findActiveById(userId);
        if (user == null) {
            throw new ApiException(AuthErrorCode.ACCOUNT_DISABLED);
        }
        List<WorkItemResponse> openItems = workItemMapper.findOpenByOwner(userId, 5).stream()
                .map(item -> new WorkItemResponse(item.getId(), item.getItemType().name(), item.getTitle(),
                        item.getDetail(), item.getItemStatus().name(),
                        Timestamps.toInstant(item.getDueAt(), clock), item.getModuleKey(),
                        Timestamps.toInstant(item.getUpdatedAt(), clock)))
                .toList();
        WorkItemSummaryResponse workItems = new WorkItemSummaryResponse(
                workItemMapper.countOpenByOwner(userId), workItemMapper.countDoneByOwner(userId), openItems);
        List<ProjectResponse> projects = projectMapper.findForUser(userId).stream()
                .map(project -> new ProjectResponse(project.getId(), project.getName(), project.getCategory(),
                        project.getLocation(), project.getProjectStatus(), project.getProgress(), project.getImageUrl(),
                        project.getImageAlt(), Timestamps.toInstant(project.getUpdatedAt(), clock)))
                .toList();
        List<AnnouncementResponse> announcements = announcementMapper.findLatest(3).stream()
                .map(item -> new AnnouncementResponse(item.getId(), item.getTitle(), item.getBody(),
                        Timestamps.toInstant(item.getPublishedAt(), clock)))
                .toList();
        List<ActivityResponse> recent = activityMapper.findRecent(userId, 5).stream()
                .map(item -> new ActivityResponse(item.getId(), item.getActivityAction(), item.getTarget(),
                        item.getTargetView(), Timestamps.toInstant(item.getOccurredAt(), clock)))
                .toList();
        UnreadSummaryResponse unread = new UnreadSummaryResponse(conversationMapper.countUnreadForUser(userId),
                mailEntryMapper.countUnreadInbox(userId), notificationService.unreadCount(userId));
        return new WorkbenchResponse(profile(user), greeting(), moduleMapper.findEnabled().stream()
                .map(this::toModule).toList(), projects, announcements, workItems, recent, unread);
    }

    @Override
    @Transactional
    public void completeWorkItem(long userId, long itemId) {
        if (workItemMapper.complete(itemId, userId, Timestamps.now(clock)) == 0) {
            throw new ApiException(BusinessErrorCode.WORK_ITEM_NOT_FOUND);
        }
    }

    private ModuleResponse toModule(ModuleEntity module) {
        return new ModuleResponse(module.getModuleKey(), module.getTitle(), module.getDescription(),
                module.getIconPath());
    }

    private UserProfileResponse profile(UserEntity user) {
        return new UserProfileResponse(user.getId(), user.getDisplayName(), user.getEmail(), user.getDepartment(),
                user.getJobTitle(), user.getAvatarColor(), user.getRole().name());
    }

    private String greeting() {
        int hour = LocalTime.ofInstant(clock.instant(), clock.getZone()).getHour();
        if (hour < 6) return "夜深了";
        if (hour < 12) return "早上好";
        if (hour < 18) return "下午好";
        return "晚上好";
    }
}