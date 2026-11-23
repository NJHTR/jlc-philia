package com.gdjl.im.mail.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.Arrays;
import java.util.List;

import com.gdjl.im.common.constant.BusinessConstants;
import com.gdjl.im.common.dictionary.MailFolder;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.TextUtils;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.MailFolderResponse;
import com.gdjl.im.mail.dto.MailListResponse;
import com.gdjl.im.mail.dto.MailRecipientSuggestionResponse;
import com.gdjl.im.mail.dto.MailRecipientSuggestionsResponse;
import com.gdjl.im.mail.dto.MailSummaryResponse;
import com.gdjl.im.mail.mapper.MailEntryMapper;
import com.gdjl.im.mail.mapper.row.MailRecipientSuggestionRow;
import com.gdjl.im.mail.mapper.row.MailSummaryRow;
import com.gdjl.im.mail.service.MailQueryService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class MailQueryServiceImpl implements MailQueryService {

    private static final int RECIPIENT_SUGGESTION_LIMIT = 6;
    private static final int RECIPIENT_HISTORY_DAYS = 90;

    private final MailEntryMapper mailEntryMapper;
    private final Clock clock;

    public MailQueryServiceImpl(MailEntryMapper mailEntryMapper, Clock clock) {
        this.mailEntryMapper = mailEntryMapper;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public List<MailFolderResponse> folders(long userId) {
        return Arrays.stream(MailFolder.values())
                .map(folder -> new MailFolderResponse(folder.name(), folder.getLabel(), count(userId, folder),
                        folder == MailFolder.INBOX ? mailEntryMapper.countUnreadInbox(userId) : 0))
                .toList();
    }

    @Override
    @Transactional(readOnly = true)
    public MailListResponse list(long userId, String folderKey) {
        MailFolder folder = MailFolder.fromKey(folderKey);
        List<MailSummaryRow> rows = folder == MailFolder.STARRED
                ? mailEntryMapper.findStarred(userId, BusinessConstants.MAX_PAGE_SIZE)
                : mailEntryMapper.findByFolder(userId, folder, BusinessConstants.MAX_PAGE_SIZE);
        return new MailListResponse(folder.name(), folder.getLabel(), rows.stream().map(this::toSummary).toList());
    }

    @Override
    @Transactional(readOnly = true)
    public MailDetailResponse detail(long userId, long mailId) {
        MailSummaryRow row = mailEntryMapper.findDetail(mailId, userId);
        if (row == null) {
            throw new ApiException(BusinessErrorCode.MAIL_NOT_FOUND);
        }
        return new MailDetailResponse(row.getMailId(), row.getSenderName(), row.getSenderEmail(), row.getSubject(),
                row.getBody(), Timestamps.toInstant(row.getSentAt(), clock), row.getReadAt() != null,
                row.getStarredAt() != null, row.getFolder().name());
    }

    @Override
    @Transactional(readOnly = true)
    public MailRecipientSuggestionsResponse recipientSuggestions(long userId) {
        LocalDateTime now = Timestamps.now(clock);
        LocalDateTime since = now.minusDays(RECIPIENT_HISTORY_DAYS);
        List<MailRecipientSuggestionResponse> frequent = mailEntryMapper
                .findFrequentRecipients(userId, since, RECIPIENT_SUGGESTION_LIMIT).stream()
                .map(this::toRecipientSuggestion).toList();
        List<MailRecipientSuggestionResponse> recent = mailEntryMapper
                .findRecentRecipients(userId, since, RECIPIENT_SUGGESTION_LIMIT).stream()
                .map(this::toRecipientSuggestion).toList();
        return new MailRecipientSuggestionsResponse(frequent, recent);
    }

    private int count(long userId, MailFolder folder) {
        return folder == MailFolder.STARRED
                ? mailEntryMapper.countStarred(userId)
                : mailEntryMapper.countFolder(userId, folder);
    }

    private MailSummaryResponse toSummary(MailSummaryRow row) {
        return new MailSummaryResponse(row.getMailId(), row.getSenderName(), row.getSubject(),
                TextUtils.snippet(row.getPreview(), 100), Timestamps.toInstant(row.getSentAt(), clock),
                row.getReadAt() != null, row.getStarredAt() != null);
    }

    private MailRecipientSuggestionResponse toRecipientSuggestion(MailRecipientSuggestionRow row) {
        return new MailRecipientSuggestionResponse(row.getId(), row.getDisplayName(),
                TextUtils.initial(row.getDisplayName()), row.getEmail(), row.getDepartment(), row.getJobTitle(),
                row.getAvatarColor(), row.getSentCount(), Timestamps.toInstant(row.getLastSentAt(), clock));
    }
}
