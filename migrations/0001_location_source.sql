-- Phase 1: location source tracking (additive, one-shot)
ALTER TABLE devices ADD COLUMN loc_source  TEXT;        -- 'store' | 'gps' | 'ip' | 'unknown' | 'none'
ALTER TABLE devices ADD COLUMN loc_updated TEXT;
ALTER TABLE devices ADD COLUMN geo_country TEXT;
ALTER TABLE devices ADD COLUMN geo_city    TEXT;
ALTER TABLE devices ADD COLUMN geo_asn     INTEGER;
ALTER TABLE devices ADD COLUMN install_id  TEXT;
ALTER TABLE devices ADD COLUMN archived    INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_install_id ON devices (install_id) WHERE install_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_geo_country ON devices (geo_country);
