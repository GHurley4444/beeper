// node --test test/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier, cleanSubscription } from '../server.mjs';
import * as engine from '../../web/js/engine.js';
import { defaults } from '../../web/js/store.js';

const SUB = { endpoint: 'https://web.push.apple.com/abc123', keys: { p256dh: 'B'.repeat(40), auth: 'A'.repeat(16) } };

// What the phone posts (mirrors web/js/notify.js snapshot()).
const snapshot = (st) => ({ timed: st.timed, settings: st.settings, menu: st.menus[engine.TIMED] });

function setup() {
  let clock = 0;
  const sent = [];
  const data = {};
  const n = createNotifier({ engine, data, now: () => clock, send: async (sub, msg) => { sent.push(msg.body); return 'ok'; } });
  n.subscribe(SUB);
  const phone = defaults();
  phone.settings.timer = { d: 0, h: 0, m: 1 };
  return { n, data, sent, phone, at: (ms) => { clock = ms; } };
}

test('BEGIN announces the current task, expiry announces the same next card the phone draws', async () => {
  const { n, sent, phone, at } = setup();
  engine.timedAssign(phone, 0);
  await n.setState(snapshot(phone), 'current');
  assert.deepEqual(sent, [`Your current task: ${phone.timed.text}`]);

  at(59_000);
  assert.equal(await n.tick(), 0);
  at(60_000);
  await n.tick();
  engine.timedTick(phone, 60_000); // the phone, on its own, later
  assert.equal(sent[1], `Task reset, new task: ${phone.timed.text}`);
  assert.equal(sent.length, 2);
});

test('a late, stale copy from the phone does not repeat announcements', async () => {
  const { n, sent, phone, at } = setup();
  engine.timedAssign(phone, 0);
  await n.setState(snapshot(phone), 'current');
  const stale = JSON.parse(JSON.stringify(snapshot(phone)));
  for (const t of [60_000, 120_000, 180_000]) { at(t); await n.tick(); }
  assert.equal(sent.length, 4);
  await n.setState(stale);          // phone app opens and saves before it catches up
  await n.tick();
  assert.equal(sent.length, 4);
});

test('a passed task still resets, without counting a fail; paused never resets', async () => {
  const { n, data, sent, phone, at } = setup();
  engine.timedAssign(phone, 0);
  engine.timedPass(phone);
  await n.setState(snapshot(phone));
  at(60_000); await n.tick();
  assert.match(sent.at(-1), /^Task reset, new task: /);
  assert.equal(data.mirror.menus[engine.TIMED].fail, 0);

  engine.timedTick(phone, 60_000);
  engine.timedTogglePause(phone, 70_000);
  await n.setState(snapshot(phone));
  const count = sent.length;
  at(10 * 60_000); await n.tick();
  assert.equal(sent.length, count);
});

test('a new seed (reinstalled app) starts its round count over', async () => {
  const { n, sent, phone, at } = setup();
  engine.timedAssign(phone, 0);
  await n.setState(snapshot(phone), 'current');
  for (let m = 1; m <= 5; m++) { at(m * 60_000); await n.tick(); } // old timer reaches round 6
  const fresh = defaults();                                           // reinstall: new seed, round 0
  fresh.settings.timer = { d: 0, h: 0, m: 1 };
  engine.timedAssign(fresh, 5 * 60_000);
  await n.setState(snapshot(fresh), 'current');
  at(6 * 60_000); await n.tick();
  engine.timedTick(fresh, 6 * 60_000);
  assert.equal(sent.at(-1), `Task reset, new task: ${fresh.timed.text}`);
});

test('only real push services are accepted, and gone phones are dropped', async () => {
  assert.equal(cleanSubscription({ ...SUB, endpoint: 'https://evil.example/push' }), null);
  assert.equal(cleanSubscription({ ...SUB, endpoint: 'http://web.push.apple.com/x' }), null);
  assert.ok(cleanSubscription(SUB));
  const data = {};
  const n = createNotifier({ engine, data, send: async () => 'gone' });
  n.subscribe(SUB);
  await n.notify('hi');
  assert.equal(data.subs.length, 0);
});
