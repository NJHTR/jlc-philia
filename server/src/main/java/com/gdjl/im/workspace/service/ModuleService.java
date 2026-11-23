package com.gdjl.im.workspace.service;

import java.util.List;

import com.gdjl.im.workspace.dto.ModuleDetailResponse;
import com.gdjl.im.workspace.dto.ModuleResponse;

public interface ModuleService {
    List<ModuleResponse> enabledModules();
    ModuleDetailResponse detail(long userId, String moduleKey);
}