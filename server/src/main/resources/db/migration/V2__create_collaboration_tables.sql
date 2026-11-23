ALTER TABLE im_user
    ADD COLUMN department VARCHAR(80) NULL AFTER display_name,
    ADD COLUMN job_title VARCHAR(80) NULL AFTER department,
    ADD COLUMN avatar_color VARCHAR(16) NULL AFTER job_title;

CREATE TABLE im_module (
    id BIGINT NOT NULL AUTO_INCREMENT,
    module_key VARCHAR(40) NOT NULL,
    title VARCHAR(80) NOT NULL,
    description VARCHAR(180) NOT NULL,
    icon_path VARCHAR(500) NOT NULL,
    sort_order INT NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    public_preview TINYINT(1) NOT NULL DEFAULT 1,
    PRIMARY KEY (id),
    UNIQUE KEY uk_im_module_key (module_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_project (
    id BIGINT NOT NULL AUTO_INCREMENT,
    name VARCHAR(120) NOT NULL,
    category VARCHAR(80) NOT NULL,
    location VARCHAR(80) NOT NULL,
    project_status VARCHAR(120) NOT NULL,
    progress TINYINT NOT NULL,
    image_url VARCHAR(255) NOT NULL,
    image_alt VARCHAR(160) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_project_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_project_member (
    project_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    project_role VARCHAR(40) NOT NULL,
    joined_at DATETIME(3) NOT NULL,
    PRIMARY KEY (project_id, user_id),
    KEY idx_im_project_member_user (user_id),
    CONSTRAINT fk_im_project_member_project FOREIGN KEY (project_id) REFERENCES im_project (id) ON DELETE CASCADE,
    CONSTRAINT fk_im_project_member_user FOREIGN KEY (user_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_conversation (
    id BIGINT NOT NULL AUTO_INCREMENT,
    name VARCHAR(100) NULL,
    conversation_type VARCHAR(16) NOT NULL,
    created_by BIGINT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_conversation_updated (updated_at),
    CONSTRAINT fk_im_conversation_creator FOREIGN KEY (created_by) REFERENCES im_user (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_conversation_member (
    conversation_id BIGINT NOT NULL,
    user_id BIGINT NOT NULL,
    member_role VARCHAR(16) NOT NULL,
    joined_at DATETIME(3) NOT NULL,
    last_read_message_id BIGINT NULL,
    PRIMARY KEY (conversation_id, user_id),
    KEY idx_im_conversation_member_user (user_id),
    CONSTRAINT fk_im_conversation_member_conversation FOREIGN KEY (conversation_id) REFERENCES im_conversation (id) ON DELETE CASCADE,
    CONSTRAINT fk_im_conversation_member_user FOREIGN KEY (user_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_message (
    id BIGINT NOT NULL AUTO_INCREMENT,
    conversation_id BIGINT NOT NULL,
    sender_id BIGINT NOT NULL,
    message_type VARCHAR(16) NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_message_conversation (conversation_id, id),
    KEY idx_im_message_sender (sender_id),
    CONSTRAINT fk_im_message_conversation FOREIGN KEY (conversation_id) REFERENCES im_conversation (id) ON DELETE CASCADE,
    CONSTRAINT fk_im_message_sender FOREIGN KEY (sender_id) REFERENCES im_user (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_mail (
    id BIGINT NOT NULL AUTO_INCREMENT,
    sender_id BIGINT NOT NULL,
    subject VARCHAR(200) NOT NULL,
    body TEXT NOT NULL,
    sent_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_mail_sender (sender_id, sent_at),
    CONSTRAINT fk_im_mail_sender FOREIGN KEY (sender_id) REFERENCES im_user (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_mail_entry (
    id BIGINT NOT NULL AUTO_INCREMENT,
    mail_id BIGINT NOT NULL,
    owner_id BIGINT NOT NULL,
    folder VARCHAR(16) NOT NULL,
    read_at DATETIME(3) NULL,
    starred_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_im_mail_entry_owner_mail (mail_id, owner_id),
    KEY idx_im_mail_entry_owner_folder (owner_id, folder, updated_at),
    CONSTRAINT fk_im_mail_entry_mail FOREIGN KEY (mail_id) REFERENCES im_mail (id) ON DELETE CASCADE,
    CONSTRAINT fk_im_mail_entry_owner FOREIGN KEY (owner_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_work_item (
    id BIGINT NOT NULL AUTO_INCREMENT,
    owner_id BIGINT NOT NULL,
    item_type VARCHAR(24) NOT NULL,
    title VARCHAR(180) NOT NULL,
    detail VARCHAR(500) NOT NULL,
    item_status VARCHAR(16) NOT NULL,
    due_at DATETIME(3) NULL,
    module_key VARCHAR(40) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_work_item_owner_status (owner_id, item_status, due_at),
    CONSTRAINT fk_im_work_item_owner FOREIGN KEY (owner_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_announcement (
    id BIGINT NOT NULL AUTO_INCREMENT,
    title VARCHAR(160) NOT NULL,
    body VARCHAR(500) NOT NULL,
    published_at DATETIME(3) NOT NULL,
    created_by BIGINT NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_announcement_published (published_at),
    CONSTRAINT fk_im_announcement_creator FOREIGN KEY (created_by) REFERENCES im_user (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_notification (
    id BIGINT NOT NULL AUTO_INCREMENT,
    owner_id BIGINT NOT NULL,
    notification_type VARCHAR(24) NOT NULL,
    title VARCHAR(180) NOT NULL,
    summary VARCHAR(300) NOT NULL,
    target_view VARCHAR(24) NOT NULL,
    target_id BIGINT NULL,
    read_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_notification_owner_read (owner_id, read_at, created_at),
    CONSTRAINT fk_im_notification_owner FOREIGN KEY (owner_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_activity (
    id BIGINT NOT NULL AUTO_INCREMENT,
    owner_id BIGINT NOT NULL,
    activity_action VARCHAR(80) NOT NULL,
    target VARCHAR(160) NOT NULL,
    target_view VARCHAR(24) NOT NULL,
    occurred_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_activity_owner_time (owner_id, occurred_at),
    CONSTRAINT fk_im_activity_owner FOREIGN KEY (owner_id) REFERENCES im_user (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_module_item (
    id BIGINT NOT NULL AUTO_INCREMENT,
    module_key VARCHAR(40) NOT NULL,
    title VARCHAR(180) NOT NULL,
    subtitle VARCHAR(300) NOT NULL,
    item_status VARCHAR(40) NOT NULL,
    meta_label VARCHAR(40) NOT NULL,
    meta_value VARCHAR(120) NOT NULL,
    link_view VARCHAR(24) NOT NULL,
    sort_order INT NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    KEY idx_im_module_item_module (module_key, sort_order),
    CONSTRAINT fk_im_module_item_module FOREIGN KEY (module_key) REFERENCES im_module (module_key) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;