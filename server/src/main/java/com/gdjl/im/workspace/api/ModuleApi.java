package com.gdjl.im.workspace.api;

import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.workspace.dto.ModuleDetailResponse;
import com.gdjl.im.workspace.dto.ModuleResponse;

public interface ModuleApi {
    List<ModuleResponse> modules();
    ModuleDetailResponse detail(UserEntity user, String moduleKey);
}