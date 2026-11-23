package com.gdjl.im.mail.api;

import java.util.List;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.common.constant.ApiPaths;
import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.MailFolderResponse;
import com.gdjl.im.mail.dto.MailListResponse;
import com.gdjl.im.mail.dto.MailRecipientSuggestionsResponse;
import com.gdjl.im.mail.dto.MailMoveRequest;
import com.gdjl.im.mail.dto.ReplyMailRequest;
import com.gdjl.im.mail.dto.SendMailRequest;
import com.gdjl.im.mail.service.MailCommandService;
import com.gdjl.im.mail.service.MailQueryService;
import jakarta.validation.Valid;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.annotation.AuthenticationPrincipal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping(ApiPaths.MAIL)
public class MailController implements MailApi {

    private final MailQueryService mailQueryService;
    private final MailCommandService mailCommandService;

    public MailController(MailQueryService mailQueryService, MailCommandService mailCommandService) {
        this.mailQueryService = mailQueryService;
        this.mailCommandService = mailCommandService;
    }

    @Override
    @GetMapping("/folders")
    public List<MailFolderResponse> folders(@AuthenticationPrincipal UserEntity user) {
        return mailQueryService.folders(user.getId());
    }

    @Override
    @GetMapping("/mails")
    public MailListResponse list(@AuthenticationPrincipal UserEntity user,
            @RequestParam(defaultValue = "INBOX") String folder) {
        return mailQueryService.list(user.getId(), folder);
    }

    @Override
    @GetMapping("/mails/{mailId}")
    public MailDetailResponse detail(@AuthenticationPrincipal UserEntity user, @PathVariable long mailId) {
        return mailQueryService.detail(user.getId(), mailId);
    }

    @Override
    @GetMapping("/recipients/suggestions")
    public MailRecipientSuggestionsResponse recipientSuggestions(@AuthenticationPrincipal UserEntity user) {
        return mailQueryService.recipientSuggestions(user.getId());
    }

    @Override
    @PostMapping("/mails")
    public ResponseEntity<MailDetailResponse> send(@AuthenticationPrincipal UserEntity user,
            @Valid @RequestBody SendMailRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED).body(mailCommandService.send(user.getId(), request));
    }

    @Override
    @PostMapping("/mails/{mailId}/reply")
    public ResponseEntity<MailDetailResponse> reply(@AuthenticationPrincipal UserEntity user,
            @PathVariable long mailId, @Valid @RequestBody ReplyMailRequest request) {
        return ResponseEntity.status(HttpStatus.CREATED).body(mailCommandService.reply(user.getId(), mailId, request));
    }

    @Override
    @PostMapping("/mails/{mailId}/read")
    public ResponseEntity<Void> markRead(@AuthenticationPrincipal UserEntity user, @PathVariable long mailId) {
        mailCommandService.markRead(user.getId(), mailId);
        return ResponseEntity.noContent().build();
    }

    @Override
    @PostMapping("/mails/{mailId}/star")
    public ResponseEntity<Void> star(@AuthenticationPrincipal UserEntity user, @PathVariable long mailId,
            @RequestParam(defaultValue = "true") boolean starred) {
        mailCommandService.setStarred(user.getId(), mailId, starred);
        return ResponseEntity.noContent().build();
    }

    @Override
    @PostMapping("/mails/{mailId}/move")
    public ResponseEntity<Void> move(@AuthenticationPrincipal UserEntity user, @PathVariable long mailId,
            @Valid @RequestBody MailMoveRequest request) {
        mailCommandService.move(user.getId(), mailId, request.folder());
        return ResponseEntity.noContent().build();
    }
}
