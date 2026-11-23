package com.gdjl.im.mail.service.impl;

import java.time.Clock;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Objects;

import com.gdjl.im.auth.entity.UserEntity;
import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.common.dictionary.MailFolder;
import com.gdjl.im.common.dictionary.NotificationType;
import com.gdjl.im.common.exception.ApiException;
import com.gdjl.im.common.exception.BusinessErrorCode;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.ReplyMailRequest;
import com.gdjl.im.mail.dto.SendMailRequest;
import com.gdjl.im.mail.entity.MailEntity;
import com.gdjl.im.mail.entity.MailEntryEntity;
import com.gdjl.im.mail.mapper.MailEntryMapper;
import com.gdjl.im.mail.mapper.MailMapper;
import com.gdjl.im.mail.mapper.row.MailSummaryRow;
import com.gdjl.im.mail.service.MailCommandService;
import com.gdjl.im.workspace.service.NotificationService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class MailCommandServiceImpl implements MailCommandService {

    private final MailMapper mailMapper;
    private final MailEntryMapper mailEntryMapper;
    private final UserMapper userMapper;
    private final NotificationService notificationService;
    private final Clock clock;

    public MailCommandServiceImpl(MailMapper mailMapper, MailEntryMapper mailEntryMapper, UserMapper userMapper,
            NotificationService notificationService, Clock clock) {
        this.mailMapper = mailMapper;
        this.mailEntryMapper = mailEntryMapper;
        this.userMapper = userMapper;
        this.notificationService = notificationService;
        this.clock = clock;
    }

    @Override
    @Transactional
    public MailDetailResponse send(long userId, SendMailRequest request) {
        List<Long> recipientIds = request.recipientIds().stream().filter(Objects::nonNull)
                .filter(id -> id != userId).distinct().toList();
        if (recipientIds.isEmpty()) {
            throw new ApiException(BusinessErrorCode.INVALID_MAIL);
        }
        if (userMapper.findActiveByIds(recipientIds).size() != recipientIds.size()) {
            throw new ApiException(BusinessErrorCode.CONTACT_NOT_FOUND);
        }
        String subject = request.subject().trim();
        String body = request.body().trim();
        if (subject.isEmpty() || body.isEmpty()) {
            throw new ApiException(BusinessErrorCode.INVALID_MAIL);
        }

        LocalDateTime now = Timestamps.now(clock);
        MailEntity mail = new MailEntity();
        mail.setSenderId(userId);
        mail.setSubject(subject);
        mail.setBody(body);
        mail.setSentAt(now);
        mail.setCreatedAt(now);
        mail.setUpdatedAt(now);
        mailMapper.insert(mail);

        insertEntry(mail.getId(), userId, MailFolder.SENT, now, now);
        recipientIds.forEach(recipientId -> insertEntry(mail.getId(), recipientId, MailFolder.INBOX, null, now));

        UserEntity sender = userMapper.findActiveById(userId);
        String senderName = sender == null ? "成员" : sender.getDisplayName();
        notificationService.notifyUsers(recipientIds, NotificationType.MAIL, senderName + " 发来邮件",
                subject, "mail", mail.getId());
        return detail(mail.getId(), userId);
    }

    @Override
    @Transactional
    public MailDetailResponse reply(long userId, long mailId, ReplyMailRequest request) {
        MailSummaryRow original = mailEntryMapper.findDetail(mailId, userId);
        if (original == null) {
            throw new ApiException(BusinessErrorCode.MAIL_NOT_FOUND);
        }
        if (original.getSenderId() == userId) {
            throw new ApiException(BusinessErrorCode.INVALID_MAIL);
        }
        String subject = original.getSubject().startsWith("回复：")
                ? original.getSubject() : "回复：" + original.getSubject();
        return send(userId, new SendMailRequest(List.of(original.getSenderId()), subject, request.body()));
    }

    @Override
    @Transactional
    public void markRead(long userId, long mailId) {
        requireOwned(mailId, userId);
        mailEntryMapper.markRead(mailId, userId, Timestamps.now(clock));
    }

    @Override
    @Transactional
    public void setStarred(long userId, long mailId, boolean starred) {
        requireOwned(mailId, userId);
        LocalDateTime now = Timestamps.now(clock);
        mailEntryMapper.setStarred(mailId, userId, starred ? now : null, now);
    }

    @Override
    @Transactional
    public void move(long userId, long mailId, String folderKey) {
        MailFolder folder = MailFolder.fromKey(folderKey);
        if (folder.isVirtual()) {
            throw new ApiException(BusinessErrorCode.MAIL_FOLDER_INVALID);
        }
        requireOwned(mailId, userId);
        mailEntryMapper.move(mailId, userId, folder, Timestamps.now(clock));
    }

    private MailEntryEntity requireOwned(long mailId, long userId) {
        MailEntryEntity entry = mailEntryMapper.findOwned(mailId, userId);
        if (entry == null) {
            throw new ApiException(BusinessErrorCode.MAIL_NOT_FOUND);
        }
        return entry;
    }

    private void insertEntry(long mailId, long ownerId, MailFolder folder, LocalDateTime readAt, LocalDateTime now) {
        MailEntryEntity entry = new MailEntryEntity();
        entry.setMailId(mailId);
        entry.setOwnerId(ownerId);
        entry.setFolder(folder);
        entry.setReadAt(readAt);
        entry.setCreatedAt(now);
        entry.setUpdatedAt(now);
        mailEntryMapper.insert(entry);
    }

    private MailDetailResponse detail(long mailId, long userId) {
        MailSummaryRow row = mailEntryMapper.findDetail(mailId, userId);
        if (row == null) {
            throw new ApiException(BusinessErrorCode.MAIL_NOT_FOUND);
        }
        return new MailDetailResponse(row.getMailId(), row.getSenderName(), row.getSenderEmail(), row.getSubject(),
                row.getBody(), Timestamps.toInstant(row.getSentAt(), clock), row.getReadAt() != null,
                row.getStarredAt() != null, row.getFolder().name());
    }
}