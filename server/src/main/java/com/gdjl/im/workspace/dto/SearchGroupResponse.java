package com.gdjl.im.workspace.dto;

import java.util.List;

public record SearchGroupResponse(String kind, String label, List<SearchItemResponse> items) { }