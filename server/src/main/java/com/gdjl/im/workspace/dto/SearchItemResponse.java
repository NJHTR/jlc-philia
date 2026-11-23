package com.gdjl.im.workspace.dto;

public record SearchItemResponse(
        String kind, long id, String title, String subtitle, String view, Long targetId) { }