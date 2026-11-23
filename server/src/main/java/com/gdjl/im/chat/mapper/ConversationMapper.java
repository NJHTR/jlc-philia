package com.gdjl.im.chat.mapper;

import java.time.LocalDateTime;
import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.chat.entity.ConversationEntity;
import com.gdjl.im.chat.entity.ConversationMemberEntity;
import com.gdjl.im.chat.mapper.row.ConversationMemberRow;
import com.gdjl.im.chat.mapper.row.ConversationSearchRow;
import com.gdjl.im.chat.mapper.row.ConversationSummaryRow;

@Mapper
public interface ConversationMapper {
    List<ConversationSummaryRow> findForUser(@Param("userId") long userId);
    ConversationEntity findById(@Param("id") long id);
    ConversationEntity findDirectBetween(@Param("userId") long userId, @Param("otherUserId") long otherUserId);
    List<ConversationMemberRow> findMembers(@Param("conversationId") long conversationId);
    List<Long> findMemberIds(@Param("conversationId") long conversationId);
    int countMembership(@Param("conversationId") long conversationId, @Param("userId") long userId);
    int insert(ConversationEntity conversation);
    int insertMember(ConversationMemberEntity member);
    int touch(@Param("id") long id, @Param("updatedAt") LocalDateTime updatedAt);
    int updateLastRead(@Param("conversationId") long conversationId, @Param("userId") long userId,
            @Param("messageId") long messageId);
    List<ConversationSearchRow> searchForUser(@Param("userId") long userId, @Param("query") String query,
            @Param("limit") int limit);
    int countUnreadForUser(@Param("userId") long userId);
}