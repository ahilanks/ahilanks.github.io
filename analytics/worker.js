/* Site analytics — a Cloudflare Worker + D1 database.
 *
 *   POST /hit    beacon from a.js on every page (a view, then its time/scroll as it ends)
 *   GET  /stats  aggregates for stats.html — only with  Authorization: Bearer <STATS_TOKEN>
 *
 * Privacy: no cookies, and no raw IP is stored. A visitor is SHA-256(SALT + IP + user agent),
 * cut to 16 hex chars, so the same person counts once but the IP can't be read back.
 * Location, network and device come from Cloudflare's request metadata / the user agent.
 *
 * Secrets (wrangler secret put): SALT, STATS_TOKEN.  Var: ORIGINS (comma-separated).
 */

const BOTS = /bot|crawl|spider|slurp|headless|preview|fetch|monitor|lighthouse|pingdom|python|curl|wget|httpclient|facebookexternalhit|embedly|whatsapp|telegram|discord|skype/i

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const origin = req.headers.get('Origin') || ''
    const allowed = (env.ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
    const okOrigin = allowed.includes(origin)
    const cors = okOrigin
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', Vary: 'Origin' }
      : {}
    if (req.method === 'OPTIONS') return new Response(null, { status: okOrigin ? 204 : 403, headers: cors })

    try {
      if (url.pathname === '/hit' && req.method === 'POST') {
        if (!okOrigin) return new Response(null, { status: 403 })
        await hit(req, env)
        return new Response(null, { status: 204, headers: cors })
      }
      if (url.pathname === '/stats' && req.method === 'GET') {
        const auth = req.headers.get('Authorization') || ''
        if (!env.STATS_TOKEN || auth !== 'Bearer ' + env.STATS_TOKEN) return json({ error: 'unauthorized' }, 401, cors)
        return json(await stats(env, url.searchParams), 200, cors)
      }
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500, cors)
    }
    return new Response('Not found', { status: 404 })
  },
}

function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } })
}

const clip = (s, n) => (typeof s === 'string' ? s.slice(0, n) : null)

async function hit(req, env) {
  const ua = req.headers.get('User-Agent') || ''
  if (!ua || BOTS.test(ua)) return
  let b
  try { b = JSON.parse(await req.text()) } catch { return }
  if (!b || typeof b.id !== 'string' || !/^[a-z0-9]{8,32}$/i.test(b.id)) return

  if (b.t === 'e') { // engagement update for a view already recorded
    const dur = Math.max(0, Math.min(6 * 3600, Math.round(+b.d || 0)))
    const sc = Math.max(0, Math.min(100, Math.round(+b.sc || 0)))
    await env.DB.prepare('UPDATE views SET dur = MAX(dur, ?), scroll = MAX(scroll, ?) WHERE id = ?').bind(dur, sc, b.id).run()
    return
  }
  if (b.t !== 'v') return
  const path = clip(b.p, 300)
  if (!path || path[0] !== '/') return
  const ip = req.headers.get('CF-Connecting-IP') || ''
  const visitor = (await sha256((env.SALT || '') + '|' + ip + '|' + ua)).slice(0, 16)
  const cf = req.cf || {}
  let ref = null
  try {
    if (b.r) { const h = new URL(b.r).hostname.replace(/^www\./, ''); if (h && h !== new URL(req.headers.get('Origin')).hostname) ref = h }
  } catch {}
  const d = device(ua)
  await env.DB.prepare(
    'INSERT OR IGNORE INTO views (id, ts, path, title, ref, visitor, session, country, region, city, network, device, browser, os, width) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(
    b.id, Date.now(), path, clip(b.ti, 200), ref, visitor, clip(b.s, 32),
    cf.country || null, cf.region || null, cf.city || null, clip(cf.asOrganization, 80) || null,
    d.device, d.browser, d.os, Number.isFinite(+b.w) ? Math.round(+b.w) : null
  ).run()
}

async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('')
}

function device(ua) {
  const tablet = /iPad|Tablet|Android(?!.*Mobile)/i.test(ua)
  const mobile = !tablet && /Mobi|iPhone|Android/i.test(ua)
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other'
  const os = /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Other'
  return { device: tablet ? 'Tablet' : mobile ? 'Mobile' : 'Desktop', browser, os }
}

/* ------------------------------------------------------------------ aggregates */
async function stats(env, q) {
  const days = Math.max(0, Math.min(3650, parseInt(q.get('days') || '7', 10) || 0)) // 0 = all time
  const off = Math.max(-840, Math.min(840, parseInt(q.get('tz') || '0', 10) || 0))  // minutes east of UTC
  const now = Date.now()
  const span = days * 86400000
  const from = days ? now - span : 0
  const prevFrom = days ? now - 2 * span : 0
  const db = env.DB
  const all = (sql, ...a) => db.prepare(sql).bind(...a).all().then((r) => r.results)
  const one = (sql, ...a) => db.prepare(sql).bind(...a).first()

  const totalsSql = `SELECT COUNT(*) views, COUNT(DISTINCT visitor) visitors, COUNT(DISTINCT session) sessions,
      AVG(CASE WHEN dur > 0 THEN dur END) avgDur, AVG(CASE WHEN scroll > 0 THEN scroll END) avgScroll
    FROM views WHERE ts >= ? AND ts < ?`
  const bounceSql = `SELECT AVG(n = 1) bounce FROM (SELECT COUNT(*) n FROM views WHERE ts >= ? AND ts < ? AND session IS NOT NULL GROUP BY session)`
  const [totals, bounce, prev, prevBounce] = await Promise.all([
    one(totalsSql, from, now + 1), one(bounceSql, from, now + 1),
    days ? one(totalsSql, prevFrom, from) : null, days ? one(bounceSql, prevFrom, from) : null,
  ])

  // the chart: hours for a day, days otherwise
  const hourly = days === 1
  const fmt = hourly ? '%Y-%m-%d %H:00' : '%Y-%m-%d'
  const bucket = `strftime('${fmt}', (ts / 1000) + ${off * 60}, 'unixepoch')`
  const group = (col, extra = '') => all(
    `SELECT ${col} k, COUNT(*) views, COUNT(DISTINCT visitor) visitors ${extra} FROM views WHERE ts >= ? GROUP BY k ORDER BY visitors DESC, views DESC LIMIT 40`, from)

  const [series, pages, refs, countries, cities, devices, browsers, oses, networks, recent, live] = await Promise.all([
    all(`SELECT ${bucket} k, COUNT(*) views, COUNT(DISTINCT visitor) visitors FROM views WHERE ts >= ? GROUP BY k ORDER BY k`, from),
    all(`SELECT path k, MAX(title) title, COUNT(*) views, COUNT(DISTINCT visitor) visitors,
           AVG(CASE WHEN dur > 0 THEN dur END) avgDur, AVG(CASE WHEN scroll > 0 THEN scroll END) avgScroll
         FROM views WHERE ts >= ? GROUP BY path ORDER BY visitors DESC, views DESC LIMIT 60`, from),
    group(`COALESCE(ref, '(direct)')`),
    group('country'),
    group(`COALESCE(city, '?') || ', ' || COALESCE(country, '?')`),
    group('device'), group('browser'), group('os'), group('network'),
    all(`SELECT ts, path, title, ref, visitor, city, region, country, network, device, browser, os, dur, scroll FROM views WHERE ts >= ? ORDER BY ts DESC LIMIT 100`, from),
    one(`SELECT COUNT(DISTINCT visitor) n FROM views WHERE ts >= ?`, now - 5 * 60000),
  ])

  // returning visitors: seen in this range and also before it
  const returning = await one(
    `SELECT COUNT(*) n FROM (SELECT DISTINCT visitor FROM views WHERE ts >= ?) cur WHERE EXISTS (SELECT 1 FROM views o WHERE o.visitor = cur.visitor AND o.ts < ?)`, from, from)

  return {
    days, hourly, generated: now,
    totals: { ...totals, bounce: bounce && bounce.bounce, returning: returning ? returning.n : 0, live: live ? live.n : 0 },
    prev: prev ? { ...prev, bounce: prevBounce && prevBounce.bounce } : null,
    series, pages, refs, countries, cities, devices, browsers, oses, networks, recent,
  }
}
