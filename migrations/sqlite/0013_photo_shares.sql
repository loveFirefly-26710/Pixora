CREATE TABLE photo_shares (
    code VARCHAR(128) PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    title VARCHAR(320) NOT NULL,
    image_ids TEXT NOT NULL,
    access_hash VARCHAR(128) NOT NULL,
    expires_at BIGINT NOT NULL,
    views BIGINT NOT NULL DEFAULT 0
);
CREATE INDEX photo_shares_by_owner ON photo_shares(owner_id,expires_at);
CREATE TABLE favorite_images (
    owner_id BIGINT NOT NULL,
    image_id BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY(owner_id,image_id)
);
