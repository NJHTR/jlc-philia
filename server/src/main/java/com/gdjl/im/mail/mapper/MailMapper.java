package com.gdjl.im.mail.mapper;

import org.apache.ibatis.annotations.Mapper;

import com.gdjl.im.mail.entity.MailEntity;

@Mapper
public interface MailMapper {
    int insert(MailEntity mail);
}