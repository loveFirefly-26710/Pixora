CREATE TABLE teams (
    team_id VARCHAR(24) PRIMARY KEY,
    name VARCHAR(80) NOT NULL,
    owner_id BIGINT NOT NULL,
    quota_bytes BIGINT NOT NULL,
    used_bytes BIGINT NOT NULL DEFAULT 0,
    revision BIGINT NOT NULL DEFAULT 1,
    FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE RESTRICT
);
CREATE INDEX idx_team_owner ON teams(owner_id);
CREATE TABLE team_members (
    team_id VARCHAR(24) NOT NULL,
    user_id BIGINT NOT NULL,
    member_role VARCHAR(16) NOT NULL,
    pending INTEGER NOT NULL,
    PRIMARY KEY(team_id,user_id),
    FOREIGN KEY(team_id) REFERENCES teams(team_id) ON DELETE CASCADE,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX idx_team_user ON team_members(user_id);
CREATE TABLE team_images (
    team_id VARCHAR(24) NOT NULL,
    blob_id BIGINT NOT NULL,
    added_by BIGINT,
    title VARCHAR(255) NOT NULL,
    added_at BIGINT NOT NULL,
    PRIMARY KEY(team_id,blob_id),
    FOREIGN KEY(team_id) REFERENCES teams(team_id) ON DELETE RESTRICT,
    FOREIGN KEY(blob_id) REFERENCES blobs(id) ON DELETE RESTRICT,
    FOREIGN KEY(added_by) REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX idx_team_blob ON team_images(blob_id);
CREATE TABLE team_events (
    team_id VARCHAR(24) NOT NULL,
    revision BIGINT NOT NULL,
    actor_id BIGINT,
    description VARCHAR(512) NOT NULL,
    happened_at BIGINT NOT NULL,
    PRIMARY KEY(team_id,revision),
    FOREIGN KEY(team_id) REFERENCES teams(team_id) ON DELETE CASCADE,
    FOREIGN KEY(actor_id) REFERENCES users(id) ON DELETE SET NULL
);
