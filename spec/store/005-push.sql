-- web push: where each paired device's browser takes notifications (its push service's endpoint and keys).
-- the host's own VAPID key is kept in host ('vapid').
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX push_subscriptions_device ON push_subscriptions (device_id);
