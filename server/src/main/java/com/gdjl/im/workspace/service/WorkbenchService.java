package com.gdjl.im.workspace.service;

import com.gdjl.im.workspace.dto.PublicWorkbenchResponse;
import com.gdjl.im.workspace.dto.WorkbenchResponse;

public interface WorkbenchService {
    PublicWorkbenchResponse publicWorkbench();
    WorkbenchResponse workbench(long userId);
    void completeWorkItem(long userId, long itemId);
}