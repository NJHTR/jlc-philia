package com.gdjl.im.auth.mapper;

import java.time.LocalDateTime;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.entity.UserSessionEntity;

@Mapper
public interface UserSessionMapper {
    int insert(UserSessionEntity session);
    UserEntity findActiveUserByTokenHash(@Param("tokenHash") String tokenHash, @Param("now") LocalDateTime now);
    int revoke(@Param("tokenHash") String tokenHash, @Param("now") LocalDateTime now);
}
