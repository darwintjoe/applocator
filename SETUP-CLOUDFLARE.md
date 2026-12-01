# POS Coverage — Cloudflare Setup Guide
## 5 steps, ~10 minutes, zero ongoing cost for most scales

---

## Architecture

```
POS App (App 2)     ── POST /ping    ──►  Cloudflare Worker  ──► D1 SQLite
PWA Tester (App 3)  ── POST /ping    ──►  Cloudflare Worker  ──► D1 SQLite
Dashboard (App 1)   ── GET /stats        Cloudflare Worker  ◄── D1 SQLite
                       GET /devices  ──►
```

No Railway. No Express. No MongoDB. Nothing to host yourself.

---

## Step 1 — Create a Cloudflare Account

1. Go to https://cloudflare.com → Sign Up (free)
2. You don't need to add a domain — Workers work on `*.workers.dev` for free

---

## Step 2 — Install Wrangler CLI

```bash
npm install -g wrangler
wrangler login
# Opens browser to authorize — click Allow
```

---

## Step 3 — Create the D1 Database

```bash
# Create the database
wrangler d1 create pos-coverage

# OUTPUT will show something like:
# ✅ Successfully created DB 'pos-coverage'
# database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"

To access your new D1 Database in your Worker, add the following snippet to your configuration file:
[[d1_databases]]
binding = "pos_coverage"
database_name = "pos-coverage"
database_id = "387dba40-5e6a-41b7-9d40-c2184fbfecf7"

#
# COPY that database_id and paste it into wrangler.toml
```

Open `wrangler.toml` and replace `PASTE-YOUR-D1-DATABASE-ID-HERE` with your actual ID:
```toml
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

Then create the table:
```bash
wrangler d1 execute pos-coverage --file=./schema.sql
```

Verify it worked:
```bash
wrangler d1 execute pos-coverage --command="SELECT * FROM devices LIMIT 5"
# Should return: 0 rows (empty table, that's correct)
```

---

## Step 4 — Set Secret Keys

These are your API keys — never commit them to git.
Use any long random string for each.

```bash
# Key for POS devices (App 2 / App 3)
wrangler secret put DEVICE_KEY
applocatordevice123
# Prompt: Enter a secret value → type your key → Enter

# Key for the dashboard (App 1)
wrangler secret put DASHBOARD_KEY
applocatordashboard123
# Prompt: Enter a secret value → type your key → Enter

# Read-only key for the licensing server (GET /last-seen only)
wrangler secret put LICENSE_READ_KEY
# Prompt: Enter a secret value → type your key → Enter
# Use a different value than DEVICE_KEY / DASHBOARD_KEY — this one only reads
# timestamps and cannot register, ping, or access the dashboard.
```

Generate strong keys easily:
```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
# Run twice — one for DEVICE_KEY, one for DASHBOARD_KEY
```

---

## Step 5 — Deploy

```bash
wrangler deploy

# OUTPUT:
# ✅ Deployed pos-coverage
# https://pos-coverage.applocator.workers.dev
#
# COPY that URL — you'll need it for all 3 apps
```

Test it:
```bash
curl https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/health
# {"ok":true,"ts":"2026-..."}
```

---

## Step 6 — Configure the Apps

### App 1 — Dashboard
Open `app1-coverage-dashboard.html` → click ⚙ Configure:
- **Worker URL**: `https://pos-coverage.YOUR-SUBDOMAIN.workers.dev`
- **Dashboard API Key**: your `DASHBOARD_KEY`

### App 2 — Embed in your POS app
```javascript
const tracker = new POSTracker({
  workerUrl: 'https://pos-coverage.YOUR-SUBDOMAIN.workers.dev',
  deviceKey:  'your-DEVICE_KEY',
  deviceId:   'POS-STORE-JAKARTA-01',  // unique per device
  storeName:  'Toko Maju Jaya',
});
tracker.start();  // on app open
tracker.stop();   // on app close
```

### App 3 — PWA Tester
Open `app3-pwa-tester.html` on your phone:
- **Worker URL**: `https://pos-coverage.YOUR-SUBDOMAIN.workers.dev`
- **Device API Key**: your `DEVICE_KEY`
- Press **Force Ping Now** to test immediately
- Check App 1 dashboard — your device should appear on the map

---

## Verify End-to-End

```bash
# Send a test ping (replace with your actual values)
curl -X POST https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/ping \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_DEVICE_KEY" \
  -d '{"device_id":"TEST-001","store_name":"Test Store","latitude":-6.2088,"longitude":106.8456}'

# Expected: {"ok":true,"device_id":"TEST-001","ts":"2026-..."}

# Check stats
curl https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/stats \
  -H "x-api-key: YOUR_DASHBOARD_KEY"

# Expected: {"total":1,"online":1,"offline":0,"new_this_month":1}

# Check devices
curl https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/devices \
  -H "x-api-key: YOUR_DASHBOARD_KEY"

# Expected: [{"device_id":"TEST-001","store_name":"Test Store",...}]

# Check last-seen (licensing server, read-only key)
curl "https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/last-seen?device_id=TEST-001" \
  -H "Authorization: Bearer YOUR_LICENSE_READ_KEY"

# Expected: {"device_id":"TEST-001","last_seen":"2026-...","first_seen":"2026-..."}
# last_seen is the stored last_ping value, unchanged. The caller decides staleness.
```

---

## Free Tier Limits & Capacity

| Resource | Free Limit | Your usage (1M devices, 1hr pings, 10hr/day) |
|---|---|---|
| Worker requests | 100K/day | ~833K/day at full scale ⚠ |
| D1 reads | 5M/day | ~5K/day (dashboard) ✅ |
| D1 writes | 100K/day | ~83K/day (pings) ✅ |
| D1 storage | 5 GB | ~120MB for 1M devices ✅ |

**Worker requests** is the only limit you'll hit at scale.
At 100K requests/day free → supports ~10K concurrently active devices on free tier.

**Paid Workers plan: $5/month → 10M requests/day**
→ Supports all 1M devices comfortably. Best value available.

---

## Project File Structure

```
pos-coverage/
├── worker.js          ← Cloudflare Worker (the "server")
├── wrangler.toml      ← Cloudflare config
├── schema.sql         ← D1 database schema (run once)
├── app1-coverage-dashboard.html   ← Marketing map dashboard
├── app2-pos-tracker.js            ← Embed in your POS app
└── app3-pwa-tester.html           ← Standalone tester PWA
```

---

## Phase 1 migration (location source tracking)

Run once on an existing database:

```bash
wrangler d1 execute pos-coverage --file=./migrations/0001_location_source.sql --remote
```

New device columns (additive):
- `loc_source`  TEXT — 'store' | 'gps' | 'ip' | 'unknown' | 'none'
- `loc_updated` TEXT
- `geo_country` TEXT
- `geo_city`    TEXT
- `geo_asn`     INTEGER
- `install_id`  TEXT (unique when not null)
- `archived`    INTEGER NOT NULL DEFAULT 0

Source priority: `store`/`gps` always win; `ip` may only fill or refresh rows whose
`loc_source` is NULL, `ip`, or `unknown`. `OFFLINE_MINUTES = 90`.

`GET /last-seen` contract unchanged (keys `device_id`, `last_seen`, `first_seen`).
`/ping` keeps returning 404 `{error:"Unknown device — register first"}` for unknown devices.

## Phase 2 migration (archive log)

Run once on an existing database:

```bash
wrangler d1 execute pos-coverage --file=./migrations/0002_archive_log.sql --remote
```

Creates the audit trail used by the manual hide/show feature and by the cleanup batches:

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

Re-runnable (`IF NOT EXISTS`). The same statements are also in `schema.sql` for fresh installs.

## Archive / restore a device (dashboard only)

Endpoint: `PATCH /devices/:device_id`

```bash
curl -X PATCH https://pos-coverage.YOUR-SUBDOMAIN.workers.dev/devices/<device_id> \
  -H "Content-Type: application/json" \
  -H "x-api-key: YOUR_DASHBOARD_KEY" \
  -d '{"archived": true}'
```

- Auth: `x-api-key: DASHBOARD_KEY` only. `DEVICE_KEY` is rejected (401) on this route.
- Body: `{"archived": true}` hides the row, `{"archived": false}` restores it.
- 200 → `{"ok":true,"device_id":"<id>","archived":true|false}`
- 400 → `{"error":"archived must be boolean"}`
- 401 → `{"error":"Unauthorized"}`
- 404 → `{"error":"unknown_device"}` (unknown id, or id failing the `[A-Za-z0-9_-]`, max-64 validation)

Archiving is **not** deletion: the row stays in `devices`, still accepts pings, and is fully
reversible. Every archive/restore is upserted into `device_archive_log` (one row per device,
`archived` 1/0, `updated_at` refreshed, `reason` + `batch` recorded).

`GET /devices` now also returns the `archived` column; archived rows are excluded unless
`?include_archived=1`. `GET /stats` gained one extra key `archived` (count of archived rows for
the same app filter); all other stats keys keep their existing values.

### Archive rules and exclusions

Rules evaluated in order for the Phase 2 cleanup:

| Rule | Predicate | Reason string |
|---|---|---|
| `A1` | `loc_source IN ('ip','unknown') AND geo_country IS NOT NULL AND geo_country <> 'ID'` | `ip_wrong_country` |
| `A2` | `loc_source IN ('ip','unknown') AND latitude IS NOT NULL AND (latitude NOT BETWEEN -11 AND 6 OR longitude NOT BETWEEN 95 AND 141)` | `geo_outside_id` |
| `A3` | `ping_count = 1 AND last_ping < datetime('now','-30 days')` | `dead_duplicate` |
| `C8` | explicit test device_id list | `test_artifact` |

Never archived (global exclusions): `install_id IS NOT NULL`, `loc_source IN ('store','gps')`,
`last_ping >= datetime('now','-24 hours')`.

Batching: one `UPDATE devices SET archived = 1 WHERE device_id IN (<=100 ids>)` plus one
`INSERT OR REPLACE INTO device_archive_log (...)` per batch. D1 allows at most 100 bound
parameters per statement, so id lists are chunked to 100. Rows are never deleted.

### Undo a batch

```sql
UPDATE devices SET archived = 0 WHERE device_id IN (<ids of the batch>);
UPDATE device_archive_log SET archived = 0, updated_at = <now ISO> WHERE batch = '<batch id>';
```

### Dashboard

- Dot popup has a **Hide this dot** / **Show again** button (one dot at a time; no bulk action).
- New **Archived** chip next to **Suspect (IP only)**. Active → fetches with
  `?include_archived=1`, shows only `archived = 1` rows, drawn muted (dashed ring, lower opacity).
  Chip label shows the archived count from `GET /stats`.
- App filter, dots/heatmap toggle, 90-minute window, 30-second poll and long-press rename unchanged.

## Updating the Worker Later

```bash
# Edit worker.js, then:
wrangler deploy
# Done. No downtime, instant deploy.
```
