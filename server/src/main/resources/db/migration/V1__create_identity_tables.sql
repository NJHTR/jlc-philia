CREATE TABLE im_user (
    id BIGINT NOT NULL AUTO_INCREMENT,
    email VARCHAR(254) NOT NULL,
    display_name VARCHAR(80) NOT NULL,
    password_hash VARCHAR(100) NOT NULL,
    birthday DATE NOT NULL,
    gender VARCHAR(20) NOT NULL,
    role VARCHAR(24) NOT NULL,
    status VARCHAR(24) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_im_user_email (email),
    KEY idx_im_user_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE auth_email_verification (
    email VARCHAR(254) NOT NULL,
    code_hash CHAR(64) NULL,
    code_expires_at DATETIME(3) NULL,
    resend_available_at DATETIME(3) NULL,
    failed_attempts INT NOT NULL DEFAULT 0,
    verified_token_hash CHAR(64) NULL,
    verified_token_expires_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (email),
    UNIQUE KEY uk_auth_email_verified_token (verified_token_hash),
    KEY idx_auth_email_code_expiry (code_expires_at),
    KEY idx_auth_email_token_expiry (verified_token_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE auth_request_rate_limit (
    ip_hash CHAR(64) NOT NULL,
    window_started_at DATETIME(3) NOT NULL,
    request_count INT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (ip_hash),
    KEY idx_auth_rate_window (window_started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE im_user_session (
    id BIGINT NOT NULL AUTO_INCREMENT,
    user_id BIGINT NOT NULL,
    token_hash CHAR(64) NOT NULL,
    expires_at DATETIME(3) NOT NULL,
    revoked_at DATETIME(3) NULL,
    created_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uk_im_user_session_token (token_hash),
    KEY idx_im_user_session_user_expiry (user_id, expires_at),
    CONSTRAINT fk_im_user_session_user FOREIGN KEY (user_id) REFERENCES im_user (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
