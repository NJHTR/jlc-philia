package com.gdjl.im.workspace.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.common.dictionary.ModuleKey;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.workspace.dto.ModuleDetailResponse;
import com.gdjl.im.workspace.dto.ModuleItemResponse;
import com.gdjl.im.workspace.dto.ModuleResponse;
import com.gdjl.im.workspace.dto.ModuleStatResponse;
import com.gdjl.im.workspace.entity.ModuleEntity;
import com.gdjl.im.workspace.entity.ModuleItemEntity;
import com.gdjl.im.workspace.entity.ProjectEntity;
import com.gdjl.im.workspace.entity.WorkItemEntity;
import com.gdjl.im.workspace.mapper.ModuleItemMapper;
import com.gdjl.im.workspace.mapper.ModuleMapper;
import com.gdjl.im.workspace.mapper.ProjectMapper;
import com.gdjl.im.workspace.mapper.WorkItemMapper;
import com.gdjl.im.workspace.service.ModuleService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class ModuleServiceImpl implements ModuleService {

    private static final DateTimeFormatter TIME_FORMAT = DateTimeFormatter.ofPattern("MM-dd HH:mm");

    private final ModuleMapper moduleMapper;
    private final ModuleItemMapper moduleItemMapper;
    private final ProjectMapper projectMapper;
    private final WorkItemMapper workItemMapper;
    private final UserMapper userMapper;
    private final Clock clock;

    public ModuleServiceImpl(ModuleMapper moduleMapper, ModuleItemMapper moduleItemMapper, ProjectMapper projectMapper,
            WorkItemMapper workItemMapper, UserMapper userMapper, Clock clock) {
        this.moduleMapper = moduleMapper;
        this.moduleItemMapper = moduleItemMapper;
        this.projectMapper = projectMapper;
        this.workItemMapper = workItemMapper;
        this.userMapper = userMapper;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public List<ModuleResponse> enabledModules() {
        return moduleMapper.findEnabled().stream().map(this::toModule).toList();
    }

    @Override
    @Transactional(readOnly = true)
    public ModuleDetailResponse detail(long userId, String moduleKey) {
        ModuleEntity module = moduleMapper.findByKey(moduleKey);
        if (module == null) {
            throw new ApiException(BusinessErrorCode.MODULE_NOT_FOUND);
        }
        ModuleKey key = ModuleKey.fromKey(moduleKey);
        List<ModuleStatResponse> stats = new ArrayList<>();
        List<ModuleItemResponse> items;
        switch (key) {
            case APPROVAL -> {
                stats.add(new ModuleStatResponse("待处理", String.valueOf(workItemMapper.countOpenByOwnerAndModule(userId, moduleKey))));
                stats.add(new ModuleStatResponse("已完成", String.valueOf(workItemMapper.countDoneByOwnerAndModule(userId, moduleKey))));
                items = workItemMapper.findOpenByOwnerAndModule(userId, moduleKey, 30).stream().map(this::fromWorkItem).toList();
            }
            case ANALYTICS -> {
                var progress = projectMapper.statistics();
                stats.add(new ModuleStatResponse("在建项目", String.valueOf(progress.getProjectCount())));
                stats.add(new ModuleStatResponse("平均进度", progress.getAverageProgress() + "%"));
                items = projectMapper.findAll().stream().map(this::fromProject).toList();
            }
            case DIRECTORY -> {
                stats.add(new ModuleStatResponse("团队成员", String.valueOf(userMapper.countActive())));
                stats.add(new ModuleStatResponse("部门数", String.valueOf(userMapper.countDepartments())));
                items = userMapper.listActive(100).stream().map(this::fromUser).toList();
            }
            case APPS -> {
                List<ModuleEntity> modules = moduleMapper.findEnabled();
                stats.add(new ModuleStatResponse("已启用", String.valueOf(modules.size())));
                stats.add(new ModuleStatResponse("公开入口", String.valueOf(modules.stream().filter(ModuleEntity::getPublicPreview).count())));
                items = modules.stream().map(this::fromModule).toList();
            }
            default -> {
                List<ModuleItemEntity> rows = moduleItemMapper.findByModuleKey(moduleKey);
                stats.add(new ModuleStatResponse("条目总数", String.valueOf(rows.size())));
                stats.add(new ModuleStatResponse("最近更新", rows.isEmpty() ? "暂无"
                        : TIME_FORMAT.format(rows.get(0).getUpdatedAt())));
                items = rows.stream().map(this::fromModuleItem).toList();
            }
        }
        return new ModuleDetailResponse(key.key(), module.getTitle(), module.getDescription(), stats, items);
    }

    private ModuleResponse toModule(ModuleEntity module) {
        return new ModuleResponse(module.getModuleKey(), module.getTitle(), module.getDescription(), module.getIconPath());
    }

    private ModuleItemResponse fromModuleItem(ModuleItemEntity item) {
        return new ModuleItemResponse(item.getId(), item.getTitle(), item.getSubtitle(), item.getItemStatus(),
                item.getMetaLabel(), item.getMetaValue(), item.getLinkView(), item.getId(),
                Timestamps.toInstant(item.getUpdatedAt(), clock));
    }

    private ModuleItemResponse fromWorkItem(WorkItemEntity item) {
        LocalDateTime dueAt = item.getDueAt();
        return new ModuleItemResponse(item.getId(), item.getTitle(), item.getDetail(), item.getItemStatus().name(),
                "截止", dueAt == null ? "未设置" : TIME_FORMAT.format(dueAt), item.getModuleKey(), item.getId(),
                Timestamps.toInstant(item.getUpdatedAt(), clock));
    }

    private ModuleItemResponse fromProject(ProjectEntity project) {
        return new ModuleItemResponse(project.getId(), project.getName(), project.getCategory() + " · " + project.getLocation(),
                project.getProgress() + "%", "当前阶段", project.getProjectStatus(), "analytics", project.getId(),
                Timestamps.toInstant(project.getUpdatedAt(), clock));
    }

    private ModuleItemResponse fromUser(UserEntity user) {
        String subtitle = join(user.getDepartment(), user.getJobTitle());
        return new ModuleItemResponse(user.getId(), user.getDisplayName(), subtitle,
                user.getRole().name(), "邮箱", user.getEmail(), "directory", user.getId(), null);
    }

    private ModuleItemResponse fromModule(ModuleEntity module) {
        return new ModuleItemResponse(module.getId(), module.getTitle(), module.getDescription(), "已启用",
                "入口", module.getModuleKey(), module.getModuleKey(), module.getId(), null);
    }

    private String join(String first, String second) {
        if (first == null || first.isBlank()) return second == null ? "" : second;
        if (second == null || second.isBlank()) return first;
        return first + " · " + second;
    }
}