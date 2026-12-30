CREATE TABLE image_traffic (
    bucket_start BIGINT NOT NULL,
    instance_id VARCHAR(32) NOT NULL,
    requests BIGINT NOT NULL,
    original_bytes BIGINT NOT NULL,
    thumbnail_bytes BIGINT NOT NULL,
    share_bytes BIGINT NOT NULL,
    delegated BIGINT NOT NULL,
    PRIMARY KEY (bucket_start, instance_id)
);
