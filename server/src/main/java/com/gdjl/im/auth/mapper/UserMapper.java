package com.gdjl.im.auth.mapper;

import java.util.Collection;
import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.chat.mapper.row.ContactRow;

@Mapper
public interface UserMapper {
    UserEntity findByEmail(@Param("email") String email);
    UserEntity findActiveById(@Param("id") long id);
    List<UserEntity> findActiveByIds(@Param("ids") Collection<Long> ids);
    List<ContactRow> findContacts(@Param("excludeUserId") long excludeUserId, @Param("limit") int limit);
    List<UserEntity> listActive(@Param("limit") int limit);
    List<UserEntity> search(@Param("query") String query, @Param("limit") int limit);
    int countActive();
    int countDepartments();
    int insert(UserEntity user);
}