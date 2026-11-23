package com.gdjl.im.workspace.dto;

import java.util.List;

public record PublicWorkbenchResponse(String organization, String message, List<ModuleResponse> modules) { }