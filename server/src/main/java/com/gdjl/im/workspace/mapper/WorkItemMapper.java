package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.WorkItemEntity;

@Mapper
public interface WorkItemMapper {
    List<WorkItemEntity> findOpenByOwner(@Param("ownerId") long ownerId, @Param("limit") int limit);
    List<WorkItemEntity> findByOwner(@Param("ownerId") long ownerId, @Param("limit") int limit);
    List<WorkItemEntity> findOpenByOwnerAndModule(@Param("ownerId") long ownerId,
            @Param("moduleKey") String moduleKey, @Param("limit") int limit);
    int countOpenByOwner(@Param("ownerId") long ownerId);
    int countDoneByOwner(@Param("ownerId") long ownerId);
    int countOpenByOwnerAndModule(@Param("ownerId") long ownerId, @Param("moduleKey") String moduleKey);
    int countDoneByOwnerAndModule(@Param("ownerId") long ownerId, @Param("moduleKey") String moduleKey);
    int complete(@Param("id") long id, @Param("ownerId") long ownerId, @Param("now") java.time.LocalDateTime now);
}