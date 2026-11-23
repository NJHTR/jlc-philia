package com.gdjl.im.mail.mapper;

import java.time.LocalDateTime;
import java.util.List;

import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;

import com.gdjl.im.common.dictionary.MailFolder;
import com.gdjl.im.mail.entity.MailEntryEntity;
import com.gdjl.im.mail.mapper.row.MailSearchRow;
import com.gdjl.im.mail.mapper.row.MailRecipientSuggestionRow;
import com.gdjl.im.mail.mapper.row.MailSummaryRow;

@Mapper
public interface MailEntryMapper {
    int insert(MailEntryEntity entry);
    MailEntryEntity findOwned(@Param("mailId") long mailId, @Param("ownerId") long ownerId);
    MailSummaryRow findDetail(@Param("mailId") long mailId, @Param("ownerId") long ownerId);
    List<MailSummaryRow> findByFolder(@Param("ownerId") long ownerId, @Param("folder") MailFolder folder,
            @Param("limit") int limit);
    List<MailSummaryRow> findStarred(@Param("ownerId") long ownerId, @Param("limit") int limit);
    List<MailRecipientSuggestionRow> findFrequentRecipients(@Param("ownerId") long ownerId,
            @Param("since") LocalDateTime since, @Param("limit") int limit);
    List<MailRecipientSuggestionRow> findRecentRecipients(@Param("ownerId") long ownerId,
            @Param("since") LocalDateTime since, @Param("limit") int limit);
    int countFolder(@Param("ownerId") long ownerId, @Param("folder") MailFolder folder);
    int countStarred(@Param("ownerId") long ownerId);
    int countUnreadInbox(@Param("ownerId") long ownerId);
    int markRead(@Param("mailId") long mailId, @Param("ownerId") long ownerId, @Param("now") LocalDateTime now);
    int setStarred(@Param("mailId") long mailId, @Param("ownerId") long ownerId,
            @Param("starredAt") LocalDateTime starredAt, @Param("now") LocalDateTime now);
    int move(@Param("mailId") long mailId, @Param("ownerId") long ownerId, @Param("folder") MailFolder folder,
            @Param("now") LocalDateTime now);
    List<MailSearchRow> search(@Param("ownerId") long ownerId, @Param("query") String query, @Param("limit") int limit);
}
