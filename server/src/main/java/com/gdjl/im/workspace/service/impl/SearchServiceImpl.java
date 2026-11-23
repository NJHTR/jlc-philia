package com.gdjl.im.workspace.service.impl;

import java.time.Clock;
import java.util.ArrayList;
import java.util.List;

import com.gdjl.im.auth.mapper.UserMapper;
import com.gdjl.im.chat.mapper.ConversationMapper;
import com.gdjl.im.chat.mapper.MessageMapper;
import com.gdjl.im.common.constant.BusinessConstants;
import com.gdjl.im.common.util.TextUtils;
import com.gdjl.im.common.util.Timestamps;
import com.gdjl.im.mail.mapper.MailEntryMapper;
import com.gdjl.im.workspace.dto.SearchGroupResponse;
import com.gdjl.im.workspace.dto.SearchItemResponse;
import com.gdjl.im.workspace.dto.SearchResponse;
import com.gdjl.im.workspace.mapper.ModuleItemMapper;
import com.gdjl.im.workspace.mapper.ProjectMapper;
import com.gdjl.im.workspace.service.SearchService;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class SearchServiceImpl implements SearchService {

    private static final int LIMIT = BusinessConstants.SEARCH_LIMIT_PER_GROUP;

    private final ConversationMapper conversationMapper;
    private final MessageMapper messageMapper;
    private final MailEntryMapper mailEntryMapper;
    private final ProjectMapper projectMapper;
    private final ModuleItemMapper moduleItemMapper;
    private final UserMapper userMapper;
    private final Clock clock;

    public SearchServiceImpl(ConversationMapper conversationMapper, MessageMapper messageMapper,
            MailEntryMapper mailEntryMapper, ProjectMapper projectMapper, ModuleItemMapper moduleItemMapper,
            UserMapper userMapper, Clock clock) {
        this.conversationMapper = conversationMapper;
        this.messageMapper = messageMapper;
        this.mailEntryMapper = mailEntryMapper;
        this.projectMapper = projectMapper;
        this.moduleItemMapper = moduleItemMapper;
        this.userMapper = userMapper;
        this.clock = clock;
    }

    @Override
    @Transactional(readOnly = true)
    public SearchResponse search(long userId, String rawQuery) {
        String query = rawQuery == null ? "" : rawQuery.trim();
        if (query.isEmpty()) {
            return new SearchResponse("", 0, List.of());
        }
        List<SearchGroupResponse> groups = new ArrayList<>();
        var conversations = conversationMapper.searchForUser(userId, query, LIMIT);
        if (!conversations.isEmpty()) {
            groups.add(new SearchGroupResponse("conversations", "会话", conversations.stream()
                    .map(row -> new SearchItemResponse("conversation", row.getId(), row.getName(),
                            TextUtils.snippet(row.getPreview(), 80), "messages", row.getId())).toList()));
        }
        var messages = messageMapper.searchForUser(userId, query, LIMIT);
        if (!messages.isEmpty()) {
            groups.add(new SearchGroupResponse("messages", "消息", messages.stream()
                    .map(row -> new SearchItemResponse("message", row.getId(), row.getSenderName() + " · " + row.getConversationName(),
                            TextUtils.snippet(row.getContent(), 90), "messages", row.getConversationId())).toList()));
        }
        var mails = mailEntryMapper.search(userId, query, LIMIT);
        if (!mails.isEmpty()) {
            groups.add(new SearchGroupResponse("mails", "邮件", mails.stream()
                    .map(row -> new SearchItemResponse("mail", row.getMailId(), row.getSubject(),
                            row.getSenderName() + " · " + TextUtils.snippet(row.getPreview(), 70), "mail", row.getMailId())).toList()));
        }
        var projects = projectMapper.search(query, LIMIT);
        if (!projects.isEmpty()) {
            groups.add(new SearchGroupResponse("projects", "项目", projects.stream()
                    .map(row -> new SearchItemResponse("project", row.getId(), row.getName(),
                            row.getCategory() + " · " + row.getProjectStatus(), "analytics", row.getId())).toList()));
        }
        var moduleItems = moduleItemMapper.search(query, LIMIT);
        if (!moduleItems.isEmpty()) {
            groups.add(new SearchGroupResponse("documents", "资料与模块", moduleItems.stream()
                    .map(row -> new SearchItemResponse("moduleItem", row.getId(), row.getTitle(), row.getSubtitle(),
                            row.getLinkView(), row.getId())).toList()));
        }
        var users = userMapper.search(query, LIMIT);
        if (!users.isEmpty()) {
            groups.add(new SearchGroupResponse("people", "联系人", users.stream()
                    .map(row -> new SearchItemResponse("person", row.getId(), row.getDisplayName(),
                            join(row.getDepartment(), row.getJobTitle()), "directory", row.getId())).toList()));
        }
        int total = groups.stream().mapToInt(group -> group.items().size()).sum();
        return new SearchResponse(query, total, groups);
    }

    private String join(String first, String second) {
        if (first == null || first.isBlank()) return second == null ? "" : second;
        if (second == null || second.isBlank()) return first;
        return first + " · " + second;
    }
}