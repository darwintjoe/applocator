-- Phase 2: device archive log (audit trail + undo path)
-- One row per device. Upserted on archive (archived = 1) and on restore (archived = 0).
-- Safe to re-run: IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS device_archive_log (
  device_id  TEXT PRIMARY KEY,
  archived   INTEGER NOT NULL DEFAULT 1,
  reason     TEXT,
  batch      TEXT,
  archived_at TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archive_batch ON device_archive_log (batch);
