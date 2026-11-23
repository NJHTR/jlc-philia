package com.gdjl.im.workspace.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.workspace.entity.ProjectEntity;
import com.gdjl.im.workspace.mapper.row.ProjectProgressRow;

@Mapper
public interface ProjectMapper {
    List<ProjectEntity> findAll();
    List<ProjectEntity> findForUser(@Param("userId") long userId);
    ProjectProgressRow statistics();
    List<ProjectEntity> search(@Param("query") String query, @Param("limit") int limit);
}