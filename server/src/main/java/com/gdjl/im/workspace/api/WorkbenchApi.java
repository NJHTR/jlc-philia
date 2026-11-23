package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.workspace.dto.WorkbenchResponse;
import org.springframework.http.ResponseEntity;

public interface WorkbenchApi {
    WorkbenchResponse workbench(UserEntity user);
    ResponseEntity<Void> completeItem(UserEntity user, long itemId);
}