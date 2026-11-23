package com.gdjl.im.workspace.entity;

import java.time.LocalDateTime;

public class ModuleItemEntity {

    private Long id;
    private String moduleKey;
    private String title;
    private String subtitle;
    private String itemStatus;
    private String metaLabel;
    private String metaValue;
    private String linkView;
    private Integer sortOrder;
    private LocalDateTime updatedAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public String getModuleKey() { return moduleKey; }
    public void setModuleKey(String moduleKey) { this.moduleKey = moduleKey; }
    public String getTitle() { return title; }
    public void setTitle(String title) { this.title = title; }
    public String getSubtitle() { return subtitle; }
    public void setSubtitle(String subtitle) { this.subtitle = subtitle; }
    public String getItemStatus() { return itemStatus; }
    public void setItemStatus(String itemStatus) { this.itemStatus = itemStatus; }
    public String getMetaLabel() { return metaLabel; }
    public void setMetaLabel(String metaLabel) { this.metaLabel = metaLabel; }
    public String getMetaValue() { return metaValue; }
    public void setMetaValue(String metaValue) { this.metaValue = metaValue; }
    public String getLinkView() { return linkView; }
    public void setLinkView(String linkView) { this.linkView = linkView; }
    public Integer getSortOrder() { return sortOrder; }
    public void setSortOrder(Integer sortOrder) { this.sortOrder = sortOrder; }
    public LocalDateTime getUpdatedAt() { return updatedAt; }
    public void setUpdatedAt(LocalDateTime updatedAt) { this.updatedAt = updatedAt; }
}