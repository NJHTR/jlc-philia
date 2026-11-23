package com.gdjl.im.auth.mapper;

import java.time.LocalDateTime;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.auth.entity.EmailVerificationEntity;

@Mapper
public interface EmailVerificationMapper {
    EmailVerificationEntity findByEmailForUpdate(@Param("email") String email);
    EmailVerificationEntity findByVerifiedTokenForUpdate(@Param("tokenHash") String tokenHash);
    int insertIfAbsent(@Param("email") String email, @Param("now") LocalDateTime now);
    int upsertCode(@Param("email") String email, @Param("codeHash") String codeHash,
            @Param("expiresAt") LocalDateTime expiresAt, @Param("resendAt") LocalDateTime resendAt,
            @Param("now") LocalDateTime now);
    int incrementFailedAttempts(@Param("email") String email, @Param("maxAttempts") int maxAttempts);
    int setVerifiedToken(@Param("email") String email, @Param("tokenHash") String tokenHash,
            @Param("expiresAt") LocalDateTime expiresAt, @Param("now") LocalDateTime now);
    int consumeVerifiedToken(@Param("tokenHash") String tokenHash, @Param("now") LocalDateTime now);
    int deleteByEmail(@Param("email") String email);
    int increaseIpRequestCount(@Param("ipHash") String ipHash, @Param("windowStartedAt") LocalDateTime windowStartedAt,
            @Param("now") LocalDateTime now);
    int getIpRequestCount(@Param("ipHash") String ipHash);
}
