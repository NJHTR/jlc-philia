package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.ActivityEntity;

@Mapper
public interface ActivityMapper {
    List<ActivityEntity> findRecent(@Param("ownerId") long ownerId, @Param("limit") int limit);
}