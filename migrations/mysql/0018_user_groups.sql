CREATE TABLE user_groups (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(48) NOT NULL UNIQUE,
    quota_cap BIGINT NOT NULL DEFAULT 0,
    allow_upload INTEGER NOT NULL DEFAULT 1,
    allow_share INTEGER NOT NULL DEFAULT 1,
    allow_token INTEGER NOT NULL DEFAULT 1
);
ALTER TABLE users ADD COLUMN group_id BIGINT, ADD CONSTRAINT fk_users_group FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE RESTRICT;
CREATE INDEX idx_users_group ON users(group_id);
