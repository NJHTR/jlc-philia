package com.gdjl.im.workspace.mapper;

import java.time.LocalDateTime;
import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.NotificationEntity;

@Mapper
public interface NotificationMapper {
    int insert(NotificationEntity notification);
    List<NotificationEntity> findByOwner(@Param("ownerId") long ownerId, @Param("limit") int limit);
    int countUnread(@Param("ownerId") long ownerId);
    int markRead(@Param("id") long id, @Param("ownerId") long ownerId, @Param("now") LocalDateTime now);
    int markAllRead(@Param("ownerId") long ownerId, @Param("now") LocalDateTime now);
}