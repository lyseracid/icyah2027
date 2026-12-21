// ICYAH 2027 participant system: registration records, venue check-in, e-mail verification,
// post-conference assessment and e-certificates. Data lives in the D1 database bound as DB.
//
// Who can do what
//   Participants  /certificate/  verify e-mail by one-time code -> (if they attended) post-test -> certificate
//   Volunteers    /checkin/      scan badge QR or search, mark attendance, add spot registrations   (volunteer key)
//   Organisers    /admin/        import registrations, edit records, settings, questions, exports   (admin key)
//   Anyone        /verify/       check that a certificate number is genuine
//
// Keys are never stored here, only their SHA-256 hashes.

const HOSTS = new Set(['icyah.org', 'www.icyah.org']);
const ADMIN_KEYS = new Set(['58800cdb1b4c8c13a3e767958155fd9935c0cffeff84ab0e6454798f097e373a']);
const VOLUNTEER_KEYS = new Set(['4b3b69cebd4ac299e2c34463f554858b1c38edc4836253760ca0062131445c0f']);

const COOKIE = 'icyah_cs';
const OTP_TTL = 10 * 60e3;          // a code is valid for 10 minutes
const OTP_MAX_TRIES = 5;            // wrong guesses allowed per code
const OTP_MAX_SENDS = 5;            // codes per e-mail per hour
const IP_MAX_SENDS = 20;            // codes per IP address per hour
const SESSION_TTL = 12 * 3600e3;

const DEFAULTS = {
  portalOpen: false,                      // organisers can open the portal early (for testing) or close it
  openAt: '2027-01-09T15:00:00+05:30',    // portal opens automatically at this time
  closeAt: '',                            // optional closing time
  attendanceDays: ['2027-01-08', '2027-01-09'],
  minDays: 1,                             // conference days a participant must have checked in on
  passMark: 0,                            // % of scored questions needed; 0 = any complete submission
  maxAttempts: 3,
  questions: [],                          // the post-test; set from /admin/
  intro: '',
  eventTitle: '2nd International Conference on Youth & Adolescent Health (ICYAH 2027)',
  eventDates: '8–9 January 2027',
};

// ---------------------------------------------------------------- helpers
const enc = new TextEncoder();
async function sha256(s) {
  const b = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function rand(n, alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789') {
  const a = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const x of a) s += alphabet[x % alphabet.length];
  return s;
}
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
});
const err = (message, status = 400, extra = {}) => json({ error: message, ...extra }, status);
const clean = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const normEmail = (e) => clean(e, 200).toLowerCase();
const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const normPhone = (p) => String(p ?? '').replace(/\D/g, '').slice(-10);
const now = () => Date.now();
const istDay = (t = now()) => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10);

function niceName(n) {
  n = clean(n, 120);
  if (n && (n === n.toUpperCase() || n === n.toLowerCase())) {
    n = n.toLowerCase().replace(/(^|[\s.'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
  }
  return n;
}
function maskEmail(e) {
  const [u, d] = String(e).split('@');
  if (!d) return '';
  return (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '*'.repeat(Math.min(6, u.length - 2))) + '@' + d;
}
const maskPhone = (p) => (p ? '••••••' + String(p).slice(-4) : '');

async function readJson(request, max = 2e6) {
  const t = await request.text();
  if (t.length > max) throw new Error('too large');
  return t ? JSON.parse(t) : {};
}

// ---------------------------------------------------------------- schema
let ready = null;
function ensureSchema(db) {
  if (!ready) {
    ready = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS pt_people (
        id INTEGER PRIMARY KEY, reg_id TEXT UNIQUE NOT NULL, token TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, phone TEXT, category TEXT, role TEXT DEFAULT 'Delegate',
        institution TEXT, source TEXT, extra TEXT, active INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER)`),
      db.prepare('CREATE INDEX IF NOT EXISTS pt_people_phone ON pt_people(phone)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS pt_checkins (
        id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, day TEXT NOT NULL, ts INTEGER, by TEXT, UNIQUE(pid, day))`),
      db.prepare(`CREATE TABLE IF NOT EXISTS pt_otp (
        email TEXT PRIMARY KEY, code_hash TEXT, expires INTEGER, tries INTEGER DEFAULT 0, sends INTEGER DEFAULT 0, window INTEGER)`),
      db.prepare('CREATE TABLE IF NOT EXISTS pt_rate (k TEXT PRIMARY KEY, n INTEGER, window INTEGER)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pt_sessions (hash TEXT PRIMARY KEY, pid INTEGER, expires INTEGER)'),
      db.prepare(`CREATE TABLE IF NOT EXISTS pt_tests (
        id INTEGER PRIMARY KEY, pid INTEGER NOT NULL, ts INTEGER, answers TEXT, score INTEGER, total INTEGER, passed INTEGER)`),
      db.prepare('CREATE INDEX IF NOT EXISTS pt_tests_pid ON pt_tests(pid)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pt_certs (cert_no TEXT PRIMARY KEY, pid INTEGER UNIQUE NOT NULL, issued_at INTEGER, downloads INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pt_cfg (k TEXT PRIMARY KEY, v TEXT)'),
      db.prepare('CREATE TABLE IF NOT EXISTS pt_log (id INTEGER PRIMARY KEY, ts INTEGER, actor TEXT, action TEXT, detail TEXT)'),
    ]).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function getCfg(db) {
  const row = await db.prepare("SELECT v FROM pt_cfg WHERE k='settings'").first();
  let s = {};
  try { s = row ? JSON.parse(row.v) : {}; } catch (e) { s = {}; }
  return { ...DEFAULTS, ...s };
}
function portalState(cfg, t = now()) {
  const open = Date.parse(cfg.openAt);
  const close = cfg.closeAt ? Date.parse(cfg.closeAt) : NaN;
  if (!Number.isNaN(close) && t >= close) return { open: false, reason: 'closed' };
  if (cfg.portalOpen) return { open: true };
  if (!Number.isNaN(open) && t >= open) return { open: true };
  return { open: false, reason: 'not-yet', openAt: cfg.openAt };
}
const log = (db, actor, action, detail) =>
  db.prepare('INSERT INTO pt_log (ts, actor, action, detail) VALUES (?,?,?,?)').bind(now(), actor, action, clean(detail, 500)).run();

async function nextRegId(db) {
  const r = await db.prepare("SELECT MAX(CAST(SUBSTR(reg_id, 9) AS INTEGER)) AS m FROM pt_people WHERE reg_id LIKE 'ICYAH27-%'").first();
  return (r && r.m) || 0;
}
const regIdOf = (n) => 'ICYAH27-' + String(n).padStart(4, '0');

// ---------------------------------------------------------------- e-mail
async function sendMail(env, to, subject, text, html) {
  const provider = (env.EMAIL_PROVIDER || '').toLowerCase();
  const from = env.EMAIL_FROM || 'ICYAH 2027 <certificates@icyah.org>';
  const replyTo = env.EMAIL_REPLY_TO || 'icyah2027@gmail.com';
  if (provider === 'resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.EMAIL_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html, reply_to: replyTo }),
    });
    if (!r.ok) throw new Error('mail ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return true;
  }
  if (provider === 'brevo') {
    const m = /^(.*)<(.+)>$/.exec(from);
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.EMAIL_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sender: m ? { name: m[1].trim(), email: m[2].trim() } : { email: from },
        to: [{ email: to }], replyTo: { email: replyTo }, subject, textContent: text, htmlContent: html,
      }),
    });
    if (!r.ok) throw new Error('mail ' + r.status + ' ' + (await r.text()).slice(0, 200));
    return true;
  }
  if (env.DEV === '1') return false; // development: the code is shown on screen instead
  throw new Error('E-mail sending is not configured');
}

function otpMail(name, code) {
  const text = `Dear ${name},\n\nYour verification code for the ICYAH 2027 certificate portal is ${code}.\nIt is valid for 10 minutes. If you did not request it, please ignore this e-mail.\n\nICYAH 2027 Secretariat\nicyah2027@gmail.com · www.icyah.org`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#15241D;line-height:1.6">
<p>Dear ${name},</p><p>Your verification code for the <b>ICYAH 2027 certificate portal</b> is:</p>
<p style="font-size:30px;font-weight:700;letter-spacing:6px;color:#1E4A38;margin:10px 0">${code}</p>
<p>It is valid for 10 minutes. If you did not request it, please ignore this e-mail.</p>
<p style="color:#4C5A52">ICYAH 2027 Secretariat<br>icyah2027@gmail.com · <a href="https://www.icyah.org">www.icyah.org</a></p></div>`;
  return { text, html };
}

// ---------------------------------------------------------------- auth
async function keyRole(request) {
  const k = request.headers.get('X-Key') || '';
  if (k.length < 20 || k.length > 100) return null;
  const h = await sha256(k);
  if (ADMIN_KEYS.has(h)) return 'admin';
  if (VOLUNTEER_KEYS.has(h)) return 'volunteer';
  return null;
}
function cookieVal(request) {
  const c = request.headers.get('Cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([A-Za-z0-9_-]{20,80})'));
  return m ? m[1] : null;
}
async function sessionPerson(db, request) {
  const v = cookieVal(request);
  if (!v) return null;
  const s = await db.prepare('SELECT pid, expires FROM pt_sessions WHERE hash=?').bind(await sha256(v)).first();
  if (!s || s.expires < now()) return null;
  return db.prepare('SELECT * FROM pt_people WHERE id=? AND active=1').bind(s.pid).first();
}
async function rateLimit(db, key, max, windowMs) {
  const t = now();
  const r = await db.prepare('SELECT n, window FROM pt_rate WHERE k=?').bind(key).first();
  if (!r || t - r.window > windowMs) {
    await db.prepare('INSERT OR REPLACE INTO pt_rate (k, n, window) VALUES (?,?,?)').bind(key, 1, t).run();
    return true;
  }
  if (r.n >= max) return false;
  await db.prepare('UPDATE pt_rate SET n=n+1 WHERE k=?').bind(key).run();
  return true;
}

// ---------------------------------------------------------------- participant status
async function statusFor(db, p, cfg) {
  const [ci, tests, cert] = (await db.batch([
    db.prepare('SELECT day FROM pt_checkins WHERE pid=? ORDER BY day').bind(p.id),
    db.prepare('SELECT ts, score, total, passed FROM pt_tests WHERE pid=? ORDER BY id').bind(p.id),
    db.prepare('SELECT cert_no, issued_at, revoked FROM pt_certs WHERE pid=?').bind(p.id),
  ])).map((r) => r.results);
  const days = ci.map((r) => r.day);
  const counted = days.filter((d) => cfg.attendanceDays.includes(d));
  const attended = counted.length >= Math.max(1, cfg.minDays | 0);
  const passed = tests.some((t) => t.passed);
  return {
    days, attended, attempts: tests.length, passed,
    lastScore: tests.length ? tests[tests.length - 1] : null,
    cert: cert[0] && !cert[0].revoked ? cert[0] : null,
  };
}
function publicQuestions(cfg) {
  return (cfg.questions || []).map((q) => ({
    id: q.id, type: q.type, text: q.text, options: q.options || [], required: q.required !== false,
    section: q.section || '', scale: q.scale || 5,
  }));
}
function scoreAnswers(cfg, answers) {
  let score = 0, total = 0;
  const missing = [];
  for (const q of cfg.questions || []) {
    const a = answers[q.id];
    const empty = a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length);
    if (q.required !== false && empty) missing.push(q.id);
    if (q.type === 'single' && Number.isInteger(q.answer)) {
      total++;
      if (Number(a) === q.answer) score++;
    } else if (q.type === 'multi' && Array.isArray(q.answer)) {
      total++;
      const got = Array.isArray(a) ? [...a].map(Number).sort().join(',') : '';
      if (got === [...q.answer].sort().join(',')) score++;
    }
  }
  return { score, total, missing };
}

// ---------------------------------------------------------------- handlers: participant
async function otpSend({ db, env, request, body }) {
  const email = normEmail(body.email);
  if (!isEmail(email)) return err('Please enter a valid e-mail address.');
  if (!portalState(await getCfg(db)).open) return err('The certificate portal is not open yet.', 403);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (!(await rateLimit(db, 'ip:' + ip, IP_MAX_SENDS, 3600e3))) return err('Too many requests from this network. Please try again in an hour.', 429);
  const p = await db.prepare('SELECT * FROM pt_people WHERE email=? AND active=1').bind(email).first();
  if (!p) return err('This e-mail address is not in the ICYAH 2027 registration records. Please use the e-mail address you registered with, or write to icyah2027@gmail.com.', 404, { code: 'not_registered' });
  const t = now();
  const o = await db.prepare('SELECT * FROM pt_otp WHERE email=?').bind(email).first();
  let sends = 1, win = t;
  if (o && t - o.window < 3600e3) {
    if (o.sends >= OTP_MAX_SENDS) return err('Too many codes have been requested for this e-mail. Please try again in an hour.', 429);
    sends = o.sends + 1; win = o.window;
  }
  const code = rand(6, '0123456789');
  await db.prepare('INSERT OR REPLACE INTO pt_otp (email, code_hash, expires, tries, sends, window) VALUES (?,?,?,?,?,?)')
    .bind(email, await sha256(email + '|' + code), t + OTP_TTL, 0, sends, win).run();
  const m = otpMail(p.name, code);
  let sent;
  try { sent = await sendMail(env, email, `ICYAH 2027 verification code: ${code}`, m.text, m.html); } catch (e) {
    await log(db, 'system', 'mail-fail', email + ' ' + e.message);
    return err('We could not send the e-mail just now. Please try again in a few minutes, or write to icyah2027@gmail.com.', 502);
  }
  return json({ ok: true, to: maskEmail(email), ...(sent === false ? { devCode: code } : {}) });
}

async function otpVerify({ db, request, body }) {
  const email = normEmail(body.email);
  const code = String(body.code || '').replace(/\D/g, '');
  const o = await db.prepare('SELECT * FROM pt_otp WHERE email=?').bind(email).first();
  if (!o || !o.code_hash || o.expires < now()) return err('This code has expired. Please request a new one.', 400, { code: 'expired' });
  if (o.tries >= OTP_MAX_TRIES) return err('Too many wrong attempts. Please request a new code.', 429, { code: 'expired' });
  if ((await sha256(email + '|' + code)) !== o.code_hash) {
    await db.prepare('UPDATE pt_otp SET tries=tries+1 WHERE email=?').bind(email).run();
    return err('That code is not correct. Please check the e-mail and try again.', 400);
  }
  const p = await db.prepare('SELECT id FROM pt_people WHERE email=? AND active=1').bind(email).first();
  if (!p) return err('Registration record not found.', 404);
  const token = rand(40, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789');
  await db.batch([
    db.prepare("UPDATE pt_otp SET code_hash=NULL WHERE email=?").bind(email),
    db.prepare('INSERT INTO pt_sessions (hash, pid, expires) VALUES (?,?,?)').bind(await sha256(token), p.id, now() + SESSION_TTL),
    db.prepare('DELETE FROM pt_sessions WHERE expires < ?').bind(now()),
  ]);
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return json({ ok: true }, 200, {
    'Set-Cookie': `${COOKIE}=${token}; Path=/api/p/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}${secure}`,
  });
}

async function me({ db, request }) {
  const cfg = await getCfg(db);
  const portal = portalState(cfg);
  const p = await sessionPerson(db, request);
  if (!p) return json({ signedIn: false, portal });
  const st = await statusFor(db, p, cfg);
  const out = {
    signedIn: true, portal,
    person: { name: p.name, regId: p.reg_id, email: maskEmail(p.email), role: p.role },
    attended: st.attended, daysAttended: st.days, attempts: st.attempts, maxAttempts: cfg.maxAttempts,
    passed: st.passed, lastScore: st.lastScore, passMark: cfg.passMark,
    certificate: st.cert ? { no: st.cert.cert_no, issuedAt: st.cert.issued_at } : null,
    testReady: (cfg.questions || []).length > 0,
  };
  if (portal.open && st.attended && !st.passed && (cfg.questions || []).length && st.attempts < cfg.maxAttempts) {
    out.questions = publicQuestions(cfg);
    out.intro = cfg.intro;
  }
  return json(out);
}

async function submitTest({ db, request, body }) {
  const cfg = await getCfg(db);
  if (!portalState(cfg).open) return err('The certificate portal is not open.', 403);
  const p = await sessionPerson(db, request);
  if (!p) return err('Your session has expired. Please verify your e-mail again.', 401);
  const st = await statusFor(db, p, cfg);
  if (!st.attended) return err('Our records do not show your attendance at the venue.', 403);
  if (st.passed) return json({ ok: true, passed: true, already: true });
  if (!(cfg.questions || []).length) return err('The assessment is not available yet.', 403);
  if (st.attempts >= cfg.maxAttempts) return err('You have used all attempts. Please write to icyah2027@gmail.com.', 403);
  const answers = body && typeof body.answers === 'object' && body.answers ? body.answers : {};
  const valid = new Set((cfg.questions || []).map((q) => q.id));
  const kept = {};
  for (const [k, v] of Object.entries(answers)) {
    if (!valid.has(k)) continue;
    kept[k] = Array.isArray(v) ? v.slice(0, 20).map((x) => clean(x, 20)) : clean(v, 2000);
  }
  const { score, total, missing } = scoreAnswers(cfg, kept);
  if (missing.length) return err('Please answer all required questions.', 400, { missing });
  const pct = total ? Math.round((score * 100) / total) : 100;
  const passed = pct >= (cfg.passMark || 0) ? 1 : 0;
  await db.prepare('INSERT INTO pt_tests (pid, ts, answers, score, total, passed) VALUES (?,?,?,?,?,?)')
    .bind(p.id, now(), JSON.stringify(kept), score, total, passed).run();
  let cert = null;
  if (passed) cert = await issueCert(db, p.id);
  return json({
    ok: true, passed: !!passed, score, total, percent: pct, passMark: cfg.passMark,
    attemptsLeft: Math.max(0, cfg.maxAttempts - st.attempts - 1), certificate: cert,
  });
}

async function issueCert(db, pid) {
  const ex = await db.prepare('SELECT cert_no, issued_at FROM pt_certs WHERE pid=?').bind(pid).first();
  if (ex) return { no: ex.cert_no, issuedAt: ex.issued_at };
  for (let i = 0; i < 5; i++) {
    const no = 'ICYAH27-' + rand(4) + '-' + rand(4);
    try {
      await db.prepare('INSERT INTO pt_certs (cert_no, pid, issued_at) VALUES (?,?,?)').bind(no, pid, now()).run();
      return { no, issuedAt: now() };
    } catch (e) { /* collision: retry */ }
  }
  throw new Error('could not issue certificate');
}

async function certData({ db, request }) {
  const cfg = await getCfg(db);
  if (!portalState(cfg).open) return err('The certificate portal is not open.', 403);
  const p = await sessionPerson(db, request);
  if (!p) return err('Your session has expired. Please verify your e-mail again.', 401);
  const st = await statusFor(db, p, cfg);
  if (!st.attended || !st.passed || !st.cert) return err('The certificate is available after attendance is confirmed and the assessment is submitted.', 403);
  await db.prepare('UPDATE pt_certs SET downloads=downloads+1 WHERE cert_no=?').bind(st.cert.cert_no).run();
  return json({
    name: p.name, role: p.role || 'Delegate', certNo: st.cert.cert_no, issuedAt: st.cert.issued_at,
    eventTitle: cfg.eventTitle, eventDates: cfg.eventDates,
    verifyUrl: 'https://www.icyah.org/verify/?c=' + st.cert.cert_no,
  });
}

async function verify({ db, url }) {
  const c = clean(url.searchParams.get('c'), 30).toUpperCase();
  if (!/^ICYAH27-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(c)) return json({ valid: false });
  const r = await db.prepare(`SELECT c.cert_no, c.issued_at, c.revoked, p.name, p.role FROM pt_certs c JOIN pt_people p ON p.id=c.pid WHERE c.cert_no=?`).bind(c).first();
  if (!r || r.revoked) return json({ valid: false });
  const cfg = await getCfg(db);
  return json({ valid: true, certNo: r.cert_no, name: r.name, role: r.role, issuedAt: r.issued_at, eventTitle: cfg.eventTitle, eventDates: cfg.eventDates });
}

async function logout({ db, request }) {
  const v = cookieVal(request);
  if (v) await db.prepare('DELETE FROM pt_sessions WHERE hash=?').bind(await sha256(v)).run();
  return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Path=/api/p/; HttpOnly; SameSite=Strict; Max-Age=0` });
}

// ---------------------------------------------------------------- handlers: volunteers
function personRow(p, extra = {}) {
  return { id: p.id, regId: p.reg_id, name: p.name, email: maskEmail(p.email), phone: maskPhone(p.phone), category: p.category, role: p.role, ...extra };
}
async function daysFor(db, ids) {
  if (!ids.length) return {};
  const r = await db.prepare(`SELECT pid, day FROM pt_checkins WHERE pid IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
  const m = {};
  for (const x of r.results) (m[x.pid] = m[x.pid] || []).push(x.day);
  return m;
}
async function volFind({ db, url }) {
  const q = clean(url.searchParams.get('q'), 80);
  if (q.length < 2) return json({ results: [] });
  const digits = q.replace(/\D/g, '');
  const like = '%' + q.toLowerCase().replace(/[%_]/g, '') + '%';
  const r = await db.prepare(`SELECT * FROM pt_people WHERE active=1 AND (LOWER(name) LIKE ?1 OR email LIKE ?1 OR UPPER(reg_id)=UPPER(?2)
      OR (?3 <> '' AND phone LIKE ?3)) ORDER BY name LIMIT 25`).bind(like, q, digits.length >= 4 ? '%' + digits + '%' : '').all();
  const d = await daysFor(db, r.results.map((p) => p.id));
  return json({ results: r.results.map((p) => personRow(p, { days: d[p.id] || [] })) });
}
async function volCheckin({ db, body, role }) {
  let p = null;
  const code = clean(body.code, 120);
  // Badge QR content: "ICYAH27-0001.<token>" (or a link containing it)
  const m = code.match(/(ICYAH27-\d{4})\.([A-Za-z0-9]{12,40})/);
  if (m) p = await db.prepare('SELECT * FROM pt_people WHERE reg_id=? AND token=? AND active=1').bind(m[1], m[2]).first();
  else if (body.id) p = await db.prepare('SELECT * FROM pt_people WHERE id=? AND active=1').bind(Number(body.id)).first();
  if (!p) return err(m || code ? 'This QR code does not match any registration.' : 'Participant not found.', 404);
  let day = istDay();
  if (role === 'admin' && /^\d{4}-\d{2}-\d{2}$/.test(body.day || '')) day = body.day;
  const r = await db.prepare('INSERT OR IGNORE INTO pt_checkins (pid, day, ts, by) VALUES (?,?,?,?)').bind(p.id, day, now(), role).run();
  const d = await daysFor(db, [p.id]);
  return json({ ok: true, already: !r.meta.changes, day, person: personRow(p, { days: d[p.id] || [] }) });
}
async function volUndo({ db, body, role }) {
  if (role !== 'admin' && role !== 'volunteer') return err('Not allowed', 403);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(body.day || '') ? body.day : istDay();
  const r = await db.prepare('DELETE FROM pt_checkins WHERE pid=? AND day=?').bind(Number(body.id), day).run();
  await log(db, role, 'undo-checkin', `${body.id} ${day}`);
  return json({ ok: true, removed: r.meta.changes });
}
async function addPerson(db, f, source) {
  const email = normEmail(f.email);
  if (!isEmail(email)) throw new Error('A valid e-mail address is required.');
  const name = niceName(f.name);
  if (!name) throw new Error('Name is required.');
  const ex = await db.prepare('SELECT * FROM pt_people WHERE email=?').bind(email).first();
  if (ex) return { person: ex, existed: true };
  const n = (await nextRegId(db)) + 1;
  const t = now();
  await db.prepare(`INSERT INTO pt_people (reg_id, token, name, email, phone, category, role, institution, source, extra, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(regIdOf(n), rand(16, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'), name, email,
    normPhone(f.phone), clean(f.category, 80), clean(f.role, 60) || 'Delegate', clean(f.institution, 160), source, f.extra ? JSON.stringify(f.extra).slice(0, 4000) : null, t, t).run();
  return { person: await db.prepare('SELECT * FROM pt_people WHERE email=?').bind(email).first(), existed: false };
}
async function volSpot({ db, body, role }) {
  try {
    const { person, existed } = await addPerson(db, body, 'spot');
    await db.prepare('INSERT OR IGNORE INTO pt_checkins (pid, day, ts, by) VALUES (?,?,?,?)').bind(person.id, istDay(), now(), role).run();
    await log(db, role, 'spot', person.reg_id + ' ' + person.email);
    const d = await daysFor(db, [person.id]);
    return json({ ok: true, existed, person: personRow(person, { days: d[person.id] || [] }) });
  } catch (e) { return err(e.message); }
}

// ---------------------------------------------------------------- handlers: admin
async function adminImport({ db, body }) {
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
  const update = body.update !== false;
  let added = 0, updated = 0, skipped = 0;
  const problems = [];
  let n = await nextRegId(db);
  const t = now();
  const stmts = [];
  const seen = new Set();
  const existing = new Map();
  const emails = rows.map((r) => normEmail(r.email)).filter(isEmail);
  for (let i = 0; i < emails.length; i += 90) {
    const chunk = emails.slice(i, i + 90);
    const r = await db.prepare(`SELECT id, email FROM pt_people WHERE email IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const x of r.results) existing.set(x.email, x.id);
  }
  for (const [i, r] of rows.entries()) {
    const email = normEmail(r.email);
    const name = niceName(r.name);
    if (!isEmail(email) || !name) { skipped++; problems.push({ row: r._row ?? i + 1, reason: !name ? 'no name' : 'invalid e-mail', email: r.email }); continue; }
    if (seen.has(email)) { skipped++; problems.push({ row: r._row ?? i + 1, reason: 'duplicate e-mail in file', email }); continue; }
    seen.add(email);
    if (existing.has(email)) {
      if (update) {
        stmts.push(db.prepare(`UPDATE pt_people SET name=?, phone=COALESCE(NULLIF(?, ''), phone), category=COALESCE(NULLIF(?, ''), category),
          institution=COALESCE(NULLIF(?, ''), institution), role=COALESCE(NULLIF(?, ''), role), extra=COALESCE(?, extra), active=1, updated_at=? WHERE id=?`)
          .bind(name, normPhone(r.phone), clean(r.category, 80), clean(r.institution, 160), clean(r.role, 60), r.extra ? JSON.stringify(r.extra).slice(0, 4000) : null, t, existing.get(email)));
        updated++;
      } else skipped++;
      continue;
    }
    n++;
    stmts.push(db.prepare(`INSERT INTO pt_people (reg_id, token, name, email, phone, category, role, institution, source, extra, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).bind(regIdOf(n), rand(16, 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'), name, email, normPhone(r.phone),
      clean(r.category, 80), clean(r.role, 60) || 'Delegate', clean(r.institution, 160), 'import', r.extra ? JSON.stringify(r.extra).slice(0, 4000) : null, t, t));
    added++;
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  await log(db, 'admin', 'import', `added ${added}, updated ${updated}, skipped ${skipped}`);
  return json({ ok: true, added, updated, skipped, problems: problems.slice(0, 100) });
}

async function adminList({ db }) {
  const cfg = await getCfg(db);
  const [people, ci, tests, certs] = (await db.batch([
    db.prepare('SELECT id, reg_id, token, name, email, phone, category, role, institution, source, active, created_at FROM pt_people ORDER BY id'),
    db.prepare('SELECT pid, day FROM pt_checkins ORDER BY day'),
    db.prepare('SELECT pid, COUNT(*) AS n, MAX(passed) AS passed, MAX(score*100/MAX(total,1)) AS best FROM pt_tests GROUP BY pid'),
    db.prepare('SELECT pid, cert_no, issued_at, downloads, revoked FROM pt_certs'),
  ])).map((r) => r.results);
  const dm = {}, tm = {}, cm = {};
  for (const x of ci) (dm[x.pid] = dm[x.pid] || []).push(x.day);
  for (const x of tests) tm[x.pid] = x;
  for (const x of certs) cm[x.pid] = x;
  const list = people.map((p) => {
    const days = dm[p.id] || [];
    return {
      ...p, days,
      attended: days.filter((d) => cfg.attendanceDays.includes(d)).length >= Math.max(1, cfg.minDays | 0),
      tests: tm[p.id] ? tm[p.id].n : 0, passed: !!(tm[p.id] && tm[p.id].passed), best: tm[p.id] ? tm[p.id].best : null,
      cert: cm[p.id] && !cm[p.id].revoked ? cm[p.id].cert_no : null, downloads: cm[p.id] ? cm[p.id].downloads : 0,
    };
  });
  const active = list.filter((p) => p.active);
  return json({
    stats: {
      registered: active.length, attended: active.filter((p) => p.attended).length,
      checkedInAny: active.filter((p) => p.days.length).length,
      tested: active.filter((p) => p.tests).length, passed: active.filter((p) => p.passed).length,
      certificates: active.filter((p) => p.cert).length, downloaded: active.filter((p) => p.downloads).length,
      byDay: Object.entries(ci.reduce((a, x) => ((a[x.day] = (a[x.day] || 0) + 1), a), {})).sort(),
    },
    people: list, portal: portalState(cfg), settings: cfg,
  });
}

async function adminPerson({ db, body }) {
  const id = Number(body.id);
  const p = await db.prepare('SELECT * FROM pt_people WHERE id=?').bind(id).first();
  if (!p) return err('Not found', 404);
  const f = body.fields || {};
  const email = f.email !== undefined ? normEmail(f.email) : p.email;
  if (!isEmail(email)) return err('Invalid e-mail');
  try {
    await db.prepare(`UPDATE pt_people SET name=?, email=?, phone=?, category=?, role=?, institution=?, active=?, updated_at=? WHERE id=?`).bind(
      f.name !== undefined ? clean(f.name, 120) : p.name, email, f.phone !== undefined ? normPhone(f.phone) : p.phone,
      f.category !== undefined ? clean(f.category, 80) : p.category, f.role !== undefined ? clean(f.role, 60) : p.role,
      f.institution !== undefined ? clean(f.institution, 160) : p.institution, f.active !== undefined ? (f.active ? 1 : 0) : p.active, now(), id).run();
  } catch (e) { return err('Another participant already uses this e-mail address.'); }
  if (body.attend && /^\d{4}-\d{2}-\d{2}$/.test(body.attend.day || '')) {
    if (body.attend.on) await db.prepare('INSERT OR IGNORE INTO pt_checkins (pid, day, ts, by) VALUES (?,?,?,?)').bind(id, body.attend.day, now(), 'admin').run();
    else await db.prepare('DELETE FROM pt_checkins WHERE pid=? AND day=?').bind(id, body.attend.day).run();
  }
  if (body.resetTests) await db.prepare('DELETE FROM pt_tests WHERE pid=?').bind(id).run();
  if (body.revokeCert !== undefined) await db.prepare('UPDATE pt_certs SET revoked=? WHERE pid=?').bind(body.revokeCert ? 1 : 0, id).run();
  await log(db, 'admin', 'edit', `${p.reg_id} ${JSON.stringify(body).slice(0, 300)}`);
  return json({ ok: true });
}

async function adminAdd({ db, body }) {
  try {
    const r = await addPerson(db, body, 'manual');
    if (r.existed) return err('A participant with this e-mail already exists (' + r.person.reg_id + ').');
    await log(db, 'admin', 'add', r.person.reg_id);
    return json({ ok: true, regId: r.person.reg_id });
  } catch (e) { return err(e.message); }
}

function validQuestions(qs) {
  if (!Array.isArray(qs)) throw new Error('questions must be a list');
  const ids = new Set();
  return qs.map((q, i) => {
    const id = clean(q.id || 'q' + (i + 1), 30);
    if (ids.has(id)) throw new Error('duplicate question id ' + id);
    ids.add(id);
    const type = ['single', 'multi', 'text', 'rating'].includes(q.type) ? q.type : 'single';
    const options = Array.isArray(q.options) ? q.options.map((o) => clean(o, 300)) : [];
    if ((type === 'single' || type === 'multi') && options.length < 2) throw new Error(`question ${id} needs at least two options`);
    const out = { id, type, text: clean(q.text, 1000), options, required: q.required !== false, section: clean(q.section, 120) };
    if (type === 'rating') out.scale = Math.max(3, Math.min(10, q.scale | 0 || 5));
    if (type === 'single' && Number.isInteger(q.answer)) out.answer = q.answer;
    if (type === 'multi' && Array.isArray(q.answer)) out.answer = q.answer.filter(Number.isInteger);
    if (!out.text) throw new Error(`question ${id} has no text`);
    return out;
  });
}
async function adminSettings({ db, body, request }) {
  if (request.method === 'GET') return json(await getCfg(db));
  const cur = await getCfg(db);
  const s = { ...cur };
  try {
    if ('portalOpen' in body) s.portalOpen = !!body.portalOpen;
    if ('openAt' in body) s.openAt = clean(body.openAt, 40);
    if ('closeAt' in body) s.closeAt = clean(body.closeAt, 40);
    if ('attendanceDays' in body) s.attendanceDays = (body.attendanceDays || []).map((d) => clean(d, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
    if ('minDays' in body) s.minDays = Math.max(1, Math.min(5, body.minDays | 0));
    if ('passMark' in body) s.passMark = Math.max(0, Math.min(100, body.passMark | 0));
    if ('maxAttempts' in body) s.maxAttempts = Math.max(1, Math.min(20, body.maxAttempts | 0));
    if ('intro' in body) s.intro = clean(body.intro, 2000);
    if ('eventTitle' in body) s.eventTitle = clean(body.eventTitle, 200);
    if ('eventDates' in body) s.eventDates = clean(body.eventDates, 80);
    if ('questions' in body) s.questions = validQuestions(body.questions);
  } catch (e) { return err(e.message); }
  const keep = Object.fromEntries(Object.keys(DEFAULTS).map((k) => [k, s[k]]));
  await db.prepare("INSERT OR REPLACE INTO pt_cfg (k, v) VALUES ('settings', ?)").bind(JSON.stringify(keep)).run();
  await log(db, 'admin', 'settings', Object.keys(body).join(','));
  return json({ ok: true, settings: keep, portal: portalState(keep) });
}
async function adminResponses({ db }) {
  const cfg = await getCfg(db);
  const r = await db.prepare(`SELECT t.ts, t.answers, t.score, t.total, t.passed, p.reg_id, p.name, p.email FROM pt_tests t JOIN pt_people p ON p.id=t.pid ORDER BY t.id`).all();
  return json({ questions: cfg.questions, responses: r.results.map((x) => ({ ...x, answers: JSON.parse(x.answers || '{}') })) });
}
async function adminLog({ db }) {
  const r = await db.prepare('SELECT ts, actor, action, detail FROM pt_log ORDER BY id DESC LIMIT 200').all();
  return json({ log: r.results });
}
async function adminCode({ db, body }) {
  // Fallback when a participant cannot receive e-mail: the organiser reads out a one-time code.
  const email = normEmail(body.email);
  const p = await db.prepare('SELECT id FROM pt_people WHERE email=? AND active=1').bind(email).first();
  if (!p) return err('No participant with this e-mail.', 404);
  const code = rand(6, '0123456789');
  await db.prepare('INSERT OR REPLACE INTO pt_otp (email, code_hash, expires, tries, sends, window) VALUES (?,?,?,?,?,?)')
    .bind(email, await sha256(email + '|' + code), now() + 30 * 60e3, 0, 0, now()).run();
  await log(db, 'admin', 'manual-code', email);
  return json({ ok: true, code, validMinutes: 30 });
}
async function adminTestMail({ env, body }) {
  const to = normEmail(body.to);
  if (!isEmail(to)) return err('Enter an e-mail address.');
  try {
    const sent = await sendMail(env, to, 'ICYAH 2027 test e-mail', 'This is a test e-mail from the ICYAH 2027 certificate system.', '<p>This is a test e-mail from the ICYAH 2027 certificate system.</p>');
    return json({ ok: true, sent, provider: env.EMAIL_PROVIDER || '(not configured)' });
  } catch (e) { return err(e.message, 502); }
}

// ---------------------------------------------------------------- router
const ROUTES = {
  'POST otp/send': [otpSend, 'public'],
  'POST otp/verify': [otpVerify, 'public'],
  'GET me': [me, 'public'],
  'POST test': [submitTest, 'public'],
  'GET cert': [certData, 'public'],
  'GET verify': [verify, 'public'],
  'POST logout': [logout, 'public'],
  'GET vol/whoami': [async ({ role }) => json({ role }), 'volunteer'],
  'GET vol/find': [volFind, 'volunteer'],
  'POST vol/checkin': [volCheckin, 'volunteer'],
  'POST vol/undo': [volUndo, 'volunteer'],
  'POST vol/spot': [volSpot, 'volunteer'],
  'POST admin/import': [adminImport, 'admin'],
  'GET admin/list': [adminList, 'admin'],
  'POST admin/person': [adminPerson, 'admin'],
  'POST admin/add': [adminAdd, 'admin'],
  'GET admin/settings': [adminSettings, 'admin'],
  'POST admin/settings': [adminSettings, 'admin'],
  'GET admin/responses': [adminResponses, 'admin'],
  'GET admin/log': [adminLog, 'admin'],
  'POST admin/code': [adminCode, 'admin'],
  'POST admin/testmail': [adminTestMail, 'admin'],
};

export async function onRequest(context) {
  const { request, env, params } = context;
  const url = new URL(request.url);
  if (!HOSTS.has(url.hostname) && env.DEV !== '1') return new Response('Not found', { status: 404 });
  const path = (Array.isArray(params.route) ? params.route : [params.route]).filter(Boolean).join('/');
  const entry = ROUTES[request.method + ' ' + path];
  if (!entry) return err('Not found', 404);
  const [fn, need] = entry;
  if (request.method === 'POST') {
    const ct = request.headers.get('Content-Type') || '';
    if (!ct.includes('application/json')) return err('Bad request', 415);
    const origin = request.headers.get('Origin');
    if (origin && new URL(origin).host !== url.host) return err('Bad origin', 403);
  }
  let role = null;
  if (need !== 'public') {
    role = await keyRole(request);
    if (!role || (need === 'admin' && role !== 'admin')) return err('unauthorised', 401);
  }
  const db = env.DB;
  try {
    await ensureSchema(db);
    const body = request.method === 'POST' ? await readJson(request) : {};
    return await fn({ request, env, db, url, body, role });
  } catch (e) {
    return err('Something went wrong. Please try again.', 500, env.DEV === '1' ? { detail: String(e && e.stack || e) } : {});
  }
}
