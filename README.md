# applocator
App Locator

Living map of a POS fleet: devices ping a Cloudflare Worker, D1 stores locations, dashboard renders coverage.

## Phase 1 — location source tracking

- Schema is additive. Run the migration once:
  `wrangler d1 execute pos-coverage --file=./migrations/0001_location_source.sql --remote`
- New device columns: `loc_source` ('store'|'gps'|'ip'|'unknown'|'none'), `loc_updated`, `geo_country`, `geo_city`, `geo_asn`, `install_id`, `archived`.
- Location source priority: `store`/`gps` always win; `ip` may only fill or refresh a row whose `loc_source` is NULL, `ip`, or `unknown`; an existing `store`/`gps` pin is never moved by IP geo.
- IP geolocation never overwrites good coordinates.
- Duplicate device rows are prevented via a unique index on `install_id` (reinstall dedupe path).
- `OFFLINE_MINUTES = 90` (client cadence 60 min + activity pings, 30 min slack).
- `/ping` returns HTTP 404 `{error:"Unknown device — register first"}` for an unknown device; clients use this to self-heal by re-registering.
- `GET /last-seen` is unchanged: response keys exactly `device_id`, `last_seen`, `first_seen`; 503 not_configured, 401 Unauthorized, 404 unknown_device, 400 bad input.
- No cron, scheduled handler, row deletion, or IP address storage.

## Phase 2 — manual archive / restore + data cleanup

Archiving is **not** deletion. An archived row stays in `devices`, still accepts pings, and can be
restored at any time. `archived = 1` only hides a device from the default map view.

### `PATCH /devices/:device_id`

Dashboard-only route (`DASHBOARD_KEY` in the `x-api-key` header). `DEVICE_KEY` is explicitly
rejected — a device key can never archive or restore anything.

```bash
curl -X PATCH https://pos-coverage.applocator.workers.dev/devices/<device_id> \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_DASHBOARD_KEY" \
  -d '{"archived": true}'
```

| Field | Type | Notes |
|---|---|---|
| `archived` | boolean (required) | `true` hides the row, `false` restores it |

Responses:

- `200` `{"ok":true,"device_id":"<id>","archived":true|false}`
- `400` `{"error":"archived must be boolean"}` — body missing or `archived` not a boolean
- `401` `{"error":"Unauthorized"}` — missing/wrong key, or `DEVICE_KEY` was used
- `404` `{"error":"unknown_device"}` — no such device, or invalid `device_id`
  (max 64 chars, charset `[A-Za-z0-9_-]`, same validation as `/last-seen`)

Every archive/restore writes an audit row to `device_archive_log` (see below). A ping from an
archived device still returns `200` and **does not** clear the archived flag.

### `GET /devices` and `GET /stats` changes

- `GET /devices` now returns the `archived` column (0/1) so the dashboard can badge hidden rows.
  Default behaviour is unchanged: archived rows are excluded unless `?include_archived=1`.
- `GET /stats` gained one extra key, `archived` = count of archived rows for the same app filter.
  All pre-existing keys (`total`, `online`, `offline`, `new_this_month`) keep their exact values.

### `device_archive_log` table (migration `0002`)

```sql
CREATE TABLE IF NOT EXISTS device_archive_log (
  device_id  TEXT PRIMARY KEY,
  archived   INTEGER NOT NULL DEFAULT 1,
  reason     TEXT,
  batch      TEXT,
  archived_at TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_archive_batch ON device_archive_log (batch);
```

Run it once on an existing database:

```bash
wrangler d1 execute pos-coverage --file=./migrations/0002_archive_log.sql --remote
```

The same statements live in `schema.sql` for fresh installs. Re-runnable (`IF NOT EXISTS`).

Semantics: one row per device, upserted on archive and on restore (`archived` 1/0, `updated_at`
refreshed). `reason` records why the row was archived (`geo_outside_id`, `dead_duplicate`,
`test_artifact`, `manual_archive`, …) and `batch` records the cleanup batch id, so any decision
can be explained and undone.

### Archive rules used by the Phase 2 cleanup

Evaluated in this order, each with the global exclusions applied:

| Rule | SQL predicate | Meaning |
|---|---|---|
| `A1` `ip_wrong_country` | `loc_source IN ('ip','unknown') AND geo_country IS NOT NULL AND geo_country <> 'ID'` | IP/unknown pin geolocated outside Indonesia |
| `A2` `geo_outside_id` | `loc_source IN ('ip','unknown') AND latitude IS NOT NULL AND (latitude NOT BETWEEN -11 AND 6 OR longitude NOT BETWEEN 95 AND 141)` | coordinates outside the Indonesia bounding box |
| `A3` `dead_duplicate` | `ping_count = 1 AND last_ping < datetime('now','-30 days')` | single-ping dead row, duplicate of a still-live device |
| `C8` `test_artifact` | explicit device_id list | leftover test rows |

Global exclusions (never archived):

- `install_id IS NOT NULL` — real current installs
- `loc_source IN ('store','gps')` — real merchant/GPS pins
- `last_ping >= datetime('now','-24 hours')` — live devices

Rows were archived in batches of at most 100 ids (D1 bound-parameter limit), one
`UPDATE devices SET archived = 1 WHERE device_id IN (...)` plus one `INSERT OR REPLACE` into
`device_archive_log` per batch. No row was ever deleted.

### Undo pattern

Reverse any batch with:

```sql
UPDATE devices SET archived = 0 WHERE device_id IN (<device ids of the batch>);
UPDATE device_archive_log SET archived = 0, updated_at = <now ISO> WHERE batch = '<batch id>';
```

The exact per-batch device_id lists are recorded in the Phase 2 cleanup report and in
`device_archive_log.batch`.

### Dashboard changes

- Dot popup gained a **Hide this dot** / **Show again** button. It calls
  `PATCH /devices/<device_id>` with the dashboard key, then refreshes the list and closes the popup.
- New **Archived** chip next to **Suspect (IP only)**. When active the dashboard fetches with
  `?include_archived=1`, shows only rows with `archived = 1`, and draws them muted (dashed ring,
  lower opacity) so they are never confused with live dots. The chip label shows the archived
  count from `GET /stats`.
- App filter, dots/heatmap toggle, 90-minute offline window, 30-second poll and long-press app
  rename are unchanged. The Suspect filter still works on the non-archived view.
- No bulk archive button — one dot at a time is intentional.

## Files
- `worker.js` — Cloudflare Worker
- `schema.sql` — D1 schema (fresh installs)
- `migrations/0001_location_source.sql` — additive migration (Phase 1)
- `migrations/0002_archive_log.sql` — archive log migration (Phase 2)
- `maps.html` — dashboard
- `pinger.js` — embeddable tracker
- `tester.html` — standalone tester PWA
