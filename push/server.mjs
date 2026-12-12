// Beeper notifier. Mirrors the phone's TIMED timer and sends a web push when a task
// starts ("Your current task: …") and when its interval runs out ("Task reset, new
// task: …"). It uses the deployed app's own engine.js, and TIMED draws are seeded, so
// the card it announces is the one the phone will show.
//
// Runs on the GPD as a user service (beeper-push.service) on 127.0.0.1:4175, reached
// through `tailscale serve --set-path=/beeper-api`, so only tailnet devices see it.
import http from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_BODY = 64 * 1024;
const MAX_SUBS = 10;
// Only real push services, so nothing on the network can make this box post elsewhere.
const PUSH_HOSTS = /^(web\.push\.apple\.com|fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|[\w-]+\.push\.services\.mozilla\.com|[\w-]+\.notify\.windows\.com)$/;

export function cleanSubscription(raw) {
  let url;
  try { url = new URL(String(raw?.endpoint || '')); } catch { return null; }
  if (url.protocol !== 'https:' || !PUSH_HOSTS.test(url.hostname)) return null;
  const { p256dh, auth } = raw.keys || {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string' || !/^[\w-]{20,200}$/.test(p256dh) || !/^[\w-]{8,100}$/.test(auth)) return null;
  return { endpoint: url.href.slice(0, 1000), keys: { p256dh, auth } };
}

// The phone sends only what TIMED needs; rebuild it field by field.
export function cleanState(raw) {
  const t = raw?.timed, s = raw?.settings, m = raw?.menu;
  if (!t || !s || !m) return null;
  const num = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
  return {
    settings: {
      timer: { d: num(s.timer?.d, 0, 99), h: num(s.timer?.h, 0, 23), m: num(s.timer?.m, 0, 59) },
      pools: num(s.pools, 0, 15), diffMed: num(s.diffMed, 1, 1e6), diffHard: num(s.diffHard, 2, 1e6),
    },
    menus: [null, null, null, null, { pass: num(m.pass, 0, 1e9), fail: num(m.fail, 0, 1e9), streak: num(m.streak, 0, 1e9), best: num(m.best, 0, 1e9), history: [] }],
    timed: {
      active: !!t.active, passed: !!t.passed, paused: !!t.paused, rare: !!t.rare,
      start: num(t.start, 0, 1e15), pauseRem: num(t.pauseRem, 0, 1e12), pool: num(t.pool, 0, 3),
      text: str(t.text, 500), seed: str(t.seed, 64), round: num(t.round, 0, 1e9),
    },
  };
}

// The notifier's logic, kept apart from HTTP and web-push so it can be tested.
// `data` is the saved object { subs, mirror, announced }; `send(sub, message)` resolves
// to 'ok', 'gone' (drop the subscription) or 'error'.
export function createNotifier({ engine, data, send, now = Date.now, persist = () => {} }) {
  data.subs ||= [];
  data.announced ||= 0;
  const label = (t) => (t.rare ? `[INDEX] ${t.text}` : t.text);

  async function notify(body) {
    const message = { title: 'Beeper', body, tag: 'beeper-timed', url: './#/timed' };
    const results = await Promise.all(data.subs.map((sub) => send(sub, message)));
    const before = data.subs.length;
    data.subs = data.subs.filter((_, i) => results[i] !== 'gone');
    if (data.subs.length !== before) persist();
    return results.filter((r) => r === 'ok').length;
  }

  // A new round the phone hasn't been told about: announce the reset once.
  async function announceReset() {
    const t = data.mirror.timed;
    if (t.round <= data.announced) return 0;
    data.announced = t.round;
    persist();
    return notify(`Task reset, new task: ${label(t)}`);
  }

  return {
    notify,
    subscribe(raw) {
      const sub = cleanSubscription(raw);
      if (!sub) return false;
      data.subs = [...data.subs.filter((s) => s.endpoint !== sub.endpoint), sub].slice(-MAX_SUBS);
      persist();
      return true;
    },
    unsubscribe(endpoint) {
      data.subs = data.subs.filter((s) => s.endpoint !== endpoint);
      persist();
    },
    // The phone is the source of truth: take its copy, then catch up to now. An older
    // copy arriving late just replays rounds already announced, so nothing repeats.
    async setState(raw, announce) {
      const mirror = cleanState(raw);
      if (!mirror) return false;
      // Rounds count per seed; a new seed (reinstalled app, another phone) starts over.
      if (data.mirror?.timed.seed !== mirror.timed.seed) data.announced = 0;
      data.announced = Math.max(data.announced, announce === 'current' ? 0 : mirror.timed.round);
      data.mirror = mirror;
      const resets = engine.timedTick(mirror, now());
      persist();
      if (announce === 'current' && mirror.timed.active && !resets) {
        data.announced = Math.max(data.announced, mirror.timed.round);
        persist();
        await notify(`Your current task: ${label(mirror.timed)}`);
      } else if (resets) await announceReset();
      return true;
    },
    async tick() {
      if (!data.mirror || !engine.timedTick(data.mirror, now())) return 0;
      persist();
      return announceReset();
    },
  };
}

// ── HTTP service ─────────────────────────────────
async function main() {
  const PORT = Number(process.env.PORT) || 4175;
  const HOST = process.env.HOST || '127.0.0.1';
  const DATA_DIR = resolve(process.env.DATA_DIR || './data');
  const WEB_DIR = resolve(process.env.WEB_DIR || '../web');
  const SUBJECT = process.env.PUSH_SUBJECT || 'https://headcrab.tail8aa062.ts.net/beeper/';

  const engine = await import(pathToFileURL(join(WEB_DIR, 'js', 'engine.js')).href);
  const { default: webpush } = await import('web-push');
  mkdirSync(DATA_DIR, { recursive: true });
  const file = join(DATA_DIR, 'state.json');
  let data = {};
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
  data.vapid ||= webpush.generateVAPIDKeys();
  webpush.setVapidDetails(SUBJECT, data.vapid.publicKey, data.vapid.privateKey);
  const persist = () => { writeFileSync(`${file}.tmp`, JSON.stringify(data)); renameSync(`${file}.tmp`, file); };
  persist();

  const send = async (sub, message) => {
    try {
      // topic: an undelivered older Beeper notice is replaced, not stacked
      await webpush.sendNotification(sub, JSON.stringify(message), { TTL: 6 * 3600, urgency: 'high', topic: 'beeper-timed' });
      return 'ok';
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) return 'gone';
      console.error('push failed', e.statusCode || '', e.body || e.message);
      return 'error';
    }
  };
  const notifier = createNotifier({ engine, data, send, persist });
  setInterval(() => notifier.tick().catch((e) => console.error('tick', e)), 1000);

  const reply = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const readJson = (req) => new Promise((ok, fail) => {
    let size = 0, chunks = [];
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { fail(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { fail(e); } });
    req.on('error', fail);
  });

  http.createServer(async (req, res) => {
    // Tailscale may or may not strip the mount path; accept both.
    const path = new URL(req.url, 'http://x').pathname.replace(/^\/beeper-api/, '') || '/';
    try {
      if (req.method === 'GET' && path === '/key') return reply(res, 200, { key: data.vapid.publicKey });
      if (req.method === 'GET' && path === '/health') {
        return reply(res, 200, { ok: true, phones: data.subs.length, active: !!data.mirror?.timed.active, round: data.mirror?.timed.round ?? 0 });
      }
      if (req.method !== 'POST') return reply(res, 404, { error: 'not found' });
      // JSON only: a page on another site can't send this without a CORS preflight we never answer.
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return reply(res, 415, { error: 'json only' });
      const body = await readJson(req);
      if (path === '/subscribe') {
        if (!notifier.subscribe(body.subscription)) return reply(res, 400, { error: 'not a push subscription' });
        if (!body.quiet) await notifier.notify('Notifications are on. Beeper will tell you when a TIMED task starts and resets.');
        return reply(res, 200, { ok: true });
      }
      if (path === '/unsubscribe') { notifier.unsubscribe(String(body.endpoint || '')); return reply(res, 200, { ok: true }); }
      if (path === '/state') {
        return (await notifier.setState(body.state, body.announce)) ? reply(res, 200, { ok: true }) : reply(res, 400, { error: 'bad state' });
      }
      if (path === '/test') return reply(res, 200, { sent: await notifier.notify('Test from Beeper: notifications work.') });
      return reply(res, 404, { error: 'not found' });
    } catch (e) {
      return reply(res, 400, { error: String(e.message || e) });
    }
  }).listen(PORT, HOST, () => console.log(`beeper notifier on http://${HOST}:${PORT}, app files from ${WEB_DIR}`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
