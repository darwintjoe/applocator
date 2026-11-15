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

## Files
- `worker.js` — Cloudflare Worker
- `schema.sql` — D1 schema (fresh installs)
- `migrations/0001_location_source.sql` — additive migration
- `maps.html` — dashboard
- `pinger.js` — embeddable tracker
- `tester.html` — standalone tester PWA
