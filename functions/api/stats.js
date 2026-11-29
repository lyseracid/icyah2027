// Aggregated analytics for the private dashboard at /analytics.
// Served only on icyah.org / www.icyah.org, to requests carrying the private dashboard key.
import { ensureSchema } from './collect.js';

const HOSTS = new Set(['icyah.org', 'www.icyah.org']);
// SHA-256 hashes of the private dashboard keys (the keys themselves are not stored here).
const KEY_HASHES = new Set(['418bd541f2c8758649ff341a41155948a03cd53418ff53105e34184bb5535693']);

async function keyOk(key) {
  if (!key || key.length < 20 || key.length > 100) return false;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return KEY_HASHES.has(hex);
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
  if (!(await keyOk(request.headers.get('X-Analytics-Key')))) return json({ error: 'unauthorised' }, 401);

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
    kpi: kpi[0], prev: prev[0], daily, sections, clicks, regs, dls, outs, refs, srcs,
    countries, devices, browsers, oses, hours, avgScroll: scroll[0] && scroll[0].avg, recent,
  });
}
