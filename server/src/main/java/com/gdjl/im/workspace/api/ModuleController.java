package com.gdjl.im.workspace.api;

import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.workspace.dto.ModuleDetailResponse;
import com.gdjl.im.workspace.dto.ModuleResponse;
import com.gdjl.im.workspace.service.ModuleService;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.MODULES)
public class ModuleController implements ModuleApi {

    private final ModuleService moduleService;

    public ModuleController(ModuleService moduleService) {
        this.moduleService = moduleService;
    }

    @Override
    @GetMapping
    public List<ModuleResponse> modules() {
        return moduleService.enabledModules();
    }

    @Override
    @GetMapping("/{moduleKey}")
    public ModuleDetailResponse detail(@AuthenticationPrincipal UserEntity user, @PathVariable String moduleKey) {
        return moduleService.detail(user.getId(), moduleKey);
    }
}