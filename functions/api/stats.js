// Aggregated analytics for the private dashboard at /analytics.
// Served only on icyah.org / www.icyah.org behind Cloudflare Access; the Access token is verified here as well.
import { ensureSchema } from './collect.js';

const HOSTS = new Set(['icyah.org', 'www.icyah.org']);
const TEAM = 'https://__TEAM__.cloudflareaccess.com';
const AUD = '__AUD__';

let certCache = { at: 0, keys: null };
async function accessKeys() {
  if (certCache.keys && Date.now() - certCache.at < 3600e3) return certCache.keys;
  const res = await fetch(TEAM + '/cdn-cgi/access/certs');
  const { keys } = await res.json();
  certCache = { at: Date.now(), keys };
  return keys;
}
const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
async function verifyAccess(token) {
  if (!token) return null;
  const [h, p, s] = token.split('.');
  if (!s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64u(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64u(p)));
  const jwk = (await accessKeys()).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(s), new TextEncoder().encode(h + '.' + p));
  if (!valid) return null;
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(AUD) || payload.iss !== TEAM || payload.exp * 1000 < Date.now()) return null;
  return payload;
}

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

function istDay(offsetDays) {
  return new Date(Date.now() + 5.5 * 3600e3 - offsetDays * 86400e3).toISOString().slice(0, 10);
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (!HOSTS.has(url.hostname)) return new Response('Not found', { status: 404 });
  let user;
  try { user = await verifyAccess(request.headers.get('Cf-Access-Jwt-Assertion')); } catch (e) { user = null; }
  if (!user) return json({ error: 'unauthorised' }, 401);

  const db = env.DB;
  await ensureSchema(db);
  const range = url.searchParams.get('range') || '30';
  const n = range === 'all' ? 3650 : Math.max(1, Math.min(365, parseInt(range, 10) || 30));
  const from = istDay(n - 1), to = istDay(0);
  const pFrom = istDay(2 * n - 1), pTo = istDay(n);
  // QA visits (opened with ?src=qa) are left out unless ?qa=1
  const qa = url.searchParams.get('qa') === '1' ? '' : " AND src <> 'qa'";
  const W = `day BETWEEN ?1 AND ?2${qa}`;

  const q = (sql, a = from, b = to) => db.prepare(sql).bind(a, b);
  const kpiSql = `SELECT
      COUNT(DISTINCT vid) AS visitors,
      COUNT(DISTINCT pid) AS visits,
      SUM(type='pv') AS pageviews,
      SUM(type='view') AS sectionViews,
      SUM(type='reg') AS regClicks,
      SUM(type='dl') AS downloads,
      SUM(type='out') AS outbound,
      SUM(type IN ('click','tab','contact')) AS clicks,
      COALESCE(SUM(CASE WHEN type='eng' THEN val END),0) AS engagedSeconds,
      COUNT(DISTINCT CASE WHEN type IN ('view','click','reg','dl','out','contact','tab') OR (type='eng' AND val>=10) THEN pid END) AS engagedVisits
    FROM ev WHERE ${W}`;

  const [kpi, prev, daily, sections, clicks, regs, dls, outs, refs, srcs, countries, devices, browsers, oses, hours, scroll, recent, firstDay] =
    (await db.batch([
      q(kpiSql),
      q(kpiSql, pFrom, pTo),
      q(`SELECT day, COUNT(DISTINCT vid) AS visitors, COUNT(DISTINCT pid) AS visits, SUM(type='pv') AS pageviews,
           SUM(type='reg') AS reg, SUM(type='dl') AS dl FROM ev WHERE ${W} GROUP BY day ORDER BY day`),
      q(`SELECT name, COUNT(*) AS n, COUNT(DISTINCT pid) AS visits FROM ev WHERE ${W} AND type IN ('pv','view') GROUP BY name ORDER BY n DESC`),
      q(`SELECT type, name, COUNT(*) AS n FROM ev WHERE ${W} AND type IN ('click','tab','contact') GROUP BY type, name ORDER BY n DESC LIMIT 25`),
      q(`SELECT name, COUNT(*) AS n FROM ev WHERE ${W} AND type='reg' GROUP BY name ORDER BY n DESC`),
      q(`SELECT name, COUNT(*) AS n, COUNT(DISTINCT vid) AS people FROM ev WHERE ${W} AND type='dl' GROUP BY name ORDER BY n DESC`),
      q(`SELECT name, COUNT(*) AS n FROM ev WHERE ${W} AND type='out' GROUP BY name ORDER BY n DESC LIMIT 15`),
      q(`SELECT CASE WHEN ref='' THEN 'Direct / WhatsApp / apps' ELSE ref END AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY 1 ORDER BY n DESC LIMIT 15`),
      q(`SELECT src AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' AND src<>'' GROUP BY src ORDER BY n DESC LIMIT 15`),
      q(`SELECT country AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY country ORDER BY n DESC LIMIT 15`),
      q(`SELECT device AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY device ORDER BY n DESC`),
      q(`SELECT browser AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY browser ORDER BY n DESC`),
      q(`SELECT os AS name, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY os ORDER BY n DESC`),
      q(`SELECT hr, COUNT(DISTINCT pid) AS n FROM ev WHERE ${W} AND type='pv' GROUP BY hr ORDER BY hr`),
      q(`SELECT ROUND(AVG(val)) AS avg FROM ev WHERE ${W} AND type='scroll'`),
      q(`SELECT ts, type, name, country, device, ref, src FROM ev WHERE ${W} AND type NOT IN ('eng','scroll') ORDER BY id DESC LIMIT 40`),
      db.prepare('SELECT MIN(day) AS d FROM ev'),
    ])).map((r) => r.results);

  return json({
    range: { from, to, days: n, firstData: firstDay[0] && firstDay[0].d },
    viewer: user.email || null,
    kpi: kpi[0], prev: prev[0], daily, sections, clicks, regs, dls, outs, refs, srcs,
    countries, devices, browsers, oses, hours, avgScroll: scroll[0] && scroll[0].avg, recent,
  });
}
