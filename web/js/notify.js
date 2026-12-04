// TIMED notifications for this phone: subscribes to web push and keeps the GPD's
// notifier (same origin, ../beeper-api/) up to date with the TIMED timer, which it
// replays with the same engine to know when a task resets and what comes next.
import { TIMED } from './engine.js';

const API = new URL('../beeper-api/', location.href);
let lastSent = '';

export const pushSupported = () => isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
export const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
export const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function api(path, body) {
  const res = await fetch(new URL(path, API), body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { cache: 'no-store' });
  if (!res.ok) throw new Error(`notifier ${path}: ${res.status}`);
  return res.json();
}

const fromBase64Url = (s) => {
  const raw = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
};

async function subscription(create) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub && create) {
    const { key } = await api('key');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64Url(key) });
  }
  return sub;
}

// Must run from a tap: iOS only asks for permission in response to one.
export async function enable(app) {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('denied');
  const sub = await subscription(true);
  await api('subscribe', { subscription: sub.toJSON() });
  app.state.notify = true;
  app.save();
  lastSent = '';
  await sync(app);
}

export async function disable(app) {
  const sub = await subscription(false).catch(() => null);
  if (sub) {
    await api('unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  app.state.notify = false;
  app.save();
}

export const sendTest = () => api('test', {});

// Each time the app opens, hand the GPD this phone's subscription again, quietly:
// it may have restarted or dropped it, and nothing should silently stop arriving.
export async function keepAlive(app) {
  navigator.clearAppBadge?.().catch(() => {});
  if (!app.state.notify || !pushSupported() || Notification.permission !== 'granted') return;
  try {
    const sub = await subscription(true);
    await api('subscribe', { subscription: sub.toJSON(), quiet: true });
    lastSent = '';
    await sync(app);
  } catch { /* GPD unreachable (Tailscale off): retried next open */ }
}

const snapshot = (st) => {
  const { pass, fail, streak, best } = st.menus[TIMED];
  const { timer, pools, diffMed, diffHard } = st.settings;
  return { timed: st.timed, settings: { timer, pools, diffMed, diffHard }, menu: { pass, fail, streak, best } };
};

// Called after every save; sends only when the TIMED picture changed.
// announce 'current' asks for "Your current task: …" (used when a timer begins).
export async function sync(app, announce) {
  if (!app.state.notify) return;
  const state = snapshot(app.state), json = JSON.stringify(state);
  if (json === lastSent && !announce) return;
  lastSent = json;
  try { await api('state', { state, announce }); } catch { lastSent = ''; }
}
