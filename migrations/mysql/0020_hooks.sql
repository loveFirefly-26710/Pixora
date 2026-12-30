CREATE TABLE hook_subscriptions (
    destination VARCHAR(40) NOT NULL,
    topic VARCHAR(40) NOT NULL,
    binding VARCHAR(64) NOT NULL,
    generation VARCHAR(64) NOT NULL,
    PRIMARY KEY(destination,topic)
);
CREATE TABLE hook_deliveries (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    destination VARCHAR(40) NOT NULL,
    topic VARCHAR(40) NOT NULL,
    generation VARCHAR(64) NOT NULL,
    resource_id VARCHAR(64) NOT NULL,
    created_at BIGINT NOT NULL,
    due_at BIGINT NOT NULL,
    attempts BIGINT NOT NULL DEFAULT 0,
    phase VARCHAR(16) NOT NULL DEFAULT 'pending',
    outcome VARCHAR(48) NOT NULL DEFAULT ''
);
CREATE INDEX idx_hooks_due ON hook_deliveries(phase,due_at,id);
CREATE INDEX idx_hooks_generation ON hook_deliveries(generation);
