package com.gdjl.im.workspace.entity;

public class ModuleEntity {

    private Long id;
    private String moduleKey;
    private String title;
    private String description;
    private String iconPath;
    private Integer sortOrder;
    private Boolean enabled;
    private Boolean publicPreview;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public String getModuleKey() { return moduleKey; }
    public void setModuleKey(String moduleKey) { this.moduleKey = moduleKey; }
    public String getTitle() { return title; }
    public void setTitle(String title) { this.title = title; }
    public String getDescription() { return description; }
    public void setDescription(String description) { this.description = description; }
    public String getIconPath() { return iconPath; }
    public void setIconPath(String iconPath) { this.iconPath = iconPath; }
    public Integer getSortOrder() { return sortOrder; }
    public void setSortOrder(Integer sortOrder) { this.sortOrder = sortOrder; }
    public Boolean getEnabled() { return enabled; }
    public void setEnabled(Boolean enabled) { this.enabled = enabled; }
    public Boolean getPublicPreview() { return publicPreview; }
    public void setPublicPreview(Boolean publicPreview) { this.publicPreview = publicPreview; }
}