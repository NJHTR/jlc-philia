package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.AnnouncementEntity;

@Mapper
public interface AnnouncementMapper {
    List<AnnouncementEntity> findLatest(@Param("limit") int limit);
}