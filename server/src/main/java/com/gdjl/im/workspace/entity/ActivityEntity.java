package com.gdjl.im.workspace.entity;

import java.time.LocalDateTime;

public class ActivityEntity {

    private Long id;
    private Long ownerId;
    private String activityAction;
    private String target;
    private String targetView;
    private LocalDateTime occurredAt;

    public Long getId() { return id; }
    public void setId(Long id) { this.id = id; }
    public Long getOwnerId() { return ownerId; }
    public void setOwnerId(Long ownerId) { this.ownerId = ownerId; }
    public String getActivityAction() { return activityAction; }
    public void setActivityAction(String activityAction) { this.activityAction = activityAction; }
    public String getTarget() { return target; }
    public void setTarget(String target) { this.target = target; }
    public String getTargetView() { return targetView; }
    public void setTargetView(String targetView) { this.targetView = targetView; }
    public LocalDateTime getOccurredAt() { return occurredAt; }
    public void setOccurredAt(LocalDateTime occurredAt) { this.occurredAt = occurredAt; }
}