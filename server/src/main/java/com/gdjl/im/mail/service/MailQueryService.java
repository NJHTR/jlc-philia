package com.gdjl.im.mail.service;

import java.util.List;

import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.MailFolderResponse;
import com.gdjl.im.mail.dto.MailListResponse;
import com.gdjl.im.mail.dto.MailRecipientSuggestionsResponse;

public interface MailQueryService {
    List<MailFolderResponse> folders(long userId);
    MailListResponse list(long userId, String folder);
    MailDetailResponse detail(long userId, long mailId);
    MailRecipientSuggestionsResponse recipientSuggestions(long userId);
}
