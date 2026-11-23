package com.gdjl.im.chat.mapper;

import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.chat.entity.MessageEntity;
import com.gdjl.im.chat.mapper.row.MessageRow;
import com.gdjl.im.chat.mapper.row.MessageSearchRow;

@Mapper
public interface MessageMapper {
    List<MessageRow> findRecent(@Param("conversationId") long conversationId, @Param("limit") int limit);
    Long findMaxId(@Param("conversationId") long conversationId);
    int insert(MessageEntity message);
    List<MessageSearchRow> searchForUser(@Param("userId") long userId, @Param("query") String query,
            @Param("limit") int limit);
}