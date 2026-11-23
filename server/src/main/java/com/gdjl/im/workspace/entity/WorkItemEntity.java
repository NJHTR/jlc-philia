package com.gdjl.im.workspace.entity;

import java.time.LocalDateTime;

import com.gdjl.im.common.dictionary.WorkItemStatus;
import com.gdjl.im.common.dictionary.WorkItemType;

public class WorkItemEntity {

    private Long id;
    private Long ownerId;
    private WorkItemType itemType;
    private String title;
    private String detail;
    private WorkItemStatus itemStatus;
    private LocalDateTime dueAt;
    private String moduleKey;
    private LocalDateTime createdAt;
    private LocalDateTime updatedAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public Long getOwnerId() { return ownerId; }
    public void setOwnerId(Long ownerId) { this.ownerId = ownerId; }
    public WorkItemType getItemType() { return itemType; }
    public void setItemType(WorkItemType itemType) { this.itemType = itemType; }
    public String getTitle() { return title; }
    public void setTitle(String title) { this.title = title; }
    public String getDetail() { return detail; }
    public void setDetail(String detail) { this.detail = detail; }
    public WorkItemStatus getItemStatus() { return itemStatus; }
    public void setItemStatus(WorkItemStatus itemStatus) { this.itemStatus = itemStatus; }
    public LocalDateTime getDueAt() { return dueAt; }
    public void setDueAt(LocalDateTime dueAt) { this.dueAt = dueAt; }
    public String getModuleKey() { return moduleKey; }
    public void setModuleKey(String moduleKey) { this.moduleKey = moduleKey; }
    public LocalDateTime getCreatedAt() { return createdAt; }
    public void setCreatedAt(LocalDateTime createdAt) { this.createdAt = createdAt; }
    public LocalDateTime getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(LocalDateTime updatedAt) { this.updatedAt = updatedAt; }
}