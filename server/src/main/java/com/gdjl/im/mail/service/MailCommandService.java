package com.gdjl.im.mail.service;

import com.gdjl.im.mail.dto.MailDetailResponse;
import com.gdjl.im.mail.dto.ReplyMailRequest;
import com.gdjl.im.mail.dto.SendMailRequest;

public interface MailCommandService {
    MailDetailResponse send(long userId, SendMailRequest request);
    MailDetailResponse reply(long userId, long mailId, ReplyMailRequest request);
    void markRead(long userId, long mailId);
    void setStarred(long userId, long mailId, boolean starred);
    void move(long userId, long mailId, String folder);
}