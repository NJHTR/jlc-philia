package com.gdjl.im.chat.dto;

import java.util.List;

import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.Size;

public record CreateConversationRequest(
        @NotEmpty @Size(max = 50) List<Long> memberIds,
        @Size(max = 100) String name) { }