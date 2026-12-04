ALTER TABLE processed_updates
  ADD COLUMN status TEXT NOT NULL DEFAULT 'completed';

-- The previous webhook marked updates as processed before running the long model call.
-- Re-open recent markers so Telegram redeliveries from that window can be handled safely.
UPDATE processed_updates
SET status = 'processing'
WHERE created_at >= datetime('now', '-2 days');
