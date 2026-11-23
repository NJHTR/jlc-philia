INSERT INTO im_user
    (id, email, display_name, department, job_title, avatar_color, password_hash, birthday, gender, role, status, created_at, updated_at)
VALUES
    (1, 'lin@guangjian.local', '林晓', '数字化中心', '前端工程师', '#4f8cff', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1998-05-12', 'FEMALE', 'MEMBER', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 40 DAY), NOW(3)),
    (2, 'zhou@guangjian.local', '周明远', '工程管理部', '总监理工程师', '#2f7d63', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1982-09-03', 'MALE', 'ADMIN', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 40 DAY), NOW(3)),
    (3, 'chen@guangjian.local', '陈思远', '安全监督部', '安全工程师', '#d97757', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1990-03-21', 'MALE', 'MEMBER', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 35 DAY), NOW(3)),
    (4, 'xu@guangjian.local', '许清', 'BIM 中心', 'BIM 工程师', '#7c6bd6', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1995-11-08', 'FEMALE', 'MEMBER', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 30 DAY), NOW(3)),
    (5, 'pm@guangjian.local', '项目管理组', '项目管理部', '项目协调组', '#b7791f', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1988-06-18', 'UNSPECIFIED', 'ADMIN', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 30 DAY), NOW(3)),
    (6, 'system@guangjian.local', '系统通知', '数字化中心', '平台服务', '#5d7285', '$2a$10$cnP/eAMlyYBEtW0/TK8LC.D68FBx0CrzRKANepfPZpZUvSwwpn.Ea', '1990-01-01', 'UNSPECIFIED', 'ADMIN', 'ACTIVE', DATE_SUB(NOW(3), INTERVAL 30 DAY), NOW(3));

INSERT INTO im_module (id, module_key, title, description, icon_path, sort_order, enabled, public_preview) VALUES
    (1, 'approval', '审批中心', '待办审批与流程记录', 'M10 2.5 16 5v4.4c0 3.5-2.4 6.3-6 8.1-3.6-1.8-6-4.6-6-8.1V5l6-2.5Z', 10, 1, 1),
    (2, 'documents', '团队文档', '项目资料与协作文档', 'M5 2.8h6l4 4V17H5a2 2 0 0 1-2-2V4.8a2 2 0 0 1 2-2Z', 20, 1, 1),
    (3, 'calendar', '项目日历', '会议安排与工程节点', 'M3 8h14M6 2.5v3M14 2.5v3M4 4h12v13H4z', 30, 1, 1),
    (4, 'analytics', '数据看板', '项目进度与团队指标', 'M3 16.5h14M5 14V9M10 14V4M15 14v-3', 40, 1, 1),
    (5, 'assets', '资产管理', '设备、物资与领用记录', 'M2.8 5h14.4v12H2.8zM7 5V3h6v2', 50, 1, 1),
    (6, 'directory', '通讯录', '团队成员与组织架构', 'M7 3.5a3 3 0 1 0 0 6 3 3 0 0 0 0-6ZM2 17a5 5 0 0 1 10 0M14 5a3 3 0 0 1 0 6M14 12a4.5 4.5 0 0 1 4 5', 60, 1, 1),
    (7, 'meetings', '会议室', '会议空间与预约安排', 'M3 7h14v10H3zM6 7V4h8v3', 70, 1, 1),
    (8, 'apps', '应用管理', '工作台应用入口', 'M10 3.5v13M3.5 10h13', 80, 1, 1);

INSERT INTO im_project (id, name, category, location, project_status, progress, image_url, image_alt, updated_at) VALUES
    (1, '天河科创中心一期', '施工监理 · 广州', '广州', '主体结构施工 · 最近巡检 09:24', 68, '/assets/brand-engineering/steel-frame-construction.jpg', '钢结构主体与塔吊施工现场', DATE_SUB(NOW(3), INTERVAL 25 MINUTE)),
    (2, '南海智造产业园', '安全巡检 · 佛山', '佛山', '机电安装阶段 · 2 项待复核', 42, '/assets/brand-engineering/china-construction-crane.jpg', '塔吊与主体施工现场', DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (3, '白云新城安置房', '施工监理 · 广州', '广州', '装饰装修阶段 · 本周验收', 86, '/assets/brand-engineering/steel-frame-construction.jpg', '钢结构主体与塔吊施工现场', DATE_SUB(NOW(3), INTERVAL 1 DAY));

INSERT INTO im_project_member (project_id, user_id, project_role, joined_at) VALUES
    (1, 1, '数字化支持', DATE_SUB(NOW(3), INTERVAL 30 DAY)),
    (1, 2, '总监理工程师', DATE_SUB(NOW(3), INTERVAL 30 DAY)),
    (1, 3, '安全工程师', DATE_SUB(NOW(3), INTERVAL 30 DAY)),
    (1, 4, 'BIM 工程师', DATE_SUB(NOW(3), INTERVAL 30 DAY)),
    (2, 1, '数字化支持', DATE_SUB(NOW(3), INTERVAL 25 DAY)),
    (2, 2, '总监理工程师', DATE_SUB(NOW(3), INTERVAL 25 DAY)),
    (2, 5, '项目协调', DATE_SUB(NOW(3), INTERVAL 25 DAY)),
    (3, 2, '总监理工程师', DATE_SUB(NOW(3), INTERVAL 20 DAY)),
    (3, 3, '安全工程师', DATE_SUB(NOW(3), INTERVAL 20 DAY));

INSERT INTO im_conversation (id, name, conversation_type, created_by, created_at, updated_at) VALUES
    (1, '项目研发群', 'GROUP', 1, DATE_SUB(NOW(3), INTERVAL 10 DAY), DATE_SUB(NOW(3), INTERVAL 20 MINUTE)),
    (2, NULL, 'DIRECT', 2, DATE_SUB(NOW(3), INTERVAL 8 DAY), DATE_SUB(NOW(3), INTERVAL 160 MINUTE)),
    (3, '产品协作', 'GROUP', 5, DATE_SUB(NOW(3), INTERVAL 7 DAY), DATE_SUB(NOW(3), INTERVAL 150 MINUTE)),
    (4, '设计评审', 'GROUP', 4, DATE_SUB(NOW(3), INTERVAL 6 DAY), DATE_SUB(NOW(3), INTERVAL 290 MINUTE)),
    (5, '安全巡检小组', 'GROUP', 3, DATE_SUB(NOW(3), INTERVAL 5 DAY), DATE_SUB(NOW(3), INTERVAL 390 MINUTE));

INSERT INTO im_conversation_member (conversation_id, user_id, member_role, joined_at, last_read_message_id) VALUES
    (1, 1, 'OWNER', DATE_SUB(NOW(3), INTERVAL 10 DAY), 3),
    (1, 2, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 10 DAY), 5),
    (1, 3, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 10 DAY), 5),
    (1, 4, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 10 DAY), 5),
    (1, 5, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 10 DAY), 5),
    (2, 1, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 8 DAY), 8),
    (2, 2, 'OWNER', DATE_SUB(NOW(3), INTERVAL 8 DAY), 8),
    (3, 1, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 7 DAY), 9),
    (3, 3, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 7 DAY), 11),
    (3, 5, 'OWNER', DATE_SUB(NOW(3), INTERVAL 7 DAY), 11),
    (4, 1, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 6 DAY), 13),
    (4, 4, 'OWNER', DATE_SUB(NOW(3), INTERVAL 6 DAY), 13),
    (5, 1, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 5 DAY), 15),
    (5, 3, 'OWNER', DATE_SUB(NOW(3), INTERVAL 5 DAY), 15),
    (5, 5, 'MEMBER', DATE_SUB(NOW(3), INTERVAL 5 DAY), 15);

INSERT INTO im_message (id, conversation_id, sender_id, message_type, content, created_at) VALUES
    (1, 1, 2, 'TEXT', '服务端的分页接口已经合并，下一步联调未读数和消息游标。', DATE_SUB(NOW(3), INTERVAL 90 MINUTE)),
    (2, 1, 1, 'TEXT', '收到。我先把弱网下的加载顺序和空状态补一下。', DATE_SUB(NOW(3), INTERVAL 80 MINUTE)),
    (3, 1, 3, 'TEXT', '可以，列表骨架先稳定住，滚动区域别被新消息撑跳。', DATE_SUB(NOW(3), INTERVAL 70 MINUTE)),
    (4, 1, 1, 'TEXT', '我把交互稿和测试清单放到项目文档了。', DATE_SUB(NOW(3), INTERVAL 50 MINUTE)),
    (5, 1, 5, 'TEXT', '本周五下午做集成演示，大家周四前更新进度。', DATE_SUB(NOW(3), INTERVAL 20 MINUTE)),
    (6, 2, 2, 'TEXT', '收到，下午例会再确认一下方案。', DATE_SUB(NOW(3), INTERVAL 180 MINUTE)),
    (7, 2, 1, 'TEXT', '好的，我把最新接口清单发你。', DATE_SUB(NOW(3), INTERVAL 170 MINUTE)),
    (8, 2, 2, 'TEXT', '已看到，辛苦了。', DATE_SUB(NOW(3), INTERVAL 160 MINUTE)),
    (9, 3, 3, 'TEXT', '文档已更新，请查收。', DATE_SUB(NOW(3), INTERVAL 200 MINUTE)),
    (10, 3, 1, 'TEXT', '我下午补一下联调记录。', DATE_SUB(NOW(3), INTERVAL 190 MINUTE)),
    (11, 3, 5, 'TEXT', '记得同步到项目周报。', DATE_SUB(NOW(3), INTERVAL 150 MINUTE)),
    (12, 4, 4, 'TEXT', '本周版本的交互稿已经上传。', DATE_SUB(NOW(3), INTERVAL 300 MINUTE)),
    (13, 4, 1, 'TEXT', '收到，我按这个版本走查。', DATE_SUB(NOW(3), INTERVAL 290 MINUTE)),
    (14, 5, 3, 'TEXT', '明天上午讨论部署方案。', DATE_SUB(NOW(3), INTERVAL 400 MINUTE)),
    (15, 5, 1, 'TEXT', '我先把环境清单整理好。', DATE_SUB(NOW(3), INTERVAL 390 MINUTE));

INSERT INTO im_mail (id, sender_id, subject, body, sent_at, created_at, updated_at) VALUES
    (1, 5, '本周迭代计划与任务分工', '各位同事好：\n\n本周主要完成消息列表性能优化、工作台入口整理和邮件模块的基础联调。请各负责人在周三前更新当前进度，有依赖阻塞请在项目群同步。\n\n周四下午安排一次集成演示，重点检查首次加载、弱网恢复、长列表滚动和页面返回状态。请将测试记录统一放在团队文档中。\n\n谢谢，\n项目管理组', DATE_SUB(NOW(3), INTERVAL 2 HOUR), DATE_SUB(NOW(3), INTERVAL 2 HOUR), DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (2, 3, '关于项目巡检规则调整的通知', '各项目组：\n\n自本周四起，巡检记录统一使用新版模板，并补充现场照片与整改闭环说明。请安全负责人提前检查移动端离线草稿功能。\n\n安全监督部', DATE_SUB(NOW(3), INTERVAL 3 HOUR), DATE_SUB(NOW(3), INTERVAL 3 HOUR), DATE_SUB(NOW(3), INTERVAL 3 HOUR)),
    (3, 2, '天河科创中心阶段检查安排', '林晓你好：\n\n请在本周三前准备演示材料和问题记录，周四上午一起现场检查。重点确认主体结构施工记录和最近一次巡检整改。\n\n周明远', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (4, 6, '文档协作权限变更', '你已获得“天河科创中心一期”项目空间的编辑权限。请及时更新接口联调清单和巡检问题记录。', DATE_SUB(NOW(3), INTERVAL 2 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (5, 1, '回复：本周迭代计划与任务分工', '项目管理组好：\n\n接口联调清单已更新，弱网加载测试预计周三完成，演示前会补充问题记录。\n\n林晓', DATE_SUB(NOW(3), INTERVAL 45 MINUTE), DATE_SUB(NOW(3), INTERVAL 45 MINUTE), DATE_SUB(NOW(3), INTERVAL 45 MINUTE)),
    (6, 1, '本周工作小结', '本周完成事项：\n\n1. 消息列表性能优化\n2. 工作台入口整理\n3. 邮件模块基础联调', NULL, DATE_SUB(NOW(3), INTERVAL 10 MINUTE), DATE_SUB(NOW(3), INTERVAL 10 MINUTE)),
    (7, 3, '设备采购报价单', '附件为安全巡检设备采购报价，请核对品牌、数量与交付周期。', DATE_SUB(NOW(3), INTERVAL 5 DAY), DATE_SUB(NOW(3), INTERVAL 5 DAY), DATE_SUB(NOW(3), INTERVAL 5 DAY));

INSERT INTO im_mail_entry (id, mail_id, owner_id, folder, read_at, starred_at, created_at, updated_at) VALUES
    (1, 1, 5, 'SENT', DATE_SUB(NOW(3), INTERVAL 2 HOUR), NULL, DATE_SUB(NOW(3), INTERVAL 2 HOUR), DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (2, 1, 1, 'INBOX', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 2 HOUR), DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (3, 2, 3, 'SENT', DATE_SUB(NOW(3), INTERVAL 3 HOUR), NULL, DATE_SUB(NOW(3), INTERVAL 3 HOUR), DATE_SUB(NOW(3), INTERVAL 3 HOUR)),
    (4, 2, 1, 'INBOX', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 3 HOUR), DATE_SUB(NOW(3), INTERVAL 3 HOUR)),
    (5, 3, 2, 'SENT', DATE_SUB(NOW(3), INTERVAL 1 DAY), NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (6, 3, 1, 'INBOX', DATE_SUB(NOW(3), INTERVAL 20 HOUR), NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 20 HOUR)),
    (7, 4, 6, 'SENT', DATE_SUB(NOW(3), INTERVAL 2 DAY), NULL, DATE_SUB(NOW(3), INTERVAL 2 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (8, 4, 1, 'INBOX', NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (9, 5, 1, 'SENT', DATE_SUB(NOW(3), INTERVAL 45 MINUTE), NULL, DATE_SUB(NOW(3), INTERVAL 45 MINUTE), DATE_SUB(NOW(3), INTERVAL 45 MINUTE)),
    (10, 5, 5, 'INBOX', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 45 MINUTE), DATE_SUB(NOW(3), INTERVAL 45 MINUTE)),
    (11, 6, 1, 'DRAFT', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 10 MINUTE), DATE_SUB(NOW(3), INTERVAL 10 MINUTE)),
    (12, 7, 3, 'SENT', DATE_SUB(NOW(3), INTERVAL 5 DAY), NULL, DATE_SUB(NOW(3), INTERVAL 5 DAY), DATE_SUB(NOW(3), INTERVAL 5 DAY)),
    (13, 7, 1, 'SPAM', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 5 DAY), DATE_SUB(NOW(3), INTERVAL 5 DAY));

INSERT INTO im_work_item (id, owner_id, item_type, title, detail, item_status, due_at, module_key, created_at, updated_at) VALUES
    (1, 1, 'APPROVAL', '审核天河科创中心周报', '确认本周巡检记录、整改闭环和下周计划。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 1 DAY), 'approval', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (2, 1, 'REVIEW', '复核南海智造产业园巡检记录', '有 2 项问题需要补充现场照片和整改说明。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 2 DAY), 'approval', DATE_SUB(NOW(3), INTERVAL 2 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (3, 1, 'TASK', '更新订单预测接口联调清单', '补充异常状态和弱网重试场景。', 'OPEN', NOW(3), 'documents', DATE_SUB(NOW(3), INTERVAL 3 HOUR), DATE_SUB(NOW(3), INTERVAL 3 HOUR)),
    (4, 1, 'TASK', '完成弱网加载测试', '按交互稿检查消息与邮件列表的加载顺序。', 'DONE', DATE_SUB(NOW(3), INTERVAL 1 DAY), 'documents', DATE_SUB(NOW(3), INTERVAL 4 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (5, 1, 'APPROVAL', '审批白云新城安置房进度款', '核对当期完成量与监理签认资料。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 3 DAY), 'approval', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (6, 2, 'APPROVAL', '确认天河科创中心阶段验收', '检查主体结构施工资料。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 1 DAY), 'approval', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (7, 3, 'REVIEW', '补充安全巡检整改照片', '南海智造产业园 2 项问题待闭环。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 2 DAY), 'approval', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (8, 4, 'TASK', '更新设计评审交互稿', '同步最新版本到项目文档。', 'OPEN', DATE_ADD(NOW(3), INTERVAL 4 DAY), 'documents', DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 1 DAY));

INSERT INTO im_announcement (id, title, body, published_at, created_by) VALUES
    (1, '本周五进行版本演示', '请在周四前更新项目进度，并准备首次加载、弱网恢复和长列表滚动测试记录。', DATE_SUB(NOW(3), INTERVAL 3 HOUR), 5),
    (2, '巡检记录模板已更新', '新版模板增加整改闭环、现场照片和责任人字段，请各项目组按新模板执行。', DATE_SUB(NOW(3), INTERVAL 1 DAY), 3),
    (3, '移动端弱网优化已发布', '消息与邮件列表已增加骨架屏和断网重试提示。如遇问题请在项目研发群反馈。', DATE_SUB(NOW(3), INTERVAL 2 DAY), 1);

INSERT INTO im_notification (id, owner_id, notification_type, title, summary, target_view, target_id, read_at, created_at) VALUES
    (1, 1, 'MESSAGE', '项目研发群有新消息', '本周五下午做集成演示，大家周四前更新进度。', 'messages', 1, NULL, DATE_SUB(NOW(3), INTERVAL 20 MINUTE)),
    (2, 1, 'MAIL', '项目管理组发来新邮件', '本周迭代计划与任务分工', 'mail', 1, NULL, DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (3, 1, 'TASK', '今天还有 3 个待办', '审批、巡检复核和接口清单更新需要处理。', 'workbench', NULL, NULL, DATE_SUB(NOW(3), INTERVAL 3 HOUR)),
    (4, 1, 'REVIEW', '南海智造产业园有 2 项待复核', '请补充现场照片和整改说明。', 'approval', 2, DATE_SUB(NOW(3), INTERVAL 1 HOUR), DATE_SUB(NOW(3), INTERVAL 4 HOUR)),
    (5, 1, 'DOCUMENT', '文档协作权限已更新', '你已获得天河科创中心一期项目空间的编辑权限。', 'documents', 1, DATE_SUB(NOW(3), INTERVAL 1 DAY), DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (6, 2, 'TASK', '阶段验收待确认', '天河科创中心阶段验收资料已提交。', 'approval', 6, NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (7, 3, 'REVIEW', '巡检整改待补充', '南海智造产业园有 2 项问题待闭环。', 'approval', 7, NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (8, 4, 'TASK', '交互稿待更新', '设计评审已确认最新版本。', 'documents', 8, NULL, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (9, 5, 'MAIL', '林晓回复了迭代计划', '回复：本周迭代计划与任务分工', 'mail', 5, NULL, DATE_SUB(NOW(3), INTERVAL 45 MINUTE));

INSERT INTO im_activity (id, owner_id, activity_action, target, target_view, occurred_at) VALUES
    (1, 1, '查看了接口联调清单', '订单预测项目 · 接口联调清单', 'documents', DATE_SUB(NOW(3), INTERVAL 35 MINUTE)),
    (2, 1, '更新了项目周报', '天河科创中心一期 · 本周监理周报', 'documents', DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (3, 1, '参与了会话', '项目研发群', 'messages', DATE_SUB(NOW(3), INTERVAL 20 MINUTE)),
    (4, 1, '查看了项目进度', '南海智造产业园', 'analytics', DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (5, 1, '阅读了巡检通知', '关于项目巡检规则调整的通知', 'mail', DATE_SUB(NOW(3), INTERVAL 3 HOUR));

INSERT INTO im_module_item (id, module_key, title, subtitle, item_status, meta_label, meta_value, link_view, sort_order, updated_at) VALUES
    (1, 'documents', '订单预测项目接口联调清单', '消息列表、未读数和弱网重试场景', '编辑中', '负责人', '林晓', 'documents', 10, DATE_SUB(NOW(3), INTERVAL 35 MINUTE)),
    (2, 'documents', '天河科创中心监理周报', '主体结构施工进度与巡检记录', '待审核', '截止', '周三 17:00', 'documents', 20, DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (3, 'documents', '需求评审记录', '协作工作台第二阶段需求确认', '已归档', '参与人', '8 人', 'documents', 30, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (4, 'documents', '安全巡检记录模板', '整改闭环、现场照片和责任字段', '已发布', '版本', 'v2.1', 'documents', 40, DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (5, 'calendar', '项目周例会', '同步本周交付节点与阻塞事项', '今天 16:00', '地点', '线上会议', 'calendar', 10, DATE_SUB(NOW(3), INTERVAL 1 HOUR)),
    (6, 'calendar', '天河科创中心主体结构验收', '现场检查与资料复核', '周四 09:30', '地点', '项目现场', 'calendar', 20, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (7, 'calendar', '南海智造产业园机电协调会', '机电安装与安全检查联动', '周五 14:00', '地点', 'A301', 'calendar', 30, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (8, 'calendar', '月度安全培训', '新版巡检模板与移动端操作', '下周一 10:00', '地点', '培训室', 'calendar', 40, DATE_SUB(NOW(3), INTERVAL 2 DAY)),
    (9, 'assets', '全站仪', '徕卡 TS16 · 编号 EQ-018', '可用', '存放', '设备库 A', 'assets', 10, DATE_SUB(NOW(3), INTERVAL 3 DAY)),
    (10, 'assets', '无人机巡检设备', '大疆 Mavic 3E · 编号 EQ-026', '外借', '借用人', '陈思远', 'assets', 20, DATE_SUB(NOW(3), INTERVAL 1 DAY)),
    (11, 'assets', '安全帽', '智能安全帽 · 编号 PPE-112', '库存 24', '阈值', '低于 10 预警', 'assets', 30, DATE_SUB(NOW(3), INTERVAL 4 DAY)),
    (12, 'assets', '移动巡检终端', '三防平板 · 编号 EQ-041', '维修中', '预计完成', '周四', 'assets', 40, DATE_SUB(NOW(3), INTERVAL 6 HOUR)),
    (13, 'meetings', 'A301 会议室', '可容纳 12 人 · 视频会议设备', '可预约', '下一时段', '今天 15:00', 'meetings', 10, DATE_SUB(NOW(3), INTERVAL 2 HOUR)),
    (14, 'meetings', '线上会议 1', '固定会议链接 · 支持屏幕共享', '使用中', '当前会议', '项目周例会', 'meetings', 20, NOW(3)),
    (15, 'meetings', '项目现场会议室', '天河科创中心 · 可容纳 8 人', '可预约', '下一时段', '明天 09:00', 'meetings', 30, DATE_SUB(NOW(3), INTERVAL 1 DAY));