package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.ModuleEntity;

@Mapper
public interface ModuleMapper {
    List<ModuleEntity> findEnabled();
    List<ModuleEntity> findPublicPreview();
    ModuleEntity findByKey(@Param("moduleKey") String moduleKey);
    List<ModuleEntity> findByKeys(@Param("moduleKeys") List<String> moduleKeys);
}