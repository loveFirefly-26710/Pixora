ALTER TABLE photo_shares ADD COLUMN max_views BIGINT NOT NULL DEFAULT 0;
ALTER TABLE photo_shares ADD COLUMN album_id BIGINT NOT NULL DEFAULT 0;

CREATE TABLE share_visits (
    ticket VARCHAR(128) PRIMARY KEY,
    share_code VARCHAR(128) NOT NULL,
    expires_at BIGINT NOT NULL,
    FOREIGN KEY (share_code) REFERENCES photo_shares(code) ON DELETE CASCADE
);
CREATE INDEX share_visits_by_code ON share_visits(share_code);
CREATE INDEX share_visits_by_expiry ON share_visits(expires_at);

CREATE TABLE smart_albums (
    owner_id BIGINT NOT NULL,
    name VARCHAR(80) NOT NULL,
    filters TEXT NOT NULL,
    PRIMARY KEY(owner_id, name)
);
