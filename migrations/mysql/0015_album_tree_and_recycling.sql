ALTER TABLE albums ADD COLUMN parent_id BIGINT DEFAULT NULL, ADD CONSTRAINT fk_album_parent FOREIGN KEY (parent_id) REFERENCES albums(id) ON DELETE SET NULL;
CREATE INDEX albums_by_parent ON albums(parent_id);
ALTER TABLE images ADD COLUMN recycle_at BIGINT DEFAULT NULL;
CREATE INDEX images_by_recycle_at ON images(recycle_at, id);
