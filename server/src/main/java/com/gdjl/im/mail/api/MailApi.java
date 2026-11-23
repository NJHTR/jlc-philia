package com.gdjl.im.mail.api;

import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.MailFolderResponse;
import com.gdjl.im.mail.dto.MailListResponse;
import com.gdjl.im.mail.dto.MailRecipientSuggestionsResponse;
import com.gdjl.im.mail.dto.MailMoveRequest;
import com.gdjl.im.mail.dto.ReplyMailRequest;
import com.gdjl.im.mail.dto.SendMailRequest;
import jakarta.validation.Valid;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.RequestBody;

public interface MailApi {
    List<MailFolderResponse> folders(UserEntity user);
    MailListResponse list(UserEntity user, String folder);
    MailDetailResponse detail(UserEntity user, long mailId);
    MailRecipientSuggestionsResponse recipientSuggestions(UserEntity user);
    ResponseEntity<MailDetailResponse> send(UserEntity user, @Valid @RequestBody SendMailRequest request);
    ResponseEntity<MailDetailResponse> reply(UserEntity user, long mailId,
            @Valid @RequestBody ReplyMailRequest request);
    ResponseEntity<Void> markRead(UserEntity user, long mailId);
    ResponseEntity<Void> star(UserEntity user, long mailId, boolean starred);
    ResponseEntity<Void> move(UserEntity user, long mailId, @Valid @RequestBody MailMoveRequest request);
}
