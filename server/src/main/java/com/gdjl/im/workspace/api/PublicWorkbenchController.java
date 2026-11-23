package com.gdjl.im.workspace.api;

import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.workspace.dto.PublicWorkbenchResponse;
import com.gdjl.im.workspace.service.WorkbenchService;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.PUBLIC)
public class PublicWorkbenchController implements PublicWorkbenchApi {

    private final WorkbenchService workbenchService;

    public PublicWorkbenchController(WorkbenchService workbenchService) {
        this.workbenchService = workbenchService;
    }

    @Override
    @GetMapping("/workbench")
    public PublicWorkbenchResponse workbench() {
        return workbenchService.publicWorkbench();
    }
}