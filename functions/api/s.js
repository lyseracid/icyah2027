// Receives events from /t.js (endpoint /api/s) and stores them in the D1 database bound as DB.
// No IP address or user agent is stored; visitors are counted with a daily, salted, one-way hash.

const TYPES = new Set(['pv', 'view', 'click', 'reg', 'dl', 'out', 'contact', 'tab', 'eng', 'scroll']);
const HOSTS = new Set(['icyah.org', 'www.icyah.org']);
const BOT = /bot|crawl|spider|slurp|headless|preview|facebookexternalhit|whatsapp|telegram|lighthouse|pingdom|monitor|curl|wget|python|java\//i;

let ready = null;
export function ensureSchema(db) {
  if (!ready) {
    ready = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS ev (
        id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, day TEXT NOT NULL, hr INTEGER, type TEXT NOT NULL, name TEXT,
        vid TEXT, pid TEXT, ref TEXT, src TEXT, country TEXT, device TEXT, browser TEXT, os TEXT, val INTEGER)`),
      db.prepare('CREATE INDEX IF NOT EXISTS ev_day ON ev(day, type)'),
      db.prepare('CREATE INDEX IF NOT EXISTS ev_pid ON ev(pid)'),
      db.prepare('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)'),
    ]).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function salt(db) {
  const row = await db.prepare("SELECT v FROM meta WHERE k='salt'").first();
  if (row) return row.v;
  const s = crypto.randomUUID() + crypto.randomUUID();
  await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('salt', ?)").bind(s).run();
  return (await db.prepare("SELECT v FROM meta WHERE k='salt'").first()).v;
}

async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 10).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function parseUA(ua, width) {
  let device = /iPad|Tablet/i.test(ua) ? 'Tablet' : /Mobi|Android|iPhone/i.test(ua) ? 'Mobile' : 'Desktop';
  if (device === 'Desktop' && width && width < 760) device = 'Mobile';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other';
  const os = /Windows/.test(ua) ? 'Windows' : /iPhone|iPad|iOS/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : 'Other';
  return { device, browser, os };
}

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, n);

export async function onRequestPost({ request, env }) {
  const ok = new Response(null, { status: 204 });
  try {
    const url = new URL(request.url);
    if (!HOSTS.has(url.hostname)) return ok;
    const origin = request.headers.get('Origin') || request.headers.get('Referer') || '';
    try { if (origin && !HOSTS.has(new URL(origin).hostname)) return ok; } catch (e) { return ok; }
    const ua = request.headers.get('User-Agent') || '';
    if (!ua || BOT.test(ua)) return ok;
    const text = await request.text();
    if (text.length > 20000) return ok;
    const body = JSON.parse(text);
    const events = Array.isArray(body.e) ? body.e.slice(0, 25) : [];
    if (!events.length) return ok;

    const db = env.DB;
    await ensureSchema(db);
    const now = Date.now();
    const ist = new Date(now + 5.5 * 3600 * 1000); // conference time zone (IST)
    const day = ist.toISOString().slice(0, 10);
    const hr = ist.getUTCHours();
    const ip = request.headers.get('CF-Connecting-IP') || '';
    const vid = await sha((await salt(db)) + '|' + day + '|' + ip + '|' + ua);
    const { device, browser, os } = parseUA(ua, Number(body.w) || 0);
    const country = clean(request.cf && request.cf.country, 4) || 'XX';
    const pid = clean(body.pid, 40);
    const ref = clean(body.ref, 80).replace(/^www\./, '');
    const src = clean(body.src, 40).toLowerCase();

    const stmt = db.prepare(`INSERT INTO ev (ts, day, hr, type, name, vid, pid, ref, src, country, device, browser, os, val)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const rows = [];
    for (const e of events) {
      if (!e || !TYPES.has(e.t)) continue;
      let v = Math.max(0, Math.min(Number(e.v) || 0, e.t === 'eng' ? 1800 : 100));
      rows.push(stmt.bind(now, day, hr, e.t, clean(e.n, 90), vid, pid, ref, src, country, device, browser, os, v));
    }
    if (rows.length) await db.batch(rows);
  } catch (e) {
    // never break the website because of analytics
  }
  return ok;
}

export function onRequestGet() {
  return new Response('Method not allowed', { status: 405 });
}
