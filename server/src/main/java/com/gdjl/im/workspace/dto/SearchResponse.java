package com.gdjl.im.workspace.dto;

import java.util.List;

public record SearchResponse(String query, int total, List<SearchGroupResponse> groups) { }