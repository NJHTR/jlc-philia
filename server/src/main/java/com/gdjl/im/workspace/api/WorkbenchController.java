package com.gdjl.im.workspace.api;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.workspace.dto.WorkbenchResponse;
import com.gdjl.im.workspace.service.WorkbenchService;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.WORKBENCH)
public class WorkbenchController implements WorkbenchApi {

    private final WorkbenchService workbenchService;

    public WorkbenchController(WorkbenchService workbenchService) {
        this.workbenchService = workbenchService;
    }

    @Override
    @GetMapping
    public WorkbenchResponse workbench(@AuthenticationPrincipal UserEntity user) {
        return workbenchService.workbench(user.getId());
    }

    @Override
    @PostMapping("/items/{itemId}/complete")
    public ResponseEntity<Void> completeItem(@AuthenticationPrincipal UserEntity user, @PathVariable long itemId) {
        workbenchService.completeWorkItem(user.getId(), itemId);
        return ResponseEntity.noContent().build();
    }
}