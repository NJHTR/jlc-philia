package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.ModuleItemEntity;

@Mapper
public interface ModuleItemMapper {
    List<ModuleItemEntity> findByModuleKey(@Param("moduleKey") String moduleKey);
    List<ModuleItemEntity> search(@Param("query") String query, @Param("limit") int limit);
}