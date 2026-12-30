ALTER TABLE photo_shares ADD COLUMN project VARCHAR(160) NOT NULL DEFAULT '';
ALTER TABLE photo_shares ADD COLUMN remind_minutes BIGINT NOT NULL DEFAULT 0;
CREATE INDEX photo_shares_project ON photo_shares(owner_id,project);
CREATE INDEX photo_shares_alerts ON photo_shares(owner_id,stopped,expires_at,remind_minutes);
