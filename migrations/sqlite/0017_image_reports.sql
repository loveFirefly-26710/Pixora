CREATE TABLE image_reports (
    report_key VARCHAR(32) PRIMARY KEY,
    reporter_id BIGINT NOT NULL,
    image_id BIGINT NOT NULL,
    reason VARCHAR(24) NOT NULL,
    detail TEXT NOT NULL,
    submitted_at BIGINT NOT NULL,
    pending_key VARCHAR(64) UNIQUE,
    status VARCHAR(24) NOT NULL DEFAULT 'pending',
    reviewer_id BIGINT,
    reviewed_at BIGINT,
    reply VARCHAR(1200) NOT NULL DEFAULT ''
);
CREATE INDEX reports_by_status ON image_reports(status,submitted_at);
CREATE INDEX reports_by_reporter ON image_reports(reporter_id,submitted_at);
