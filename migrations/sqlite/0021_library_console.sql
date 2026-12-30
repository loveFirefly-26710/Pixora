ALTER TABLE users ADD COLUMN nickname VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN team_slots BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN team_budget BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN team_requested BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN team_requested_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN invite_after BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN closure_after BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN feedback_after BIGINT NOT NULL DEFAULT 0;
ALTER TABLE teams ADD COLUMN cover_blob BIGINT;
ALTER TABLE team_members ADD COLUMN invited_by BIGINT;
ALTER TABLE team_images ADD COLUMN purge_at BIGINT;
CREATE INDEX idx_team_purge ON team_images(purge_at);
CREATE TABLE team_invite_cooldown (
  team_id VARCHAR(24) NOT NULL,
  recipient BIGINT NOT NULL,
  expires BIGINT NOT NULL,
  PRIMARY KEY(team_id,recipient),
  FOREIGN KEY(team_id) REFERENCES teams(team_id) ON DELETE CASCADE,
  FOREIGN KEY(recipient) REFERENCES users(id) ON DELETE CASCADE
);
UPDATE users SET team_slots=(SELECT COUNT(*) FROM teams WHERE owner_id=users.id),
 team_budget=COALESCE((SELECT SUM(quota_bytes) FROM teams WHERE owner_id=users.id),0),
 used_bytes=CASE WHEN used_bytes >= (SELECT SUM(used_bytes) FROM teams WHERE owner_id=users.id)
 THEN used_bytes-(SELECT SUM(used_bytes) FROM teams WHERE owner_id=users.id) ELSE 0 END
 WHERE EXISTS(SELECT 1 FROM teams WHERE owner_id=users.id);
