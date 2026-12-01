/**
 * POS Coverage — Cloudflare Worker v4 (Phase 2: manual archive / restore)
 *
 * ENDPOINTS:
 *   POST /register       — first-time handshake, assigns hex device ID
 *   POST /ping           — recurring ping from registered device
 *   GET  /stats          — summary counts, optional ?app_id=, ?include_archived=1
 *   GET  /devices        — all device locations, optional ?app_id=, ?include_archived=1
 *   GET  /apps           — list all known apps with names
 *   PATCH /apps/:app_id  — rename an app
 *   PATCH /devices/:id   — archive / restore a device (DASHBOARD_KEY only)
 *   GET  /last-seen      — single device timestamps, ?device_id= (Bearer LICENSE_READ_KEY)
 *   GET  /health         — no auth
 */

const OFFLINE_MINUTES = 90; // client cadence is 60 min plus activity pings, 30 min slack

export default {
  async fetch(request, env) {
    const url    = new URL(request.url);
    const method = request.method;
    const path   = url.pathname;

    const cors = {
      'Access-Control-Allow-Origin':  '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-api-key, Authorization',
    };
    if (method === 'OPTIONS') return new Response(null, { headers: cors });

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status, headers: { 'Content-Type': 'application/json', ...cors },
      });

    const isDevice    = () => request.headers.get('x-api-key') === env.DEVICE_KEY;
    const isDashboard = () => request.headers.get('x-api-key') === env.DASHBOARD_KEY;
    const isLicenseRead = () => {
      if (!env.LICENSE_READ_KEY) return false;
      const auth = request.headers.get('Authorization') || '';
      return auth.startsWith('Bearer ') && auth.slice(7) === env.LICENSE_READ_KEY;
    };

    if (method === 'POST' && path === '/register') {
      if (!isDevice()) return json({ error: 'Unauthorized' }, 401);
      return handleRegister(request, env, json);
    }
    if (method === 'POST' && path === '/ping') {
      if (!isDevice()) return json({ error: 'Unauthorized' }, 401);
      return handlePing(request, env, json);
    }

    if (method === 'GET' && path === '/stats') {
      if (!isDashboard()) return json({ error: 'Unauthorized' }, 401);
      return handleStats(url, env, json);
    }
    if (method === 'GET' && path === '/devices') {
      if (!isDashboard()) return json({ error: 'Unauthorized' }, 401);
      return handleDevices(url, env, json);
    }
    if (method === 'GET' && path === '/apps') {
      if (!isDashboard()) return json({ error: 'Unauthorized' }, 401);
      return handleGetApps(env, json);
    }
    if (method === 'PATCH' && path.startsWith('/devices/')) {
      // Dashboard-only. DEVICE_KEY must never be accepted here.
      if (isDevice() || !isDashboard()) return json({ error: 'Unauthorized' }, 401);
      const device_id = decodeURIComponent(path.slice('/devices/'.length));
      return handleArchiveDevice(request, device_id, env, json);
    }

    if (method === 'PATCH' && path.startsWith('/apps/')) {
      if (!isDashboard()) return json({ error: 'Unauthorized' }, 401);
      const app_id = decodeURIComponent(path.slice(6));
      return handleRenameApp(request, app_id, env, json);
    }

    if (method === 'GET' && path === '/last-seen') {
      if (!env.LICENSE_READ_KEY) return json({ error: 'not_configured' }, 503);
      if (!isLicenseRead()) return json({ error: 'Unauthorized' }, 401);
      return handleLastSeen(url, env, json);
    }

    if (path === '/health') return json({ ok: true, ts: new Date().toISOString() });

    return json({ error: 'Not found' }, 404);
  }
};

async function handleRegister(request, env, json) {
  let body = {};
  try { body = await request.json(); } catch {}

  const store_name = body.store_name;
  const app_id = body.app_id || 'PWA1';
  const now = new Date().toISOString();

  // install_id: string, <=64 chars after trim; ignore otherwise
  let install_id = null;
  if (typeof body.install_id === 'string') {
    const t = body.install_id.trim();
    if (t !== '' && t.length <= 64) install_id = t;
  }

  await ensureApp(app_id, env, now);

  const loc = resolveLocation(body, request);

  // Reinstall dedupe path
  if (install_id) {
    const existing = await env.DB.prepare(
      `SELECT device_id FROM devices WHERE install_id = ?1`
    ).bind(install_id).first();
    if (existing) {
      await env.DB.prepare(`
        UPDATE devices SET
          store_name  = COALESCE(?2, store_name),
          app_id      = ?3,
          geo_country = COALESCE(?4, geo_country),
          geo_city    = COALESCE(?5, geo_city),
          geo_asn     = COALESCE(?6, geo_asn)
        WHERE install_id = ?1
      `).bind(install_id, store_name || null, app_id,
              loc.country, loc.city, loc.asn).run();
      return json({ ok: true, device_id: existing.device_id, app_id, ts: now });
    }
  }

  // Atomic allocation with RETURNING
  let device_id = null;
  let allocated = false;
  for (let attempt = 0; attempt < 2 && !allocated; attempt++) {
    let allocRow = null;
    try {
      allocRow = await env.DB.prepare(
        `UPDATE counter SET value = value + 1 WHERE id = 1 RETURNING value`
      ).first();
    } catch (e) {
      // fallback: update then select (should not happen on supported wrangler)
      await env.DB.prepare(`UPDATE counter SET value = value + 1 WHERE id = 1`).run();
      allocRow = await env.DB.prepare(`SELECT value FROM counter WHERE id = 1`).first();
    }
    if (!allocRow) {
      return json({ error: 'registration failed' }, 500);
    }
    device_id = allocRow.value.toString(16).toUpperCase().padStart(6, '0');

    const loc_updated = (loc.source === 'none') ? null : now;

    try {
      await env.DB.prepare(`
        INSERT INTO devices
          (device_id, app_id, store_name, latitude, longitude, accuracy,
           first_seen, last_ping, ping_count,
           loc_source, loc_updated, geo_country, geo_city, geo_asn, install_id)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, 0, ?8, ?9, ?10, ?11, ?12, ?13)
      `).bind(
        device_id, app_id, store_name || null,
        loc.latitude, loc.longitude, loc.accuracy, now,
        loc.source, loc_updated, loc.country, loc.city, loc.asn, install_id
      ).run();
      allocated = true;
    } catch (e) {
      // primary-key conflict (or other) -> retry allocation once
      if (attempt === 0) {
        device_id = null;
        continue;
      }
      return json({ error: 'registration failed' }, 500);
    }
  }

  if (!allocated) return json({ error: 'registration failed' }, 500);
  return json({ ok: true, device_id, app_id, ts: now });
}

async function handlePing(request, env, json) {
  let body = {};
  try { body = await request.json(); } catch {
    return json({ error: 'Invalid JSON' }, 400);
  }

  const { device_id, store_name, app_id } = body;
  if (!device_id) return json({ error: 'device_id required' }, 400);

  const now = new Date().toISOString();
  const loc = resolveLocation(body, request);

  const sqlReturning = `
    UPDATE devices SET
      store_name = COALESCE(?2, store_name),
      app_id     = COALESCE(?3, app_id),
      latitude   = CASE WHEN ?8 IN ('store','gps') THEN ?4
                        WHEN ?8 = 'ip' AND (loc_source IS NULL OR loc_source IN ('ip','unknown')) THEN ?4
                        ELSE latitude END,
      longitude  = CASE WHEN ?8 IN ('store','gps') THEN ?5
                        WHEN ?8 = 'ip' AND (loc_source IS NULL OR loc_source IN ('ip','unknown')) THEN ?5
                        ELSE longitude END,
      accuracy   = CASE WHEN ?8 IN ('store','gps') THEN ?6 ELSE accuracy END,
      loc_source = CASE WHEN ?8 IN ('store','gps') THEN ?8
                        WHEN ?8 = 'ip' AND (loc_source IS NULL OR loc_source IN ('ip','unknown')) THEN 'ip'
                        ELSE loc_source END,
      loc_updated = CASE WHEN ?8 IN ('store','gps','ip') THEN ?7 ELSE loc_updated END,
      geo_country = COALESCE(?9, geo_country),
      geo_city    = COALESCE(?10, geo_city),
      geo_asn     = COALESCE(?11, geo_asn),
      last_ping  = ?7,
      ping_count = ping_count + 1
    WHERE device_id = ?1
    RETURNING device_id
  `;

  const sqlNoReturning = sqlReturning.replace(/\n    RETURNING device_id\n/, '\n');

  const binds = [device_id, store_name || null, app_id || null,
                 loc.latitude, loc.longitude, loc.accuracy, now,
                 loc.source, loc.country, loc.city, loc.asn];


  let returned = null;
  try {
    returned = await env.DB.prepare(sqlReturning).bind(...binds).first();
  } catch (e) {

    // fallback: batch update + select
    const upd = env.DB.prepare(sqlNoReturning).bind(...binds);
    const sel = env.DB.prepare(`SELECT device_id FROM devices WHERE device_id = ?1`).bind(device_id);
    const res = await env.DB.batch([upd, sel]);
    returned = (res && res[1] && res[1].results && res[1].results[0]) ? res[1].results[0] : null;
  }

  if (!returned) return json({ error: 'Unknown device — register first' }, 404);

  return json({ ok: true, device_id: returned.device_id, ts: now });
}

async function handleStats(url, env, json) {
  const app_id = url.searchParams.get('app_id') || null;
  const include_archived = url.searchParams.get('include_archived') === '1';
  const now = Date.now();
  const tsOffline = new Date(now - OFFLINE_MINUTES * 60 * 1000).toISOString();
  const ts30d = new Date(now - 30 * 86400000).toISOString();

  const conditions = [];
  if (!include_archived) conditions.push('archived = 0');
  if (app_id) conditions.push('app_id = ?3');
  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

  const params = [tsOffline, ts30d];
  if (app_id) params.push(app_id);

  const result = await env.DB.prepare(`
    SELECT
      COUNT(*)                                           AS total,
      SUM(CASE WHEN last_ping >= ?1 THEN 1 ELSE 0 END)  AS online,
      SUM(CASE WHEN last_ping <  ?1 THEN 1 ELSE 0 END)  AS offline,
      SUM(CASE WHEN first_seen >= ?2 THEN 1 ELSE 0 END) AS new_this_month
    FROM devices ${where}
  `).bind(...params).first();

  // Archived count for the same app filter (independent of the archived-visibility filter)
  const archivedConditions = ['archived = 1'];
  const archivedParams = [];
  if (app_id) { archivedConditions.push('app_id = ?1'); archivedParams.push(app_id); }
  const archivedResult = await env.DB.prepare(`
    SELECT COUNT(*) AS archived FROM devices
    WHERE ${archivedConditions.join(' AND ')}
  `).bind(...archivedParams).first();

  return json({
    total:          result.total          || 0,
    online:         result.online         || 0,
    offline:        result.offline        || 0,
    new_this_month: result.new_this_month || 0,
    archived:       archivedResult.archived || 0,
  });
}

async function handleDevices(url, env, json) {
  const app_id = url.searchParams.get('app_id') || null;
  const include_archived = url.searchParams.get('include_archived') === '1';
  const now = Date.now();
  const tsOffline = new Date(now - OFFLINE_MINUTES * 60 * 1000).toISOString();
  const ts30d = new Date(now - 30 * 86400000).toISOString();
  const ts60d = new Date(now - 60 * 86400000).toISOString();

  const conditions = ['latitude IS NOT NULL'];
  if (!include_archived) conditions.push('archived = 0');
  if (app_id) conditions.push('app_id = ?4');
  const where = 'WHERE ' + conditions.join(' AND ');

  const params = [tsOffline, ts30d, ts60d];
  if (app_id) params.push(app_id);

  const { results } = await env.DB.prepare(`
    SELECT
      device_id, app_id, store_name, latitude, longitude, accuracy,
      last_ping, first_seen, loc_source, geo_country, geo_city, geo_asn,
      ping_count, install_id, loc_updated, archived,
      CASE
        WHEN last_ping >= ?1 THEN 'online'
        WHEN last_ping >= ?2 THEN 'active'
        WHEN last_ping >= ?3 THEN 'risk'
        ELSE 'churned'
      END AS status
    FROM devices
    ${where}
    ORDER BY last_ping DESC
    LIMIT 5000
  `).bind(...params).all();

  return json(results || []);
}

async function handleLastSeen(url, env, json) {
  const device_id = url.searchParams.get('device_id');
  if (!device_id) return json({ error: 'device_id required' }, 400);
  if (device_id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(device_id)) {
    return json({ error: 'invalid device_id' }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT device_id, last_ping, first_seen FROM devices WHERE device_id = ?1`
  ).bind(device_id).first();
  if (!row) return json({ error: 'unknown_device' }, 404);

  return json({
    device_id:  row.device_id,
    last_seen:  row.last_ping,
    first_seen: row.first_seen,
  });
}

async function handleGetApps(env, json) {
  const { results } = await env.DB.prepare(`
    SELECT app_id, app_name, created,
      (SELECT COUNT(*) FROM devices d WHERE d.app_id = apps.app_id) AS device_count
    FROM apps
    ORDER BY created ASC
  `).all();
  return json(results || []);
}

async function handleRenameApp(request, app_id, env, json) {
  let body = {};
  try { body = await request.json(); } catch {}
  const { app_name } = body;
  if (!app_name || !app_name.trim()) return json({ error: 'app_name required' }, 400);

  await env.DB.prepare(`UPDATE apps SET app_name = ?1 WHERE app_id = ?2`)
    .bind(app_name.trim(), app_id).run();

  return json({ ok: true, app_id, app_name: app_name.trim() });
}

// Archive / restore one device. Dashboard key only (enforced by caller).
// Rows are never deleted — archived = 1 only.
async function handleArchiveDevice(request, device_id, env, json) {
  // Same validation as handleLastSeen: max 64 chars, [A-Za-z0-9_-]
  if (!device_id || device_id.length > 64 || !/^[A-Za-z0-9_-]+$/.test(device_id)) {
    return json({ error: 'unknown_device' }, 404);
  }

  let body = {};
  try { body = await request.json(); } catch { return json({ error: 'archived must be boolean' }, 400); }
  if (!body || typeof body.archived !== 'boolean') {
    return json({ error: 'archived must be boolean' }, 400);
  }
  const archived = body.archived ? 1 : 0;

  const row = await env.DB.prepare(
    `SELECT device_id FROM devices WHERE device_id = ?1`
  ).bind(device_id).first();
  if (!row) return json({ error: 'unknown_device' }, 404);

  const now = new Date().toISOString();

  await env.DB.batch([
    env.DB.prepare(`UPDATE devices SET archived = ?2 WHERE device_id = ?1`)
      .bind(device_id, archived),
    env.DB.prepare(`
      INSERT INTO device_archive_log (device_id, archived, reason, batch, archived_at, updated_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)
      ON CONFLICT(device_id) DO UPDATE SET
        archived   = ?2,
        updated_at = ?6
    `).bind(device_id, archived, 'manual_' + (archived ? 'archive' : 'restore'), 'manual', now, now),
  ]);

  return json({ ok: true, device_id, archived: !!archived });
}

async function ensureApp(app_id, env, now) {
  await env.DB.prepare(`
    INSERT OR IGNORE INTO apps (app_id, app_name, created)
    VALUES (?1, ?1, ?2)
  `).bind(app_id, now).run();
}

// Helpers
function toNum(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function inRangeLat(n) { return n >= -90 && n <= 90; }
function inRangeLng(n) { return n >= -180 && n <= 180; }

function resolveLocation(body, request) {
  const cf = request.cf || {};
  const country = cf.country || request.headers.get('CF-IPCountry') || null;
  const city = cf.city || null;
  const asnRaw = cf.asn;
  const asn = (asnRaw === null || asnRaw === undefined) ? null : (Number.isFinite(Number(asnRaw)) ? Number(asnRaw) : null);

  const src = (typeof body.source === 'string') ? body.source.toLowerCase() : body.source;

  const lat = toNum(body.latitude);
  const lng = toNum(body.longitude);
  const latOk = lat !== null && inRangeLat(lat);
  const lngOk = lng !== null && inRangeLng(lng);
  const hasCoords = latOk && lngOk;

  const acc = toNum(body.accuracy);

  let source;
  let latitude;
  let longitude;
  let accuracy;

  if (src === 'store' && hasCoords) {
    source = 'store';
    latitude = lat; longitude = lng; accuracy = acc;
  } else if (src !== 'ip' && hasCoords) {
    // gps (explicit 'gps' or any other source with coordinates)
    source = 'gps';
    latitude = lat; longitude = lng; accuracy = acc;
  } else {
    // IP fallback (also when client explicitly says 'ip', body coords are ignored)
    const cfLat = toNum(cf.latitude);
    const cfLng = toNum(cf.longitude);
    if (cfLat !== null && cfLng !== null && inRangeLat(cfLat) && inRangeLng(cfLng)) {
      source = 'ip';
      latitude = parseFloat(cf.latitude);
      longitude = parseFloat(cf.longitude);
      accuracy = null;
    } else {
      source = 'none';
      latitude = null;
      longitude = null;
      accuracy = null;
    }
  }

  return { latitude, longitude, accuracy, source, country, city, asn };
}
