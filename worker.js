/**
 * ═══════════════════════════════════════════════════════════
 * VICE VAULT — CLOUDFLARE WORKER
 * Newsletter signup + Waitlist handler
 * Deploy at: workers.dev / vicevault.live/api/*
 *
 * KV Namespace binding: VICE_VAULT_KV
 * Environment variables needed:
 *   RESEND_API_KEY    — from resend.com (free tier: 3000 emails/mo)
 *   FROM_EMAIL        — optional; defaults to Vice Vault <noreply@vicevault.live>
 *   ADMIN_EMAIL       — your@email.com
 *
 * Deploy steps:
 *   1. npm install -g wrangler
 *   2. wrangler login
 *   3. wrangler kv:namespace create "VICE_VAULT_KV"
 *   4. Add the namespace ID to wrangler.toml
 *   5. wrangler secret put RESEND_API_KEY
 *   6. wrangler deploy
 * ═══════════════════════════════════════════════════════════
 */

// ─── CORS HEADERS ──────────────────────────────────────────
const CORS = {
  'Access-Control-Allow-Origin': 'https://vicevault.live',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
};

function getCorsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const headers = {
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Content-Type': 'application/json',
  };
  // vicevault.linkwa.in is the old address; it now 301s to vicevault.live, but keep it allowed
  // so tabs left open on the old address can still reach the API.
  if (origin === 'https://vicevault.live' || origin === 'https://www.vicevault.live' || origin === 'https://vicevault.linkwa.in' || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else {
    headers['Access-Control-Allow-Origin'] = 'https://vicevault.live';
  }
  return headers;
}

// ─── CRYPTO HELPERS ────────────────────────────────────────
function toHex(buffer) {
  return Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function hmacHex(secret, message) {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return toHex(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── META CONVERSIONS API (server-side Purchase event) ─────
// Sends the Purchase to Meta from the server so ad optimisation still works when the
// browser Pixel is blocked. Uses the payment ID as event_id, the same ID the
// browser Pixel sends, so Meta counts the purchase once.
// Needs: META_PIXEL_ID (var) + META_CAPI_TOKEN (secret). Optional: META_TEST_EVENT_CODE.
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sendMetaPurchase(env, request, opts) {
  return sendMetaEvent(env, request, { ...opts, eventName: 'Purchase' });
}

// Lead = email signup. Lets Meta optimise on a cheap, frequent signal while purchases are few.
async function sendMetaLead(env, request, { email, eventId, fbp, fbc, sourceUrl, source }) {
  return sendMetaEvent(env, request, { eventName: 'Lead', email, eventId, fbp, fbc, sourceUrl, contentName: source });
}

async function sendMetaEvent(env, request, { eventName, email, value, tier, eventId, fbp, fbc, sourceUrl, contentName, clientIp, clientUa }) {
  if (!env.META_PIXEL_ID || !env.META_CAPI_TOKEN) return;
  try {
    const user_data = { em: [await sha256Hex(String(email).trim().toLowerCase())] };
    // Webhook calls pass the buyer's IP/UA saved at checkout; the request itself comes from the payment provider.
    const ip = clientIp !== undefined ? clientIp : request.headers.get('CF-Connecting-IP');
    const ua = clientUa !== undefined ? clientUa : request.headers.get('User-Agent');
    if (ip) user_data.client_ip_address = ip;
    if (ua) user_data.client_user_agent = ua;
    if (typeof fbp === 'string' && /^fb\.\d\.\d+\.\d+$/.test(fbp)) user_data.fbp = fbp;
    if (typeof fbc === 'string' && fbc.startsWith('fb.') && fbc.length < 500) user_data.fbc = fbc;

    const pageUrl = typeof sourceUrl === 'string' && sourceUrl.startsWith('https://vicevault.live/')
      ? sourceUrl.slice(0, 500) : 'https://vicevault.live/preorder';

    const custom_data = eventName === 'Purchase'
      ? { value, currency: 'INR', content_name: tier, content_ids: [tier], content_type: 'product' }
      : { content_name: contentName || 'newsletter' };
    const body = {
      data: [{
        event_name: eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: eventId,
        action_source: 'website',
        event_source_url: pageUrl,
        user_data,
        custom_data
      }]
    };
    if (env.META_TEST_EVENT_CODE) body.test_event_code = env.META_TEST_EVENT_CODE;

    const version = env.META_GRAPH_VERSION || 'v23.0';
    const res = await fetch(`https://graph.facebook.com/${version}/${env.META_PIXEL_ID}/events?access_token=${encodeURIComponent(env.META_CAPI_TOKEN)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) console.warn('Meta CAPI error', res.status, (await res.text()).slice(0, 300));
  } catch (e) {
    console.warn('Meta CAPI failed:', e.message); // never block a paid activation on tracking
  }
}

// ─── EMAIL: SENDING ─────────────────────────────────────────
// Every email goes through here. Returns true only when Resend accepted it, so callers never
// tell someone an email is coming when it was refused. Replies go to support@ (forwarded by
// Cloudflare Email Routing). The sending domain must be verified in Resend.
const SUPPORT_EMAIL = 'support@vicevault.live';
const DEFAULT_FROM = 'Vice Vault <noreply@vicevault.live>';

async function sendEmail(message, env) {
  if (!env.RESEND_API_KEY) { console.error('Email not sent: RESEND_API_KEY missing'); return false; }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.FROM_EMAIL || DEFAULT_FROM, reply_to: SUPPORT_EMAIL, ...message })
    });
    if (res.ok) return true;
    console.error('Resend refused email', res.status, (await res.text()).slice(0, 300));
  } catch (e) {
    console.error('Email send error:', e.message);
  }
  return false;
}

// ─── EMAIL: UNSUBSCRIBE LINKS ───────────────────────────────
// Signed so nobody can unsubscribe someone else by guessing their address.
async function unsubscribeSig(email, env) {
  const secret = getSessionSecret(env) || 'vv-unsubscribe';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret + ':unsub'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(email));
  return Array.from(new Uint8Array(sig)).slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function unsubscribeUrl(email, env) {
  return `https://vicevault.live/api/unsubscribe?e=${encodeURIComponent(email)}&s=${await unsubscribeSig(email, env)}`;
}

async function handleUnsubscribe(url, env) {
  const email = (url.searchParams.get('e') || '').toLowerCase().trim();
  const sig = url.searchParams.get('s') || '';
  const page = (title, msg) => new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} | Vice Vault</title></head>` +
    `<body style="margin:0;background:#07060d;color:#ede8df;font-family:Arial,sans-serif;display:grid;place-items:center;min-height:100vh;padding:24px">` +
    `<div style="max-width:440px;text-align:center"><h1 style="font-size:22px">${title}</h1><p style="color:#9a97ab;line-height:1.6">${msg}</p>` +
    `<a href="https://vicevault.live" style="color:#ff3d9a">Back to Vice Vault</a></div></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  if (!isValidEmail(email) || !timingSafeEqual(sig, await unsubscribeSig(email, env))) {
    return page('Link not valid', 'This unsubscribe link is incomplete. Reply to any Vice Vault email with "unsubscribe" and we will remove you.');
  }
  const rec = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
  if (rec) {
    const r = JSON.parse(rec);
    r.active = false; r.unsubscribedAt = new Date().toISOString();
    await env.VICE_VAULT_KV.put(`newsletter:${email}`, JSON.stringify(r));
  } else {
    await env.VICE_VAULT_KV.put(`newsletter:${email}`, JSON.stringify({ email, active: false, unsubscribedAt: new Date().toISOString() }));
  }
  return page("You're unsubscribed", 'You will not get any more Vice Vault emails. Payment receipts for purchases are still sent.');
}

// ─── EMAIL: FOLLOW-UP SEQUENCE ──────────────────────────────
// Queue keys sort by due time: "nurture:<13-digit ms>:<step>:<email>". The hourly cron sends what is due.
// Step 0 is only used to retry a cheat sheet that could not be sent at signup.
const NURTURE_MAX_TRIES = 5;
const NURTURE_STEPS = [
  { step: 1, afterDays: 2 },   // free beginner tips (value)
  { step: 2, afterDays: 5 }    // Vault Pass offer
];
const NURTURE_MAX_PER_RUN = 30; // Resend free tier = 100 emails/day; leave room for receipts and welcomes

// After the day-5 offer, everyone still subscribed gets one offer email a week (steps 3, 4, 5…),
// rotating through WEEKLY_OFFERS. It stops when they unsubscribe or have an active pass.
const WEEKLY_FIRST_STEP = 3;
const WEEKLY_SEND_HOUR_UTC = 13;   // 6:30pm IST
const WEEKLY_ENROL_HOUR_UTC = 4;   // once a day, 9:30am IST
const WEEKLY_ENROL_MAX = 150;      // per day, keeps KV use within one run's limits
const DAY_MS = 86400 * 1000;

// Days from now until the first weekly send hour at or after `ts`
function daysUntilWeeklySlot(ts, now = Date.now()) {
  const d = new Date(Math.max(ts, now));
  let slot = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), WEEKLY_SEND_HOUR_UTC);
  if (slot < d.getTime()) slot += DAY_MS;
  return (slot - now) / DAY_MS;
}

// Puts subscribers with nothing queued (they finished the sequence, or their pass ended) on the weekly
// offer. First sends are spread over 7 days so the list never goes out in one burst.
async function enrolWeeklyOffers(env) {
  const queued = new Set((await listAll(env, 'nurture:')).map(k => k.name.split(':').slice(3).join(':')));
  const keys = (await listAll(env, 'newsletter:')).filter(k => k.name !== 'newsletter:count');
  const now = Date.now();
  let n = 0;
  for (const k of keys) {
    if (n >= WEEKLY_ENROL_MAX) break;
    const email = k.name.slice('newsletter:'.length);
    if (queued.has(email)) continue;
    const rec = JSON.parse(await env.VICE_VAULT_KV.get(k.name) || 'null');
    if (!rec || rec.active === false) continue;
    const joined = Date.parse(rec.subscribedAt) || 0;
    if (now - joined < DAY_MS) continue; // just signed up: the normal sequence is starting
    const user = JSON.parse(await env.VICE_VAULT_KV.get(`user:${email}`) || 'null');
    if (user && hasActiveAccess(user)) continue;
    // At least a week after the day-5 offer
    const earliest = Math.max(now + (n % 7) * DAY_MS, joined + 12 * DAY_MS);
    await queueNurture(email, WEEKLY_FIRST_STEP, daysUntilWeeklySlot(earliest, now), env);
    n++;
  }
  return n;
}

async function queueNurture(email, step, afterDays, env, attempt = 1) {
  const due = Math.round(Date.now() + afterDays * 86400 * 1000);
  await env.VICE_VAULT_KV.put(`nurture:${String(due).padStart(13, '0')}:${step}:${email}`, String(attempt), { expirationTtl: 60 * 86400 });
}

// Sends the cheat sheet and starts the follow-ups; if it can't be sent now, the hourly cron retries it
async function startEmailSequence(email, env) {
  const sent = await sendWelcomeEmail(email, null, env, 'newsletter');
  if (sent) {
    await markCheatSheetSent(email, env);
    await queueNurture(email, NURTURE_STEPS[0].step, NURTURE_STEPS[0].afterDays, env);
  } else {
    await queueNurture(email, 0, 1 / 24, env);
  }
  return sent;
}

async function markCheatSheetSent(email, env) {
  const rec = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
  if (!rec) return;
  await env.VICE_VAULT_KV.put(`newsletter:${email}`, JSON.stringify({ ...JSON.parse(rec), cheatSheetSentAt: new Date().toISOString() }));
}

async function runNurture(env) {
  if (!env.RESEND_API_KEY) return;
  const now = String(Date.now()).padStart(13, '0');
  const list = await env.VICE_VAULT_KV.list({ prefix: 'nurture:', limit: 200 });
  let sent = 0;
  for (const k of list.keys) {
    const [, due, stepStr, ...rest] = k.name.split(':');
    if (due > now) break; // keys are sorted by due time
    if (sent >= NURTURE_MAX_PER_RUN) break;
    const email = rest.join(':');
    const step = parseInt(stepStr, 10);
    const attempt = parseInt(await env.VICE_VAULT_KV.get(k.name), 10) || 1;
    await env.VICE_VAULT_KV.delete(k.name);

    const rec = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
    if (!rec || JSON.parse(rec).active === false) continue;          // unsubscribed
    const userStr = await env.VICE_VAULT_KV.get(`user:${email}`);
    if (userStr && hasActiveAccess(JSON.parse(userStr))) continue;   // already a paying member

    const ok = step === 0
      ? await sendWelcomeEmail(email, null, env, 'newsletter')
      : await sendNurtureEmail(email, step, env);
    sent++;
    if (!ok) {
      // Keep the same step and try again later instead of skipping it
      if (attempt < NURTURE_MAX_TRIES) await queueNurture(email, step, 0.25, env, attempt + 1);
      continue;
    }
    if (step === 0) await markCheatSheetSent(email, env);
    const next = NURTURE_STEPS.find(s => s.step === step + 1);
    if (next) {
      const prev = NURTURE_STEPS.find(s => s.step === step);
      await queueNurture(email, next.step, next.afterDays - (prev ? prev.afterDays : 0), env);
    } else if (step >= WEEKLY_FIRST_STEP - 1) {
      // 6.5 days, then the next send hour: keeps the weekly email on the same weekday
      await queueNurture(email, step + 1, daysUntilWeeklySlot(Date.now() + 6.5 * DAY_MS), env);
    }
  }
}

async function sendNurtureEmail(email, step, env) {
  const unsub = await unsubscribeUrl(email, env);
  let subject, html;
  if (step === 1) {
    subject = 'The GTA 6 mistake that costs new players all their cash';
    html = nurtureTipsHTML(unsub);
  } else if (step < WEEKLY_FIRST_STEP) {
    subject = `Every Vice Vault guide for ₹${VAULT_PASS_PRICE_INR} a month`;
    html = nurtureOfferHTML(unsub);
  } else {
    const offer = WEEKLY_OFFERS[(step - WEEKLY_FIRST_STEP) % WEEKLY_OFFERS.length];
    subject = offer.subject;
    html = weeklyOfferHTML(offer, unsub);
  }
  return sendEmail({
    to: email, subject, html,
    headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
  }, env);
}

function b64urlEncode(str) {
  return btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return decodeURIComponent(escape(atob(s)));
}

// ─── SESSION TOKENS ────────────────────────────────────────
// Stateless signed tokens: base64url({e: email, exp}) + "." + HMAC-SHA256.
// The server derives the user's identity ONLY from a valid token — never from
// an email address sent in the request body.
const SESSION_TTL_SECONDS = 30 * 86400; // 30 days

function getSessionSecret(env) {
  return env.SESSION_SECRET || env.ADMIN_SECRET || null;
}

async function createSessionToken(email, env) {
  const secret = getSessionSecret(env);
  if (!secret) throw new Error('Server auth is not configured (SESSION_SECRET missing)');
  const payload = b64urlEncode(JSON.stringify({ e: email, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS }));
  const sig = await hmacHex(secret, 'session.' + payload);
  return `${payload}.${sig}`;
}

async function verifySessionToken(token, env) {
  const secret = getSessionSecret(env);
  if (!secret || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = await hmacHex(secret, 'session.' + payload);
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const data = JSON.parse(b64urlDecode(payload));
    if (!data.e || !data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return String(data.e).toLowerCase().trim();
  } catch (e) {
    return null;
  }
}

async function getSessionEmail(request, env) {
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  return verifySessionToken(match[1].trim(), env);
}

function isAdminEmail(email, env) {
  return !!(email && env.ADMIN_EMAIL && email === env.ADMIN_EMAIL.toLowerCase().trim());
}

// Paid access is decided by the paid-until date, never by the `subscribed` flag alone.
// Card members (Gumroad membership) renew automatically each month; UPI members pay again
// each month after a reminder email. After the paid period ends the member keeps access for
// a 7-day grace period, then it ends. `subscribed` only means "has not cancelled".
const GRACE_DAYS = 7;

function hasActiveAccess(user) {
  if (!user) return false;
  const expiresAt = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null;
  if (!expiresAt || isNaN(expiresAt.getTime())) {
    return user.subscribed === true; // access granted by admin with no end date
  }
  return Date.now() <= expiresAt.getTime() + GRACE_DAYS * 86400 * 1000;
}

// Strip secrets (password hash etc.) before sending a user record to a browser.
// `subscribed` is replaced by the real access state so the browser never sees stale access.
function publicUser(user) {
  if (!user) return null;
  const { passwordHash, passwordSalt, ...rest } = user;
  rest.subscribed = hasActiveAccess(user);
  return rest;
}

// Standard response for every successful sign-in: safe user + fresh session token.
// Admins get isAdmin + adminToken (the same session token) so admin.html keeps working.
async function authSuccess(user, env) {
  const sessionToken = await createSessionToken(user.email, env);
  const out = publicUser(user);
  if (isAdminEmail(user.email, env)) {
    out.isAdmin = true;
    out.adminToken = sessionToken;
  }
  return json({ success: true, user: out, sessionToken });
}

// ─── PASSWORD HASHING (PBKDF2, salted) ─────────────────────
const PBKDF2_ITERATIONS = 100000; // Workers runtime maximum

async function pbkdf2Hex(password, saltHex) {
  const encoder = new TextEncoder();
  const salt = new Uint8Array(saltHex.match(/.{2}/g).map(h => parseInt(h, 16)));
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, keyMaterial, 256
  );
  return toHex(bits);
}

async function createPasswordHash(password) {
  const saltHex = toHex(crypto.getRandomValues(new Uint8Array(16)));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${saltHex}$${await pbkdf2Hex(password, saltHex)}`;
}

// Returns { ok, needsUpgrade }. Legacy accounts stored an unsalted SHA-256 hex digest.
async function verifyPassword(password, stored) {
  if (!stored) return { ok: false };
  if (stored.startsWith('pbkdf2$')) {
    const [, , saltHex, hash] = stored.split('$');
    return { ok: timingSafeEqual(await pbkdf2Hex(password, saltHex), hash), needsUpgrade: false };
  }
  const legacy = toHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password)));
  return { ok: timingSafeEqual(legacy, stored), needsUpgrade: true };
}

// ─── MAIN HANDLER ──────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const corsHeaders = getCorsHeaders(request);

    // Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    let response;
    // Route
    if (url.pathname === '/api/waitlist' && request.method === 'POST') {
      response = await handleWaitlist(request, env);
    } else if (url.pathname === '/api/newsletter' && request.method === 'POST') {
      response = await handleNewsletter(request, env);
    } else if (url.pathname === '/api/unsubscribe' && (request.method === 'GET' || request.method === 'POST')) {
      return await handleUnsubscribe(url, env); // HTML page, returned as-is
    } else if (url.pathname === '/api/founders' && request.method === 'GET') {
      response = await handleFounders(env);
    } else if (url.pathname === '/api/stats' && request.method === 'GET') {
      response = await handleStats(env);
    } else if (url.pathname === '/api/auth/send-otp' && request.method === 'POST') {
      response = await handleSendOTP(request, env);
    } else if (url.pathname === '/api/auth/verify-otp' && request.method === 'POST') {
      response = await handleVerifyOTP(request, env);
    } else if (url.pathname === '/api/auth/google' && request.method === 'POST') {
      response = await handleGoogleAuth(request, env);
    } else if (url.pathname === '/api/auth/discord' && request.method === 'POST') {
      response = await handleDiscordAuth(request, env);
    } else if (url.pathname === '/api/auth/register' && request.method === 'POST') {
      response = await handleRegister(request, env);
    } else if (url.pathname === '/api/auth/login' && request.method === 'POST') {
      response = await handleLogin(request, env);
    } else if (url.pathname === '/api/auth/cancel-subscription' && request.method === 'POST') {
      response = await handleCancelSubscription(request, env);
    } else if (url.pathname === '/api/auth/status' && request.method === 'POST') {
      response = await handleUserStatus(request, env);
    } else if (url.pathname === '/api/vault/content' && request.method === 'GET') {
      response = await handleVaultContent(request, env);
    } else if (url.pathname === '/api/pay/gumroad/checkout' && request.method === 'POST') {
      response = await handleGumroadCheckout(request, env);
    } else if (url.pathname === '/api/pay/gumroad/ping' && request.method === 'POST') {
      response = await handleGumroadPing(request, env);
    } else if (url.pathname === '/api/pay/upi/info' && request.method === 'POST') {
      response = await handleUpiInfo(request, env);
    } else if (url.pathname === '/api/pay/upi/submit' && request.method === 'POST') {
      response = await handleUpiSubmit(request, env);
    } else if (url.pathname === '/api/pay/upi/status' && request.method === 'POST') {
      response = await handleUpiStatus(request, env);
    } else if (url.pathname.startsWith('/api/admin/')) {
      if (!getSessionSecret(env) || !env.ADMIN_EMAIL) {
        response = json({ error: 'Admin configuration missing' }, 500);
      } else {
        const sessionEmail = await getSessionEmail(request, env);
        if (!isAdminEmail(sessionEmail, env)) {
          response = json({ error: 'Unauthorized' }, 401);
        } else {
          if (url.pathname === '/api/admin/stats' && request.method === 'GET') {
            response = await handleAdminStats(env);
          } else if (url.pathname === '/api/admin/users' && request.method === 'GET') {
            response = await handleAdminUsers(env);
          } else if (url.pathname === '/api/admin/waitlist' && request.method === 'GET') {
            response = await handleAdminWaitlist(env);
          } else if (url.pathname === '/api/admin/update-user' && request.method === 'POST') {
            response = await handleAdminUpdateUser(request, env);
          } else if (url.pathname === '/api/admin/delete-user' && request.method === 'POST') {
            response = await handleAdminDeleteUser(request, env);
          } else if (url.pathname === '/api/admin/remove-founder' && request.method === 'POST') {
            response = await handleAdminRemoveFounder(request, env);
          } else if (url.pathname === '/api/admin/upi-claims' && request.method === 'GET') {
            response = await handleAdminUpiClaims(env);
          } else if (url.pathname === '/api/admin/upi-decide' && request.method === 'POST') {
            response = await handleAdminUpiDecide(request, env);
          } else {
            response = json({ error: 'Not found' }, 404);
          }
        }
      }
    } else {
      response = json({ error: 'Not found' }, 404);
    }

    // Inject dynamic CORS headers
    const newHeaders = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders)) {
      newHeaders.set(key, value);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncDiscordRoles(env));
    ctx.waitUntil((async () => {
      if (new Date(event.scheduledTime).getUTCHours() === WEEKLY_ENROL_HOUR_UTC) {
        try { await enrolWeeklyOffers(env); } catch (e) { console.error('Weekly offer enrolment failed:', e.message); }
      }
      await runNurture(env);
    })());
    ctx.waitUntil(runRenewalReminders(env));
    ctx.waitUntil(getFounderRoleId(env)); // makes sure the Founding Member role exists (no-op once created)
  }
};

// ─── WAITLIST HANDLER ──────────────────────────────────────
async function handleWaitlist(request, env) {
  try {
    const body = await request.json();
    const email = (body.email || '').toLowerCase().trim();

    // Validate
    if (!isValidEmail(email)) {
      return json({ error: 'Invalid email address' }, 400);
    }

    // Check duplicate
    const existing = await env.VICE_VAULT_KV.get(`waitlist:${email}`);
    if (existing) {
      const data = JSON.parse(existing);
      return json({
        success: true,
        duplicate: true,
        position: data.position,
        message: "You're already on the list!",
      });
    }

    // Real count of stored signups (the old stored counter was seeded with an inflated number)
    const count = await realWaitlistCount(env);
    const position = count + 1;

    // Store subscriber
    const subscriber = {
      email,
      position,
      joinedAt: new Date().toISOString(),
      source: body.source || 'website',
      tier: body.tier || null,
    };

    await env.VICE_VAULT_KV.put(`waitlist:${email}`, JSON.stringify(subscriber));
    await env.VICE_VAULT_KV.put('waitlist:count', String(position));

    // Also add to newsletter list
    await env.VICE_VAULT_KV.put(`newsletter:${email}`, JSON.stringify({
      email,
      subscribedAt: new Date().toISOString(),
      source: 'waitlist',
      active: true,
    }));

    // Send welcome email (the cheat sheet) and start the follow-up sequence
    const sent = await startEmailSequence(email, env);

    // Notify admin every 100 signups
    if (position % 100 === 0) {
      await sendAdminNotification(position, env);
    }

    // Send Discord Webhook
    if (env.DISCORD_WEBHOOK_URL) {
      try {
        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: "⏳ New Waitlist Sign-up",
              color: 13935410, // 0xd4a332 in decimal
              fields: [
                { name: "Email", value: email, inline: true },
                { name: "Position", value: `#${position?.toLocaleString()}`, inline: true }
              ],
              timestamp: new Date().toISOString()
            }]
          })
        });
      } catch(err) { console.error("Webhook error:", err); }
    }

    return json({
      success: true,
      position,
      message: sent ? "You're on the list! Check your email." : "You're on the list! Your email is delayed, but we'll keep trying.",
    });

  } catch (err) {
    console.error('Waitlist error:', err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}

// ─── FOUNDING MEMBERS ───────────────────────────────────────
// Real scarcity: the first FOUNDER_LIMIT paying members get a lifetime Founding Member role.
// One KV record per founder ("founder:<email>"); the count shown on the site is counted from them.
const FOUNDER_LIMIT = 100;

async function founderCount(env) {
  let n = 0, cursor;
  do {
    const page = await env.VICE_VAULT_KV.list({ prefix: 'founder:', cursor });
    n += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return n;
}

// Returns the founder number if a spot was claimed, or 0 if all spots are taken
async function claimFounderSpot(email, env) {
  const existing = await env.VICE_VAULT_KV.get(`founder:${email}`);
  if (existing) return JSON.parse(existing).n;
  const taken = await founderCount(env);
  if (taken >= FOUNDER_LIMIT) return 0;
  const n = taken + 1;
  await env.VICE_VAULT_KV.put(`founder:${email}`, JSON.stringify({ n, at: new Date().toISOString() }));
  return n;
}

async function handleFounders(env) {
  const taken = await founderCount(env);
  return json({ limit: FOUNDER_LIMIT, taken: Math.min(taken, FOUNDER_LIMIT), left: Math.max(0, FOUNDER_LIMIT - taken) });
}

// The "Founding Member" Discord role: DISCORD_FOUNDER_ROLE_ID if set, otherwise the role the bot
// created earlier (ID kept in KV), otherwise the bot creates it now. Needs the bot's Manage Roles permission.
async function getFounderRoleId(env) {
  if (env.DISCORD_FOUNDER_ROLE_ID) return env.DISCORD_FOUNDER_ROLE_ID;
  const saved = await env.VICE_VAULT_KV.get('config:discord_founder_role_id');
  if (saved) return saved;
  if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return null;
  try {
    const headers = { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' };
    // Reuse a role with that name if someone already made one
    const list = await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/roles`, { headers });
    if (list.ok) {
      const existing = (await list.json()).find(r => r.name === 'Founding Member');
      if (existing) {
        await env.VICE_VAULT_KV.put('config:discord_founder_role_id', existing.id);
        return existing.id;
      }
    }
    const res = await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/roles`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'Founding Member', color: 0xF5A623, hoist: true, mentionable: false })
    });
    if (!res.ok) {
      console.error('Founder role create failed', res.status, await res.text());
      return null;
    }
    const role = await res.json();
    await env.VICE_VAULT_KV.put('config:discord_founder_role_id', role.id);
    return role.id;
  } catch (e) {
    console.error('Founder role error:', e.message);
    return null;
  }
}

async function addDiscordRole(discordUserId, roleId, env) {
  if (!discordUserId || !roleId || !env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return;
  try {
    await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${discordUserId}/roles/${roleId}`, {
      method: 'PUT', headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
    });
  } catch (e) { console.error('Discord role error:', e.message); }
}

// Counts the actual waitlist records instead of trusting the stored counter
async function realWaitlistCount(env) {
  let n = 0, cursor;
  do {
    const page = await env.VICE_VAULT_KV.list({ prefix: 'waitlist:', cursor });
    n += page.keys.filter(k => k.name !== 'waitlist:count').length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return n;
}

// ─── NEWSLETTER HANDLER ─────────────────────────────────────
const CHEAT_SHEET_SENT_MSG = 'Done! The cheat sheet is on its way to your inbox. Check spam if you don\'t see it.';
const CHEAT_SHEET_LATE_MSG = "You're signed up, but the email is delayed. We'll keep trying; all the codes are on the cheat codes page right now.";

async function handleNewsletter(request, env) {
  try {
    const body = await request.json();
    const email = (body.email || '').toLowerCase().trim();

    if (!isValidEmail(email)) {
      return json({ error: 'Invalid email address' }, 400);
    }

    const existing = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
    if (existing && JSON.parse(existing).active !== false) {
      // Signed up before but the cheat sheet never went out: send it now that they've asked again
      if (!JSON.parse(existing).cheatSheetSentAt) {
        const resent = await sendWelcomeEmail(email, null, env, 'newsletter');
        if (resent) await markCheatSheetSent(email, env);
        return json({ success: true, duplicate: true, message: resent ? CHEAT_SHEET_SENT_MSG : CHEAT_SHEET_LATE_MSG });
      }
      return json({ success: true, duplicate: true, message: "You're already subscribed. Check your inbox (and spam folder) for the cheat sheet." });
    }

    const source = String(body.source || 'newsletter-form').slice(0, 40);
    const subscriber = {
      email,
      subscribedAt: new Date().toISOString(),
      source,
      active: true,
    };

    await env.VICE_VAULT_KV.put(`newsletter:${email}`, JSON.stringify(subscriber));

    // Get + increment newsletter count (only for brand-new addresses)
    if (!existing) {
      const nlCountRaw = await env.VICE_VAULT_KV.get('newsletter:count');
      const nlCount = nlCountRaw ? parseInt(nlCountRaw) + 1 : 1;
      await env.VICE_VAULT_KV.put('newsletter:count', String(nlCount));
    }

    // Welcome email = the cheat sheet, then the follow-up sequence
    const sent = await startEmailSequence(email, env);

    // Report the signup to Meta (server side, same event ID as the browser Pixel)
    if (typeof body.eventId === 'string' && body.eventId.length <= 64) {
      await sendMetaLead(env, request, { email, eventId: body.eventId, fbp: body.fbp, fbc: body.fbc, sourceUrl: body.sourceUrl, source });
    }

    return json({
      success: true,
      message: sent ? CHEAT_SHEET_SENT_MSG : CHEAT_SHEET_LATE_MSG,
    });

  } catch (err) {
    console.error('Newsletter error:', err);
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
}

// ─── STATS HANDLER ─────────────────────────────────────────
async function handleStats(env) {
  try {
    const wlCount = String(await realWaitlistCount(env));
    const nlCount = await env.VICE_VAULT_KV.get('newsletter:count') || '0';
    return json({ waitlist: parseInt(wlCount), newsletter: parseInt(nlCount) });
  } catch {
    return json({ waitlist: 0, newsletter: 0 });
  }
}

// ─── SEND WELCOME EMAIL ─────────────────────────────────────
async function sendWelcomeEmail(email, details, env, type) {
  const isPremium = type === 'premium';
  
  let subject = 'Your GTA 6 cheat sheet: all 18 known codes 🎮';
  if (isPremium) {
    subject = 'Your Vault Pass is active — welcome to Vice Vault 🔑';
  }

  // Waitlist and newsletter signups both get the cheat sheet; purchases get the receipt-style welcome
  const unsub = isPremium ? null : await unsubscribeUrl(email, env);
  const html = isPremium ? premiumEmailHTML(details && details.tier, details && details.autoRenew) : cheatSheetEmailHTML(unsub);
  const extraHeaders = unsub ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined;

  return sendEmail({ to: email, subject, html, ...(extraHeaders ? { headers: extraHeaders } : {}) }, env);
}

// ─── ADMIN NOTIFICATION ─────────────────────────────────────
async function sendAdminNotification(count, env) {
  if (!env.ADMIN_EMAIL) return;
  await sendEmail({
    to: env.ADMIN_EMAIL,
    subject: `🎯 Vice Vault waitlist hit ${count.toLocaleString()} signups`,
    html: `<p>Vice Vault waitlist just crossed <strong>${count.toLocaleString()}</strong> signups. Keep going!</p>`,
  }, env);
}

// ─── EMAIL TEMPLATES ────────────────────────────────────────
// Every fact in these emails is already published on the site (cheat-codes, beginner guide).
const CHEAT_SHEET = [
  ['$250,000', 'U R D L U L D R'], ['Body Armor', 'D U L U U U U U D D'], ['Unlimited Focus', 'D U U D U D U D U R'],
  ['Max Ammo', 'D U R D L L U U D L'], ['Infinite Ammo', 'D U R D L L U D D D'], ['No Reload', 'D U R D L L U D D U'],
  ['Raise Wanted Level', 'L D R D U R U'], ['Raise Heat Level', 'L D R D U D U'], ['Attack Force', 'D U L L R D D U D'],
  ['Exploding Balls', 'D U L L R D D U R'], ['Vehicle Force', 'D U L L R D L U D'], ['Maibatsu Boomazoom', 'L U R D L L U L'],
  ['MTL Pumper', 'L U R D L R R U'], ['HVY Bulldozer', 'L U R D L R R D'], ['Cycle Weather', 'D R U D R U R'],
  ['Cataclysm filter', 'D D U R R U L L R R'], ['Dollhouse filter', 'D D U R R U L L D R'], ['Faded Glory filter', 'D D U R R U L L L R']
];
const ARROW = { U: '↑', D: '↓', L: '←', R: '→' };

function emailLayout(inner, unsubUrl, reason) {
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#07060d;font-family:Arial,Helvetica,sans-serif;color:#ede8df">
<div style="max-width:560px;margin:0 auto;padding:32px 18px">
  <div style="font-size:24px;font-weight:900;letter-spacing:3px;margin-bottom:24px;font-family:Impact,Arial,sans-serif"><span style="color:#ede8df">VICE</span> <span style="color:#ff3d9a">VAULT</span></div>
  ${inner}
  <div style="font-size:11px;color:#6b6880;text-align:center;line-height:1.7;margin-top:28px;border-top:1px solid #1d1b2b;padding-top:16px">
    Fan-made guide. Not affiliated with Rockstar Games or Take-Two Interactive.<br>
    ${reason}<br>
    <a href="${unsubUrl}" style="color:#9a97ab">Unsubscribe</a>
  </div>
</div></body></html>`;
}

const EMAIL_BTN = 'display:inline-block;background:#ff3d9a;color:#ffffff;font-weight:800;text-decoration:none;padding:14px 28px;border-radius:999px;font-size:14px;letter-spacing:1px;text-transform:uppercase';

function cheatSheetEmailHTML(unsubUrl) {
  const rows = CHEAT_SHEET.map(([name, code]) =>
    `<tr><td style="padding:8px 10px;border-bottom:1px solid #1d1b2b;font-size:14px;color:#ede8df">${name}</td>` +
    `<td style="padding:8px 10px;border-bottom:1px solid #1d1b2b;font-size:16px;letter-spacing:3px;color:#ffffff;white-space:nowrap;text-align:right">${code.split(' ').map(c => ARROW[c]).join('')}</td></tr>`).join('');
  return emailLayout(`
  <h1 style="font-size:22px;margin:0 0 8px">Your GTA 6 cheat sheet</h1>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:0 0 18px">All 18 cheat inputs found so far. Same D-pad sequence on PS5 and Xbox.</p>
  <div style="background:#0f0d1c;border:1px solid #26233a;border-radius:10px;padding:14px 16px;margin-bottom:18px;font-size:13px;color:#b9b6c8;line-height:1.7">
    <strong style="color:#ffffff">How to enter:</strong> press D-pad Up to take out the phone, hold <strong style="color:#ffffff">L1 + R1</strong> (LB + RB on Xbox), then enter the sequence.<br>
    <strong style="color:#ffffff">Unlock:</strong> cheats only work after you finish the story.<br>
    <strong style="color:#ffffff">Heads up:</strong> a cheat disables saving and trophies for that session, so save first.
  </div>
  <table role="presentation" style="width:100%;border-collapse:collapse;background:#0f0d1c;border:1px solid #26233a;border-radius:10px">${rows}</table>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:18px 0">The full list of all 61 cheats, with each one's unlock challenge, is on the site.</p>
  <p style="text-align:center;margin:22px 0"><a href="https://vicevault.live/cheat-codes?utm_source=email&utm_medium=nurture&utm_campaign=cheat-sheet" style="${EMAIL_BTN}">See all 61 cheats</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">In two days we'll send you the beginner tips that stop you losing your cash early on.</p>`,
    unsubUrl, "You're getting this because you asked for the Vice Vault cheat sheet.");
}

function nurtureTipsHTML(unsubUrl) {
  return emailLayout(`
  <h1 style="font-size:22px;margin:0 0 8px">The mistake that costs new players all their cash</h1>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:0 0 16px">Cash you're carrying in GTA 6 is gone if you die or get busted. Three things to do from the start:</p>
  <div style="background:#0f0d1c;border:1px solid #26233a;border-radius:10px;padding:16px 18px;font-size:14px;color:#ede8df;line-height:1.7">
    <p style="margin:0 0 12px"><strong style="color:#ff3d9a">1.</strong> Until you can bank it, hide cash in the <strong>stash under the floor of Jason's bedroom</strong>.</p>
    <p style="margin:0 0 12px"><strong style="color:#ff3d9a">2.</strong> A bank account opens with the <strong>Buck Me</strong> mission in Chapter 1. After that, deposit regularly.</p>
    <p style="margin:0"><strong style="color:#ff3d9a">3.</strong> Guns you buy stay with you after death; pickups don't, unless you store them in your personal car's trunk.</p>
  </div>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:18px 0">The beginner's guide has five more tips, with the sources for every fact. The first three are free to read; members get all eight.</p>
  <p style="text-align:center;margin:22px 0"><a href="https://vicevault.live/gta-6-beginners-guide-tips?utm_source=email&utm_medium=nurture&utm_campaign=tips" style="${EMAIL_BTN}">Read the beginner's guide</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">Members also get the early-money guide, the wanted &amp; heat guide and the verified locations board, all in one dashboard.</p>`,
    unsubUrl, "You're getting this because you asked for the Vice Vault cheat sheet.");
}

function nurtureOfferHTML(unsubUrl) {
  return emailLayout(`
  <h1 style="font-size:22px;margin:0 0 8px">Every Vice Vault guide for ₹${VAULT_PASS_PRICE_INR} a month</h1>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:0 0 16px">One Vault Pass, everything unlocked, cancel anytime.</p>
  <div style="background:#0f0d1c;border:1px solid #26233a;border-radius:10px;padding:16px 18px;font-size:14px;color:#ede8df;line-height:1.8">
    ✓ Every guide in the vault, plus each new one as it's published<br>
    ✓ Early money, wanted level &amp; heat and story structure guides<br>
    ✓ Full cheat vault: all 61 cheats with unlock challenges<br>
    ✓ Tell us which topics to cover next<br>
    ✓ Discord crew channel
  </div>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:16px 0">Every fact is checked against at least two released-game sources before we publish it. Pay by card and it renews monthly until you cancel, or pay by UPI each month. Cancel anytime.</p>
  <p style="text-align:center;margin:22px 0"><a href="https://vicevault.live/signup?utm_source=email&utm_medium=nurture&utm_campaign=vault-pass-offer" style="${EMAIL_BTN}">Get the Vault Pass — ₹${VAULT_PASS_PRICE_INR}/month</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">Want to see everything first? <a href="https://vicevault.live/preorder?utm_source=email&utm_medium=nurture&utm_campaign=vault-pass-offer" style="color:#ff3d9a">See what's inside</a>.</p>`,
    unsubUrl, "You're getting this because you asked for the Vice Vault cheat sheet. After this, we send one email a week.");
}

// Weekly offers: one useful tip from the sourced guides, then the Vault Pass.
// CONTENT RULE: only facts that are already in VAULT_CONTENT.
const WEEKLY_OFFERS = [
  {
    id: 'wanted', subject: 'How to lose the cops in GTA 6',
    title: 'Lost the cops, but the stars came back?',
    intro: 'Police keep searching the area where they last saw you. Get spotted there again too soon and your wanted level returns.',
    points: ['<strong>Break line of sight.</strong> Alleys, climbing and vaulting on foot work well.',
      '<strong>Leave the search zone</strong> marked on your map.',
      '<strong>Change what they know.</strong> Swap your outfit and car, or split Jason and Lucia up.'],
    more: 'The full wanted level and heat guide is in the Vault Pass, with the sources for every fact.'
  },
  {
    id: 'money', subject: 'Two early ways to make money in GTA 6',
    title: 'Low on cash early in the story?',
    intro: 'Two methods that more than one released-game guide agrees on:',
    points: ["<strong>Kenton's treasure dives</strong> in Key Lento. He buys the valuables you recover from wrecks, and it's low risk.",
      '<strong>Stolen cars, from Chapter 2.</strong> Moses in Port Gellhorn buys them. Check the value in the WAiNK app first.'],
    more: 'The early money guide in the Vault Pass covers the rest, including an easy stash of cash you can miss in Chapter 1.'
  },
  {
    id: 'saves', subject: "GTA 6 missions can't be replayed. Save first.",
    title: "You can't replay GTA 6 story missions",
    intro: 'Once a story mission is done, the only way back is an older save.',
    points: ['<strong>Save by hand</strong> at the start and end of each chapter: pause menu, Game, Save Game.',
      "<strong>Take optional missions when they appear.</strong> Some are time-limited and disappear."],
    more: 'The story structure guide in the Vault Pass lists mission counts for all five chapters and the Chapter 1 order, with no plot spoilers.'
  },
  {
    id: 'inside', subject: "What's inside the Vault Pass",
    title: "What you get with the Vault Pass",
    intro: 'Everything on Vice Vault, unlocked:',
    points: ['<strong>Four member guides:</strong> beginner essentials, early money, wanted level and heat, and story structure.',
      '<strong>All 61 cheats</strong> with their unlock challenges.',
      '<strong>The verified locations board</strong> and the Discord crew channel.',
      '<strong>A say in what we cover next,</strong> and each new guide as it\'s published.'],
    more: 'We check every fact against at least two released-game sources before publishing it.'
  }
];

function weeklyOfferHTML(offer, unsubUrl) {
  const utm = `utm_source=email&utm_medium=weekly&utm_campaign=offer-${offer.id}`;
  return emailLayout(`
  <h1 style="font-size:22px;margin:0 0 8px">${offer.title}</h1>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:0 0 16px">${offer.intro}</p>
  <div style="background:#0f0d1c;border:1px solid #26233a;border-radius:10px;padding:16px 18px;font-size:14px;color:#ede8df;line-height:1.7">
    ${offer.points.map((t, i) => `<p style="margin:${i ? '12px' : '0'} 0 0">${t}</p>`).join('')}
  </div>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:16px 0">${offer.more}</p>
  <p style="text-align:center;margin:22px 0"><a href="https://vicevault.live/signup?${utm}" style="${EMAIL_BTN}">Get the Vault Pass — ₹${VAULT_PASS_PRICE_INR}/month</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">Cards renew monthly until you cancel. UPI is paid month by month. <a href="https://vicevault.live/preorder?${utm}" style="color:#ff3d9a">See what's inside</a>.</p>`,
    unsubUrl, "You're getting this weekly email because you asked for the Vice Vault cheat sheet.");
}

function premiumEmailHTML(tier, autoRenew) {
  const tierName = 'Vault Pass';
  const priceLabel = `₹${VAULT_PASS_PRICE_INR} a month`;
  const renewLine = autoRenew
    ? 'renews monthly by card'
    : 'pay again each month by UPI';
  const renewNote = autoRenew
    ? 'Your card renews automatically each month. Cancel anytime with the "Manage membership" link in your Gumroad receipt; you keep access until the end of the month you paid for.'
    : "Your pass lasts 30 days. We'll email you a few days before it ends so you can pay for the next month by UPI. Nothing is charged automatically.";
  const badgeColor = tier === 'elite' ? '#00a3ff' : (tier === 'soldier' ? '#7a788a' : '#0070f3');

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Welcome to Vice Vault</title></head>
<body style="background-color:#030308;color:#ede8df;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:40px 20px;text-align:center">
  <div style="max-width:520px;margin:0 auto;background-color:#131320;border:1px solid rgba(255,255,255,0.07);border-radius:6px;padding:40px 30px;box-shadow:0 10px 30px rgba(0,0,0,0.5)">
    <div style="font-size:1.6rem;font-weight:900;letter-spacing:4px;color:#ffffff;margin-bottom:30px;font-family:'Impact',sans-serif">
      <span style="color:#0070f3">VICE</span>VAULT
    </div>
    <div style="font-size:45px;margin-bottom:20px">👑</div>
    <h1 style="font-size:22px;font-weight:800;color:#ffffff;margin:0 0 10px 0;text-transform:uppercase;letter-spacing:1px">Access Granted</h1>
    <p style="font-size:13px;color:#7a788a;line-height:1.6;margin:0 0 25px 0">Payment confirmed — your Vice Vault access is live right now.</p>
    <div style="background-color:#0d0d18;border:1px solid rgba(255,255,255,0.05);border-radius:4px;padding:18px;margin-bottom:30px;text-align:center">
      <div style="font-size:10px;font-weight:800;letter-spacing:2px;color:#7a788a;text-transform:uppercase;margin-bottom:5px">Active Plan</div>
      <div style="font-size:18px;font-weight:800;color:${badgeColor};text-transform:uppercase;margin-bottom:3px">${tierName}</div>
      <div style="font-size:12px;color:#7a788a">${priceLabel} · ${renewLine}</div>
    </div>
    <h2 style="font-size:13px;font-weight:800;color:#ffffff;margin:0 0 15px 0;text-transform:uppercase;letter-spacing:1px;text-align:left;border-bottom:1px solid rgba(255,255,255,0.05);padding-bottom:8px">Next Steps</h2>
    <div style="text-align:left;margin-bottom:20px">
      <div style="font-size:13px;font-weight:700;color:#ffffff;margin-bottom:3px">1. Access your Dashboard 🗺️</div>
      <p style="font-size:12px;color:#7a788a;line-height:1.6;margin:0">Log in to read the sourced guides, the full cheat vault and the verified locations board.</p>
    </div>
    <div style="text-align:left;margin-bottom:30px">
      <div style="font-size:13px;font-weight:700;color:#ffffff;margin-bottom:3px">2. Connect your Discord 🎮</div>
      <p style="font-size:12px;color:#7a788a;line-height:1.6;margin:0">Link Discord in your account settings to instantly receive your premium crew roles and access locked crew-only channels.</p>
    </div>
    <a href="https://vicevault.live/dashboard" style="display:inline-block;background-color:#0070f3;color:#030308;font-size:13px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;padding:14px 35px;border-radius:2px;text-decoration:none;margin-bottom:30px">Go to Dashboard →</a>
    <div style="font-size:11px;color:#7a788a;border-top:1px solid rgba(255,255,255,0.05);padding-top:20px;line-height:1.6;text-align:center">
      Got questions? Hit us up at ${SUPPORT_EMAIL}. ${renewNote}
    </div>
  </div>
</body>
</html>`;
}

// ─── HELPERS ────────────────────────────────────────────────
function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

// ─── AUTHENTICATION HANDLERS ────────────────────────────────
async function handleSendOTP(request, env) {
  try {
    const { email } = await request.json();
    const cleanEmail = (email || '').toLowerCase().trim();
    if (!isValidEmail(cleanEmail)) {
      return json({ error: 'Invalid email address' }, 400);
    }

    // Basic resend throttle: one code per email per minute (matches the signup page countdown)
    if (await env.VICE_VAULT_KV.get(`otp_cooldown:${cleanEmail}`)) {
      return json({ error: 'Please wait a minute before requesting another code.' }, 429);
    }

    // Generate cryptographically random 6-digit OTP
    const otp = (100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)).toString();

    // Save in KV with TTL 300 seconds (5 minutes); a new code resets the attempt counter
    await env.VICE_VAULT_KV.put(`otp:${cleanEmail}`, otp, { expirationTtl: 300 });
    await env.VICE_VAULT_KV.delete(`otp_attempts:${cleanEmail}`);
    await env.VICE_VAULT_KV.put(`otp_cooldown:${cleanEmail}`, '1', { expirationTtl: 60 });

    // Send email via Resend
    const sent = await sendEmail({
      to: cleanEmail,
      subject: `${otp} is your Vice Vault verification code`,
      html: otpEmailHTML(otp),
    }, env);
    if (!sent) {
      await env.VICE_VAULT_KV.delete(`otp:${cleanEmail}`);
      return json({ error: "We couldn't send the code right now. Please sign in with Google or Discord, or try again in a minute." }, 502);
    }

    return json({ success: true });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleVerifyOTP(request, env) {
  try {
    const { email, code, tierId } = await request.json();
    const cleanEmail = (email || '').toLowerCase().trim();
    const inputCode = (code || '').trim();

    if (!cleanEmail || !inputCode) {
      return json({ error: 'Missing email or code' }, 400);
    }

    const savedCode = await env.VICE_VAULT_KV.get(`otp:${cleanEmail}`);
    if (!savedCode || !timingSafeEqual(savedCode, inputCode)) {
      if (savedCode) {
        // Max 5 wrong guesses per code, then the code is burned
        const attempts = parseInt(await env.VICE_VAULT_KV.get(`otp_attempts:${cleanEmail}`) || '0', 10) + 1;
        if (attempts >= 5) {
          await env.VICE_VAULT_KV.delete(`otp:${cleanEmail}`);
          await env.VICE_VAULT_KV.delete(`otp_attempts:${cleanEmail}`);
          return json({ error: 'Too many incorrect attempts. Please request a new code.' }, 429);
        }
        await env.VICE_VAULT_KV.put(`otp_attempts:${cleanEmail}`, String(attempts), { expirationTtl: 300 });
      }
      return json({ error: 'Invalid or expired verification code' }, 400);
    }

    // Delete code from KV
    await env.VICE_VAULT_KV.delete(`otp:${cleanEmail}`);
    await env.VICE_VAULT_KV.delete(`otp_attempts:${cleanEmail}`);

    let tier = 'pro';
    if (tierId === '199' || tierId === '299' || tierId === 'soldier') tier = 'soldier';
    if (tierId === '1199' || tierId === '999' || tierId === 'elite') tier = 'elite';

    const user = {
      email: cleanEmail,
      firstName: cleanEmail.split('@')[0],
      lastName: '',
      tier,
      subscribed: false,
      subscriptionExpiresAt: '',
      joinedAt: new Date().toISOString()
    };

    // Preserve existing Discord ID, password hash, and subscription status if present in KV
    const existingStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (existingStr) {
      try {
        const existing = JSON.parse(existingStr);
        user.subscribed = existing.subscribed !== undefined ? existing.subscribed : false;
        if (existing.firstName) user.firstName = existing.firstName;
        if (existing.lastName) user.lastName = existing.lastName;
        if (existing.tier) user.tier = existing.tier;
        if (existing.discordUserId) user.discordUserId = existing.discordUserId;
        if (existing.passwordHash) user.passwordHash = existing.passwordHash;
        if (existing.subscriptionExpiresAt) user.subscriptionExpiresAt = existing.subscriptionExpiresAt;
      } catch(e) {}
    }

    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));

    // Send Discord Webhook
    if (env.DISCORD_WEBHOOK_URL) {
      try {
        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: "🔑 User OTP Sign-in",
              color: 3093046, // 0x2f3136 in decimal
              fields: [
                { name: "Email", value: cleanEmail, inline: true },
                { name: "Tier", value: tier.toUpperCase(), inline: true }
              ],
              timestamp: new Date().toISOString()
            }]
          })
        });
      } catch(err) { console.error("Webhook error:", err); }
    }

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

const DEFAULT_GOOGLE_CLIENT_ID = '804858392117-7pmts3ffsa30f7to3jggnh4m49evc7a0.apps.googleusercontent.com';

async function handleGoogleAuth(request, env) {
  try {
    const { token, tierId } = await request.json();
    if (!token) {
      return json({ error: 'Missing Google credential token' }, 400);
    }

    // Call Google OAuth Tokeninfo API to verify the token signature
    const googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(token)}`);
    if (!googleRes.ok) {
      return json({ error: 'Invalid Google credential token' }, 400);
    }
    const payload = await googleRes.json();

    // The token must have been issued for OUR app, to a verified email address
    const expectedAud = env.GOOGLE_CLIENT_ID || DEFAULT_GOOGLE_CLIENT_ID;
    if (payload.aud !== expectedAud) {
      return json({ error: 'Google token was not issued for Vice Vault' }, 400);
    }
    if (payload.email_verified !== true && payload.email_verified !== 'true') {
      return json({ error: 'Your Google email address is not verified' }, 400);
    }

    const email = (payload.email || '').toLowerCase().trim();
    if (!email) {
      return json({ error: 'Google account has no email address' }, 400);
    }
    const firstName = payload.given_name || '';
    const lastName = payload.family_name || '';

    let tier = 'pro';
    if (tierId === '199' || tierId === '299' || tierId === 'soldier') tier = 'soldier';
    if (tierId === '1199' || tierId === '999' || tierId === 'elite') tier = 'elite';

    let user = {
      email,
      firstName,
      lastName,
      tier,
      subscribed: false,
      subscriptionExpiresAt: '',
      joinedAt: new Date().toISOString()
    };

    // Preserve existing Discord ID, password hash, and subscription status if present in KV
    const existingStr = await env.VICE_VAULT_KV.get(`user:${email}`);
    if (existingStr) {
      try {
        const existing = JSON.parse(existingStr);
        user = {
          ...existing,
          firstName: existing.firstName || user.firstName,
          lastName: existing.lastName || user.lastName,
          tier: existing.tier || user.tier,
          subscribed: existing.subscribed !== undefined ? existing.subscribed : false,
          joinedAt: existing.joinedAt || user.joinedAt
        };
      } catch(e) {}
    }

    await env.VICE_VAULT_KV.put(`user:${email}`, JSON.stringify(user));

    // Send Discord Webhook
    if (env.DISCORD_WEBHOOK_URL) {
      try {
        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: "🌐 Google OAuth Sign-in",
              color: 4359924, // 0x4285f4 in decimal
              fields: [
                { name: "Name", value: `${firstName} ${lastName}`, inline: true },
                { name: "Email", value: email, inline: true },
                { name: "Tier", value: tier.toUpperCase(), inline: true }
              ],
              timestamp: new Date().toISOString()
            }]
          })
        });
      } catch(err) { console.error("Webhook error:", err); }
    }

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

function otpEmailHTML(otp) {
  return `
<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body{margin:0;padding:0;background:#030308;font-family:'Barlow',Arial,sans-serif;color:#ede8df}
  .wrap{max-width:480px;margin:0 auto;padding:40px 20px}
  .logo{font-size:1.6rem;font-weight:900;letter-spacing:.14em;color:#0070f3;margin-bottom:2rem;font-family:Impact,sans-serif}
  .logo span{color:#ede8df}
  .card{background:#0d0d18;border:1px solid rgba(0,112,243,.2);border-radius:6px;padding:2.5rem;text-align:center;border-left:3px solid #0070f3}
  .title{font-size:1.4rem;font-weight:800;color:#ede8df;margin-bottom:.5rem}
  .sub{font-size:.88rem;color:#7a788a;line-height:1.7;margin-bottom:2rem}
  .otp-box{background:#131320;border:1px dashed rgba(0,112,243,.3);border-radius:4px;padding:1.2rem;font-size:2rem;font-weight:800;letter-spacing:.2em;color:#0070f3;margin:1.5rem 0;display:inline-block;padding-left:1.4em}
  .footer{font-size:.72rem;color:#2a2838;text-align:center;line-height:1.7;margin-top:2rem}
</style>
</head>
<body>
<div class="wrap">
  <div class="logo">VICE<span>VAULT</span></div>
  <div class="card">
    <div class="title">Verification Code</div>
    <div class="sub">Use the code below to complete your sign-in to Vice Vault. This code is valid for 5 minutes.</div>
    <div class="otp-box">${otp}</div>
    <div class="sub" style="margin-top:1.5rem;font-size:.78rem">If you did not request this code, you can safely ignore this email.</div>
  </div>
  <div class="footer">
    © 2025 Vice Vault · Not affiliated with Rockstar Games
  </div>
</div>
</body>
</html>`;
}

async function handleDiscordAuth(request, env) {
  try {
    const { code, redirectUri, tierId } = await request.json();
    // If the browser already has a valid session, this call LINKS Discord to that account.
    // The account email is never taken from the request body.
    const sessionEmail = await getSessionEmail(request, env);
    if (!code || !redirectUri) {
      return json({ error: 'Missing code or redirectUri' }, 400);
    }

    // 1. Exchange code for access token
    const tokenResponse = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID || '1521435317129842728',
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!tokenResponse.ok) {
      const errData = await tokenResponse.text();
      return json({ error: 'Failed to exchange Discord authorization code: ' + errData }, 400);
    }

    const tokenData = await tokenResponse.json();
    const accessToken = tokenData.access_token;

    // 2. Fetch user profile from Discord
    const userResponse = await fetch('https://discord.com/api/users/@me', {
      headers: { 'Authorization': `Bearer ${accessToken}` },
    });

    if (!userResponse.ok) {
      return json({ error: 'Failed to fetch user details from Discord' }, 400);
    }

    const userData = await userResponse.json();
    let email = sessionEmail;
    if (!email) {
      if (!userData.email || userData.verified !== true) {
        return json({ error: 'Your Discord account must have a verified email address to sign in.' }, 400);
      }
      email = userData.email.toLowerCase().trim();
    }
    const username = userData.username || '';

    // 3. Map tier ID
    let tier = 'pro';
    if (tierId === '199' || tierId === '299' || tierId === 'soldier') tier = 'soldier';
    if (tierId === '1199' || tierId === '999' || tierId === 'elite') tier = 'elite';

    let user = {
      email,
      firstName: username,
      lastName: '',
      tier,
      subscribed: false,
      subscriptionExpiresAt: '',
      discordUserId: userData.id,
      joinedAt: new Date().toISOString()
    };

    const existingStr = await env.VICE_VAULT_KV.get(`user:${email}`);
    if (existingStr) {
      try {
        const existing = JSON.parse(existingStr);
        user = {
          ...existing,
          discordUserId: userData.id,
          firstName: existing.firstName || user.firstName,
          lastName: existing.lastName || user.lastName,
          tier: existing.tier || user.tier,
          subscribed: existing.subscribed !== undefined ? existing.subscribed : false,
          subscriptionExpiresAt: existing.subscriptionExpiresAt || user.subscriptionExpiresAt,
          joinedAt: existing.joinedAt || user.joinedAt
        };
      } catch(e) {}
    }

    // Assign the local variable tier to match the final resolved user tier for roles matching below
    tier = user.tier;

    await env.VICE_VAULT_KV.put(`user:${email}`, JSON.stringify(user));

    // 4. Auto-join server & assign roles only for PAYING members (Vault Pass = tier "pro"; legacy elite too)
    if (hasActiveAccess(user) && (tier === 'pro' || tier === 'elite') && env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID && env.DISCORD_PRO_ROLE_ID) {
      try {
        const userId = userData.id;
        const guildId = env.DISCORD_GUILD_ID;
        const roleId = env.DISCORD_PRO_ROLE_ID;

        const rolesToAssign = [roleId];
        if (tier === 'elite' && env.DISCORD_ELITE_ROLE_ID) {
          rolesToAssign.push(env.DISCORD_ELITE_ROLE_ID);
        }
        if (user.founder) {
          const founderRoleId = await getFounderRoleId(env);
          if (founderRoleId) rolesToAssign.push(founderRoleId);
        }

        // Try adding the member to the server with roles directly
        await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}`, {
          method: 'PUT',
          headers: {
            'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            access_token: accessToken,
            roles: rolesToAssign
          })
        });
        // Members already in the server don't get roles from the call above, so add them explicitly
        for (const r of rolesToAssign) await addDiscordRole(userId, r, env);
      } catch (err) {
        console.error("Auto-role error:", err);
      }
    }

    // Send Discord Webhook
    if (env.DISCORD_WEBHOOK_URL) {
      try {
        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: "🎮 Discord OAuth Sign-in",
              color: 5793010, // 0x5865f2 in decimal
              fields: [
                { name: "Username", value: username, inline: true },
                { name: "Email", value: email, inline: true },
                { name: "Tier", value: tier.toUpperCase(), inline: true }
              ],
              timestamp: new Date().toISOString()
            }]
          })
        });
      } catch(err) { console.error("Webhook error:", err); }
    }

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleCancelSubscription(request, env) {
  try {
    const cleanEmail = await getSessionEmail(request, env);
    if (!cleanEmail) {
      return json({ error: 'Please sign in again to manage your subscription.' }, 401);
    }

    const userStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (!userStr) {
      return json({ error: 'User profile not found' }, 400);
    }
    const user = JSON.parse(userStr);
    if (user.autoRenew) {
      return json({ error: 'Your card renews through Gumroad. To cancel, use the "Manage membership" link in your Gumroad receipt email. You keep access until the end of the month you paid for.' }, 409);
    }

    // Cancelling never shortens a period the member already paid for: access runs to
    // subscriptionExpiresAt, then the 7-day grace period, then ends.
    user.subscribed = false;
    user.cancelledAt = new Date().toISOString();
    if (!user.subscriptionExpiresAt) {
      user.subscriptionExpiresAt = new Date().toISOString(); // no end date (admin grant): grace starts now
    }
    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));

    // Post webhook alert about cancellation and active grace period
    if (env.DISCORD_WEBHOOK_URL) {
      try {
        await fetch(env.DISCORD_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            embeds: [{
              title: "🚫 Subscription Cancelled (Grace Period Active)",
              description: "A subscription was cancelled. Access and Discord roles stay active until the paid period ends, plus the 7-day grace period.",
              color: 16753920, // Orange
              fields: [
                { name: "Email", value: cleanEmail, inline: true },
                { name: "Paid until", value: user.subscriptionExpiresAt, inline: true }
              ],
              timestamp: new Date().toISOString()
            }]
          })
        });
      } catch(err) {}
    }

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function syncDiscordRoles(env) {
  try {
    if (!env.DISCORD_BOT_TOKEN || !env.DISCORD_GUILD_ID) return;

    const listResult = await env.VICE_VAULT_KV.list({ prefix: "user:" });
    const now = new Date();

    for (const key of listResult.keys) {
      const userStr = await env.VICE_VAULT_KV.get(key.name);
      if (!userStr) continue;

      const user = JSON.parse(userStr);
      if (!user.discordUserId) continue;

      const isInactive = !hasActiveAccess(user); // paid period + 7-day grace is over

      if (isInactive) {
        const userId = user.discordUserId;
        const guildId = env.DISCORD_GUILD_ID;

        let roleRemoved = false;
        if (env.DISCORD_PRO_ROLE_ID) {
          const res = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${env.DISCORD_PRO_ROLE_ID}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
          });
          if (res.ok) roleRemoved = true;
        }
        if (env.DISCORD_ELITE_ROLE_ID) {
          const res = await fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${userId}/roles/${env.DISCORD_ELITE_ROLE_ID}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
          });
          if (res.ok) roleRemoved = true;
        }

        if (roleRemoved && env.DISCORD_WEBHOOK_URL) {
          try {
            await fetch(env.DISCORD_WEBHOOK_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                embeds: [{
                  title: "🧹 Automated Role Clean-up",
                  color: 16724590, // Red
                  fields: [
                    { name: "User", value: user.email, inline: true },
                    { name: "Reason", value: "Subscription Expired", inline: true }
                  ],
                  timestamp: new Date().toISOString()
                }]
              })
            });
          } catch(err) {}
        }
      }
    }
  } catch (err) {
    console.error("Scheduled sync error:", err);
  }
}

// ─── VAULT PASS ────────────────────────────────────────────
// One product: the Vault Pass, ₹699 a month. Cards renew monthly through a Gumroad membership;
// UPI buyers pay each month by hand after a reminder email. It is stored as tier "pro" so existing
// access checks and Discord roles keep working. Older soldier/elite members keep what they paid for.
const VAULT_PASS_TIER = 'pro';
const VAULT_PASS_PRICE_PAISE = 69900; // ₹699
const VAULT_PASS_PRICE_INR = VAULT_PASS_PRICE_PAISE / 100;
const TIER_ACCESS_DAYS = { soldier: 30, pro: 30, elite: 30 };

// ─── ACTIVATE A PAID PASS (shared by every payment provider) ──
// Returns the updated user, or null if this payment ID was already used (so webhook retries are safe).
async function activateVaultPass(env, request, {
  email, paymentId, orderId, tier = VAULT_PASS_TIER, amountPaise = VAULT_PASS_PRICE_PAISE, provider,
  firstName, lastName, fbp, fbc, sourceUrl, clientIp, clientUa,
  renewal = false, gumroadSubscriptionId = null
}) {
  const cleanEmail = String(email).toLowerCase().trim();

  // Each payment can activate a pass only once
  if (await env.VICE_VAULT_KV.get(`payment:${paymentId}`)) return null;
  await env.VICE_VAULT_KV.put(`payment:${paymentId}`, JSON.stringify({
    email: cleanEmail, orderId: orderId || null, tier, amount: amountPaise, provider: provider || null,
    at: new Date().toISOString()
  }));

  const accessDays = TIER_ACCESS_DAYS[tier] || 30;
  const existingStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
  let user = existingStr ? JSON.parse(existingStr) : {};

  // Renewing early adds the new days on top of the time already paid for
  const currentEnd = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt).getTime() : 0;
  const periodStart = Math.max(Date.now(), isNaN(currentEnd) ? 0 : currentEnd);

  user = {
    ...user,
    email: cleanEmail,
    firstName: firstName || user.firstName || cleanEmail.split('@')[0],
    lastName: lastName || user.lastName || '',
    tier,
    subscribed: true,
    subscriptionExpiresAt: new Date(periodStart + accessDays * 86400 * 1000).toISOString(),
    cancelledAt: null,
    // Card members on a Gumroad membership are charged automatically; a UPI payment means
    // this month was paid by hand, so the member gets reminder emails again
    autoRenew: provider === 'gumroad' && !!gumroadSubscriptionId,
    gumroadSubscriptionId: provider === 'gumroad' ? (gumroadSubscriptionId || null) : (user.gumroadSubscriptionId || null),
    lastPaymentId: paymentId,
    lastOrderId: orderId || null,
    lastPaymentProvider: provider || null,
    joinedAt: user.joinedAt || new Date().toISOString()
  };

  // Founding members: the first FOUNDER_LIMIT paying members keep the Founding Member role for life
  if (!user.founder && !isTestUser(user, env)) {
    const n = await claimFounderSpot(cleanEmail, env);
    if (n) {
      user.founder = true;
      user.founderNumber = n;
      if (user.discordUserId) await addDiscordRole(user.discordUserId, await getFounderRoleId(env), env);
    }
  }

  await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));

  // Report the sale to Meta (server side) for ad optimisation
  await sendMetaPurchase(env, request, {
    email: cleanEmail, value: amountPaise / 100, tier,
    eventId: paymentId, fbp, fbc, sourceUrl, clientIp, clientUa
  });

  // Welcome email for a new pass, a short receipt for a monthly renewal
  if (renewal) {
    await sendEmail({
      to: cleanEmail,
      subject: `Your Vault Pass renewed: paid until ${fmtDate(user.subscriptionExpiresAt)}`,
      html: noticeEmailHTML('Your Vault Pass renewed',
        `Thanks! Your card was charged ₹${amountPaise / 100} and your Vault Pass is paid until <strong>${fmtDate(user.subscriptionExpiresAt)}</strong>.`,
        'Open the vault', `${SITE_ORIGIN}/dashboard`,
        'Cancel anytime with the "Manage membership" link in your Gumroad receipt. You keep access until the end of the month you paid for.')
    }, env);
  } else {
    await sendWelcomeEmail(cleanEmail, { tier, autoRenew: user.autoRenew }, env, 'premium');
  }

  // Send Discord Webhook alert
  if (env.DISCORD_WEBHOOK_URL) {
    try {
      await fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: renewal ? '🔁 Monthly renewal received' : '💳 New Payment Received!',
            color: 3329330, // Green
            fields: [
              { name: 'Email', value: cleanEmail, inline: true },
              { name: 'Tier', value: String(tier).toUpperCase(), inline: true },
              { name: 'Provider', value: provider || 'unknown', inline: true },
              { name: 'Payment ID', value: paymentId, inline: false }
            ],
            timestamp: new Date().toISOString()
          }]
        })
      });
    } catch(err) {}
  }

  return user;
}

// ─── GUMROAD (cards worldwide; Gumroad is the seller of record) ──
// Vars/secrets: GUMROAD_PRODUCT_URL (e.g. https://socialninjas.gumroad.com/l/vaultpass),
// GUMROAD_PRODUCT_ID (Product → Settings → product ID, needed to verify license keys),
// optional GUMROAD_PING_KEY (if set, the Ping URL must end in ?k=<key>).
// Ping URL: https://vicevault.live/api/pay/gumroad/ping
// The product must have "Generate a unique license key per sale" turned on: every ping is
// checked against Gumroad's license API, so a forged ping cannot unlock anything.
const SITE_ORIGIN = 'https://vicevault.live';
const RENEWAL_EARLY_DAYS = 10;

function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleGumroadCheckout(request, env) {
  try {
    const sessionEmail = await getSessionEmail(request, env);
    if (!sessionEmail) {
      return json({ error: 'Please sign in before checking out.' }, 401);
    }
    if (!env.GUMROAD_PRODUCT_URL || !env.GUMROAD_PRODUCT_ID) {
      return json({ error: 'Card payments are being set up. Please pay by UPI, or try again soon.' }, 503);
    }
    const body = await request.json().catch(() => ({}));
    const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : '');

    // A one-time reference links the Gumroad sale back to this signed-in account
    const ref = bytesToHex(crypto.getRandomValues(new Uint8Array(12)));
    await env.VICE_VAULT_KV.put(`gref:${ref}`, JSON.stringify({
      email: sessionEmail, createdAt: new Date().toISOString(),
      firstName: str(body.firstName, 60), lastName: str(body.lastName, 60),
      fbp: str(body.fbp, 100), fbc: str(body.fbc, 500),
      sourceUrl: typeof body.sourceUrl === 'string' && body.sourceUrl.startsWith(SITE_ORIGIN + '/') ? body.sourceUrl.slice(0, 500) : '',
      clientIp: request.headers.get('CF-Connecting-IP') || null,
      clientUa: (request.headers.get('User-Agent') || '').slice(0, 500) || null
    }), { expirationTtl: 30 * 86400 });

    const url = new URL(env.GUMROAD_PRODUCT_URL);
    url.searchParams.set('wanted', 'true');       // open straight to checkout
    url.searchParams.set('email', sessionEmail);  // prefill the buyer's email
    url.searchParams.set('vv_ref', ref);          // comes back in the sale ping as url_params
    return json({ success: true, checkoutUrl: url.toString() });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleGumroadPing(request, env) {
  try {
    const url = new URL(request.url);
    // Optional extra check; the license-key verification below is what makes a ping trustworthy
    if (env.GUMROAD_PING_KEY && !timingSafeEqual(url.searchParams.get('k') || '', env.GUMROAD_PING_KEY)) {
      return json({ error: 'Forbidden' }, 403);
    }
    if (!env.GUMROAD_PRODUCT_ID) return json({ error: 'Not configured' }, 503);
    const form = await request.formData();
    const saleId = String(form.get('sale_id') || '');
    const licenseKey = String(form.get('license_key') || '');
    const ref = String(form.get('url_params[vv_ref]') || '');
    if (!saleId) return json({ received: true, ignored: 'no sale id' });
    if (!licenseKey) {
      console.error('Gumroad ping without license key: turn on license keys for the product', saleId);
      return json({ received: true, ignored: 'no license key' });
    }

    // Ask Gumroad whether this is a real, unrefunded sale of our product
    const res = await fetch('https://api.gumroad.com/v2/licenses/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ product_id: env.GUMROAD_PRODUCT_ID, license_key: licenseKey, increment_uses_count: 'false' })
    });
    const data = await res.json().catch(() => ({}));
    const p = data.purchase || {};
    if (!res.ok || !data.success) {
      return json({ received: true, ignored: 'not verified' });
    }
    // The license API returns the membership's first sale. A later monthly charge has a new
    // sale ID but the same license key and subscription ID.
    const pingSubId = String(form.get('subscription_id') || '');
    const isFirstSale = p.sale_id === saleId;
    const isRenewal = !isFirstSale && !!p.subscription_id && (!pingSubId || pingSubId === p.subscription_id);
    if (!isFirstSale && !isRenewal) {
      return json({ received: true, ignored: 'not verified' });
    }
    if (isRenewal && (p.subscription_cancelled_at || p.subscription_failed_at || p.subscription_ended_at)) {
      return json({ received: true, ignored: 'membership not active' });
    }
    if (p.refunded || p.chargebacked || p.disputed) {
      return json({ received: true, ignored: 'refunded' });
    }
    if (p.test && env.GUMROAD_ALLOW_TEST !== 'true') {
      return json({ received: true, ignored: 'test purchase' });
    }

    // Which Vice Vault account: the checkout reference on the first sale, then the stored link
    // from license key to account for every renewal
    const licKey = `glicense:${await sha256Hex(licenseKey)}`;
    const recStr = isFirstSale && ref && /^[0-9a-f]{24}$/.test(ref) ? await env.VICE_VAULT_KV.get(`gref:${ref}`) : null;
    const rec = recStr ? JSON.parse(recStr) : {};
    const linked = isRenewal ? await env.VICE_VAULT_KV.get(licKey) : null;
    const email = String(linked || rec.email || p.email || '').toLowerCase().trim();
    if (!isValidEmail(email)) return json({ received: true, ignored: 'no email' });
    if (isFirstSale) await env.VICE_VAULT_KV.put(licKey, email);

    if (isRenewal) {
      // A real monthly charge arrives around the end of the paid period. Refuse anything much
      // earlier, so a replayed or forged ping can't stack extra months.
      const u = JSON.parse(await env.VICE_VAULT_KV.get(`user:${email}`) || '{}');
      const end = u.subscriptionExpiresAt ? new Date(u.subscriptionExpiresAt).getTime() : 0;
      if (end - Date.now() > RENEWAL_EARLY_DAYS * 86400 * 1000) {
        return json({ received: true, ignored: 'renewal too early' });
      }
    }

    await activateVaultPass(env, request, {
      email, paymentId: `gr_${saleId}`, orderId: isFirstSale ? (ref || null) : null, provider: 'gumroad',
      firstName: rec.firstName, lastName: rec.lastName, fbp: rec.fbp, fbc: rec.fbc,
      sourceUrl: rec.sourceUrl, clientIp: rec.clientIp ?? null, clientUa: rec.clientUa ?? null,
      renewal: isRenewal, gumroadSubscriptionId: p.subscription_id || pingSubId || null
    });
    return json({ received: true });
  } catch (e) {
    console.error('Gumroad ping error', e);
    return json({ error: e.message }, 500); // non-2xx makes Gumroad retry
  }
}

// ─── RENEWAL REMINDERS (hourly cron) ───────────────────────
// UPI members (and anyone not on an automatic card membership) get one email 3 days before
// their paid period ends. Everyone whose pass ran out without a renewal gets one email 2 days
// after the end date, while the 7-day grace period still lets them renew. Each email is sent
// once per paid period (remembered by its end date).
const REMIND_BEFORE_DAYS = 3;
const ENDED_NOTICE_AFTER_DAYS = 2;

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

function noticeEmailHTML(title, bodyHtml, btnText, btnUrl, footHtml) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#07060d;font-family:Arial,Helvetica,sans-serif;color:#ede8df">
<div style="max-width:560px;margin:0 auto;padding:32px 18px">
  <div style="font-size:24px;font-weight:900;letter-spacing:3px;margin-bottom:24px;font-family:Impact,Arial,sans-serif"><span style="color:#ede8df">VICE</span> <span style="color:#ff3d9a">VAULT</span></div>
  <h1 style="font-size:22px;margin:0 0 12px">${title}</h1>
  <p style="font-size:15px;color:#b9b6c8;line-height:1.6;margin:0 0 20px">${bodyHtml}</p>
  <p style="text-align:center;margin:22px 0"><a href="${btnUrl}" style="${EMAIL_BTN}">${btnText}</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">${footHtml}</p>
  <div style="font-size:11px;color:#6b6880;text-align:center;line-height:1.7;margin-top:28px;border-top:1px solid #1d1b2b;padding-top:16px">
    Fan-made guide. Not affiliated with Rockstar Games or Take-Two Interactive.<br>Questions? Reply to this email or write to ${SUPPORT_EMAIL}.
  </div>
</div></body></html>`;
}

async function runRenewalReminders(env) {
  if (!env.RESEND_API_KEY) return;
  const now = Date.now();
  let cursor;
  do {
    const page = await env.VICE_VAULT_KV.list({ prefix: 'user:', cursor });
    for (const k of page.keys) {
      const str = await env.VICE_VAULT_KV.get(k.name);
      if (!str) continue;
      const u = JSON.parse(str);
      if (!u.email || !u.subscriptionExpiresAt || !u.lastPaymentId || u.cancelledAt) continue;
      const end = new Date(u.subscriptionExpiresAt).getTime();
      if (isNaN(end)) continue;
      const renewUrl = `${SITE_ORIGIN}/signup?utm_source=email&utm_medium=lifecycle&utm_campaign=renewal`;

      if (!u.autoRenew && end > now && end - now <= REMIND_BEFORE_DAYS * 86400 * 1000 && u.reminderSentFor !== u.subscriptionExpiresAt) {
        const ok = await sendEmail({
          to: u.email,
          subject: `Your Vault Pass ends on ${fmtDate(u.subscriptionExpiresAt)}`,
          html: noticeEmailHTML('Your Vault Pass ends soon',
            `Your Vault Pass is paid until <strong>${fmtDate(u.subscriptionExpiresAt)}</strong>. To keep your guides, the cheat vault and your Discord role, pay ₹${VAULT_PASS_PRICE_INR} for the next month. Paying early adds the month on top of the days you have left.`,
            `Renew for ₹${VAULT_PASS_PRICE_INR}`, renewUrl,
            'Nothing is charged automatically. If you don\'t renew, you keep access for 7 more days after the end date, then it stops.')
        }, env);
        if (ok) await env.VICE_VAULT_KV.put(k.name, JSON.stringify({ ...u, reminderSentFor: u.subscriptionExpiresAt }));
        continue;
      }

      const graceEnd = end + GRACE_DAYS * 86400 * 1000;
      if (now >= end + ENDED_NOTICE_AFTER_DAYS * 86400 * 1000 && now < graceEnd && u.endedNoticeFor !== u.subscriptionExpiresAt) {
        const ok = await sendEmail({
          to: u.email,
          subject: 'Your Vault Pass has ended',
          html: noticeEmailHTML('Your Vault Pass has ended',
            u.autoRenew
              ? `Your monthly renewal didn't come through, so your Vault Pass ended on <strong>${fmtDate(u.subscriptionExpiresAt)}</strong>. This usually means the card was declined or the membership was cancelled.`
              : `Your Vault Pass ended on <strong>${fmtDate(u.subscriptionExpiresAt)}</strong>.`,
            `Renew for ₹${VAULT_PASS_PRICE_INR}`, renewUrl,
            `You still have access until <strong>${fmtDate(new Date(graceEnd).toISOString())}</strong>. Renew before then to keep your guides and your Discord role.`)
        }, env);
        if (ok) await env.VICE_VAULT_KV.put(k.name, JSON.stringify({ ...u, endedNoticeFor: u.subscriptionExpiresAt }));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ─── UPI (India; buyer pays our UPI ID, admin approves the UTR) ──
// Vars: UPI_VPA (e.g. name@okaxis), UPI_PAYEE_NAME (shown in the buyer's UPI app).
const UPI_AMOUNT_INR = VAULT_PASS_PRICE_PAISE / 100;

async function notifyDiscord(env, title, fields) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  try {
    await fetch(env.DISCORD_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [{ title, color: 16753920, fields, timestamp: new Date().toISOString() }] })
    });
  } catch (e) {}
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Tells the owner a buyer is waiting: UPI passes only unlock after approval in admin.html
async function emailOwnerUpiClaim(claim, env) {
  if (!env.ADMIN_EMAIL) { console.error('UPI alert not sent: ADMIN_EMAIL missing'); return false; }
  return sendEmail({
    to: env.ADMIN_EMAIL,
    subject: `UPI payment to approve: ₹${UPI_AMOUNT_INR}, note ${claim.note}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#111">
      <p>A buyer says they paid by UPI and is waiting for their Vault Pass.</p>
      <p><strong>Amount:</strong> ₹${UPI_AMOUNT_INR}<br><strong>Payment note:</strong> ${escapeHTML(claim.note || '')}<br><strong>UTR:</strong> ${claim.utr || 'not given'}<br><strong>Buyer:</strong> ${escapeHTML(claim.email)}</p>
      <p>Find a ₹${UPI_AMOUNT_INR} payment with this note (or UTR) in your bank or UPI app first, then approve or reject it under "UPI payments":</p>
      <p><a href="${SITE_ORIGIN}/admin">Open admin</a></p></div>`
  }, env);
}

async function emailBuyerUpiRejected(claim, env) {
  return sendEmail({
    to: claim.email,
    subject: "We couldn't find your UPI payment",
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#111">
      <p>Hi,</p>
      <p>We couldn't find your ₹${UPI_AMOUNT_INR} UPI payment${claim.note ? ` (note <strong>${escapeHTML(claim.note)}</strong>)` : ''}, so your Vault Pass isn't active yet.</p>
      <p><strong>If money left your account:</strong> reply to this email with a screenshot of the payment and we'll sort it out. Please don't pay again.</p>
      <p><strong>If you haven't paid yet:</strong> you can pay on the <a href="${SITE_ORIGIN}/signup">payment page</a>.</p>
      <p>Vice Vault<br>${SUPPORT_EMAIL}</p></div>`
  }, env);
}

// Short note the buyer's UPI app attaches to the payment, so the admin can match it without a UTR
async function upiNoteFor(email) {
  return 'VV ' + (await sha256Hex(email)).slice(0, 6).toUpperCase();
}

async function handleUpiInfo(request, env) {
  const sessionEmail = await getSessionEmail(request, env);
  if (!sessionEmail) return json({ error: 'Please sign in before checking out.' }, 401);
  if (!env.UPI_VPA) return json({ error: 'UPI payments are being set up. Please try again soon.' }, 503);
  // Short note the buyer's UPI app shows, so the admin can match the payment
  const note = await upiNoteFor(sessionEmail);
  return json({ success: true, vpa: env.UPI_VPA, name: env.UPI_PAYEE_NAME || "Social Ninja's", amount: UPI_AMOUNT_INR, note });
}

async function handleUpiSubmit(request, env) {
  try {
    const sessionEmail = await getSessionEmail(request, env);
    if (!sessionEmail) return json({ error: 'Please sign in before checking out.' }, 401);
    const body = await request.json().catch(() => ({}));
    // The UTR is optional: the admin matches the payment by the note ("VV XXXXXX") shown in their UPI app
    const utr = String(body.utr || '').replace(/\s+/g, '');
    if (utr && !/^\d{12}$/.test(utr)) {
      return json({ error: 'The UPI reference number has 12 digits. Leave it empty if you can\'t find it.' }, 400);
    }
    if (utr && await env.VICE_VAULT_KV.get(`upiclaim:${utr}`)) {
      return json({ error: 'This transaction ID has already been submitted.' }, 409);
    }
    const id = utr || ('n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    const note = await upiNoteFor(sessionEmail);
    // Keep abuse down: at most 3 pending claims per account
    const list = await env.VICE_VAULT_KV.list({ prefix: 'upiclaim:' });
    let pendingForUser = 0;
    for (const k of list.keys) {
      const c = JSON.parse(await env.VICE_VAULT_KV.get(k.name) || '{}');
      if (c.email === sessionEmail && c.status === 'pending') pendingForUser++;
    }
    if (pendingForUser >= 3) {
      return json({ error: 'You already have payments waiting for confirmation. We\'ll email you shortly.' }, 429);
    }
    const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : '');
    const claim = {
      id, utr, note, email: sessionEmail, status: 'pending', submittedAt: new Date().toISOString(),
      firstName: str(body.firstName, 60), lastName: str(body.lastName, 60),
      fbp: str(body.fbp, 100), fbc: str(body.fbc, 500),
      sourceUrl: typeof body.sourceUrl === 'string' && body.sourceUrl.startsWith(SITE_ORIGIN + '/') ? body.sourceUrl.slice(0, 500) : '',
      clientIp: request.headers.get('CF-Connecting-IP') || null,
      clientUa: (request.headers.get('User-Agent') || '').slice(0, 500) || null
    };
    await env.VICE_VAULT_KV.put(`upiclaim:${id}`, JSON.stringify(claim));
    await notifyDiscord(env, '🟠 UPI payment to confirm', [
      { name: 'Email', value: sessionEmail, inline: true },
      { name: 'Note', value: note, inline: true },
      { name: 'UTR', value: utr || 'not given', inline: true },
      { name: 'Amount', value: `₹${UPI_AMOUNT_INR}`, inline: true }
    ]);
    await emailOwnerUpiClaim(claim, env); // never throws; the claim is already saved
    return json({ success: true });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// The signed-in buyer's most recent UPI claim, so the payment page can say "we're checking it"
async function handleUpiStatus(request, env) {
  const email = await getSessionEmail(request, env);
  if (!email) return json({ error: 'Not signed in', authRequired: true }, 401);
  const list = await env.VICE_VAULT_KV.list({ prefix: 'upiclaim:' });
  let latest = null;
  for (const k of list.keys) {
    const c = JSON.parse(await env.VICE_VAULT_KV.get(k.name) || 'null');
    if (!c || c.email !== email) continue;
    const better = !latest
      || (c.status === 'pending' && latest.status !== 'pending')
      || (c.status === latest.status && String(c.submittedAt) > String(latest.submittedAt))
      || (latest.status !== 'pending' && c.status !== 'pending' && String(c.submittedAt) > String(latest.submittedAt));
    if (better) latest = c;
  }
  return json({ success: true, claim: latest ? { status: latest.status, utr: latest.utr, note: latest.note || '', submittedAt: latest.submittedAt } : null });
}

async function handleAdminUpiClaims(env) {
  const list = await env.VICE_VAULT_KV.list({ prefix: 'upiclaim:' });
  const claims = [];
  for (const k of list.keys) {
    const c = JSON.parse(await env.VICE_VAULT_KV.get(k.name) || 'null');
    if (c) claims.push({ id: c.id || c.utr, utr: c.utr || '', note: c.note || '', email: c.email, status: c.status, submittedAt: c.submittedAt, decidedAt: c.decidedAt || null });
  }
  claims.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
  return json({ success: true, claims });
}

async function handleAdminUpiDecide(request, env) {
  try {
    const body = await request.json();
    const id = String(body.id || body.utr || '');
    const approve = body.approve;
    if (!/^[a-z0-9]{6,20}$/i.test(id)) return json({ error: 'Invalid claim' }, 400);
    const str = await env.VICE_VAULT_KV.get(`upiclaim:${id}`);
    if (!str) return json({ error: 'Claim not found' }, 404);
    const claim = JSON.parse(str);
    if (claim.status !== 'pending') return json({ error: `Already ${claim.status}` }, 409);

    claim.status = approve ? 'approved' : 'rejected';
    claim.decidedAt = new Date().toISOString();
    await env.VICE_VAULT_KV.put(`upiclaim:${id}`, JSON.stringify(claim));

    if (approve) {
      await activateVaultPass(env, request, {
        email: claim.email, paymentId: `upi_${id}`, orderId: claim.utr || claim.note || id, provider: 'upi',
        firstName: claim.firstName, lastName: claim.lastName, fbp: claim.fbp, fbc: claim.fbc,
        sourceUrl: claim.sourceUrl, clientIp: claim.clientIp ?? null, clientUa: claim.clientUa ?? null
      });
    } else {
      await emailBuyerUpiRejected(claim, env);
    }
    return json({ success: true, status: claim.status });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: GET STATS ──────────────────────────────────────
// Test accounts (marked in admin, plus the admin's own email) never count as customers
function isTestUser(user, env) {
  return !!(user && (user.isTest || isAdminEmail(user.email, env)));
}

// Where a member stands: active (paid, in date), expired (paid before), unpaid (made an account, never paid), test
function memberStatus(user, env) {
  if (isTestUser(user, env)) return 'test';
  if (hasActiveAccess(user)) return 'active';
  if (user.lastPaymentId || user.subscriptionExpiresAt) return 'expired';
  return 'unpaid';
}

async function listAll(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.VICE_VAULT_KV.list({ prefix, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

// Reads many KV values at once (sequential reads made the admin page take 15+ seconds on a cold start)
async function getAllJSON(env, keys, batch = 50) {
  const out = [];
  for (let i = 0; i < keys.length; i += batch) {
    const vals = await Promise.all(keys.slice(i, i + batch).map(k => env.VICE_VAULT_KV.get(k.name)));
    vals.forEach((raw, j) => {
      let v = null;
      if (raw) { try { v = JSON.parse(raw); } catch (e) { v = { _raw: raw }; } }
      out.push({ key: keys[i + j].name, value: v });
    });
  }
  return out;
}

async function handleAdminStats(env, request) {
  try {
    const counts = { active: 0, expired: 0, unpaid: 0, test: 0 };
    let mrr = 0;
    const testEmails = new Set();
    const [userRows, paymentRows, claimRows, signups] = await Promise.all([
      listAll(env, 'user:').then(k => getAllJSON(env, k)),
      listAll(env, 'payment:').then(k => getAllJSON(env, k)),
      listAll(env, 'upiclaim:').then(k => getAllJSON(env, k)),
      allSignups(env)
    ]);
    for (const { key, value: user } of userRows) {
      if (!user) continue;
      const st = memberStatus(user, env);
      counts[st]++;
      if (st === 'test') testEmails.add(String(user.email || key.slice(5)).toLowerCase());
      if (st === 'active') mrr += user.tier === 'soldier' ? 299 : user.tier === 'elite' ? 999 : VAULT_PASS_PRICE_INR;
    }

    // Real payments received this calendar month (IST), test accounts left out
    const now = new Date(Date.now() + 5.5 * 3600 * 1000);
    const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 5.5 * 3600 * 1000;
    let paidThisMonth = 0, revenueThisMonth = 0;
    for (const { value: p } of paymentRows) {
      if (!p || testEmails.has(String(p.email).toLowerCase()) || Date.parse(p.at) < monthStart) continue;
      paidThisMonth++;
      revenueThisMonth += Math.round((p.amount || 0) / 100);
    }

    let pendingUpi = 0;
    for (const { value: c } of claimRows) {
      if (c && c.status === 'pending') pendingUpi++;
    }

    const weekAgo = Date.now() - 7 * 86400 * 1000;
    return json({
      success: true,
      stats: {
        activeSubs: counts.active, expired: counts.expired, unpaid: counts.unpaid, testAccounts: counts.test,
        mrr, paidThisMonth, revenueThisMonth, pendingUpi,
        signupsTotal: signups.length,
        signupsThisWeek: signups.filter(x => Date.parse(x.joinedAt) >= weekAgo).length,
        // kept for older admin pages
        totalMembers: counts.active + counts.expired + counts.unpaid, waitlistCount: signups.length
      }
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// Everyone who gave us their email for free content: cheat-sheet signups (newsletter:) and the old waitlist (waitlist:)
async function allSignups(env) {
  const byEmail = new Map();
  for (const prefix of ['newsletter:', 'waitlist:']) {
    const keys = (await listAll(env, prefix)).filter(k => k.name !== 'waitlist:count' && k.name !== 'newsletter:count');
    for (const { key, value } of await getAllJSON(env, keys)) {
      if (!value) continue;
      const r = value._raw ? { email: value._raw } : value;
      const email = String(r.email || key.slice(prefix.length)).toLowerCase();
      if (byEmail.has(email)) continue;
      byEmail.set(email, {
        email,
        joinedAt: r.subscribedAt || r.joinedAt || null,
        source: r.source || (prefix === 'waitlist:' ? 'waitlist' : 'newsletter'),
        subscribed: r.active !== false
      });
    }
  }
  return [...byEmail.values()].sort((a, b) => String(b.joinedAt || '').localeCompare(String(a.joinedAt || '')));
}

// ─── ADMIN: LIST MEMBERS ───────────────────────────────────
async function handleAdminUsers(env) {
  try {
    const users = [];
    for (const { value: u } of await getAllJSON(env, await listAll(env, 'user:'))) {
      if (u && !u._raw) users.push({ ...publicUser(u), status: memberStatus(u, env), isTest: isTestUser(u, env) });
    }
    // Sort by joinedAt descending
    users.sort((a, b) => new Date(b.joinedAt || 0) - new Date(a.joinedAt || 0));
    return json({ success: true, users });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: LIST WAITLIST ──────────────────────────────────
async function handleAdminWaitlist(env) {
  try {
    return json({ success: true, waitlist: await allSignups(env) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: UPDATE MEMBER ──────────────────────────────────
async function handleAdminUpdateUser(request, env) {
  try {
    const { email, tier, subscribed, subscriptionExpiresAt, isTest } = await request.json();
    if (!email) {
      return json({ error: 'Email is required' }, 400);
    }
    const cleanEmail = email.toLowerCase().trim();
    const existingStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (!existingStr) {
      return json({ error: 'User not found' }, 404);
    }

    const user = JSON.parse(existingStr);
    if (tier !== undefined) user.tier = tier;
    if (subscribed !== undefined) user.subscribed = subscribed;
    if (subscriptionExpiresAt !== undefined) user.subscriptionExpiresAt = subscriptionExpiresAt;
    if (isTest !== undefined) user.isTest = !!isTest;

    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));
    // A test account must not hold one of the 100 Founding Member spots
    if (user.isTest) await freeFounderSpot(cleanEmail, env);
    return json({ success: true, user: publicUser(user) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: REMOVE A FOUNDING-MEMBER SPOT (test purchases, refunds) ──
// Frees the spot so the public counter goes back up, and clears the badge on the account.
async function handleAdminRemoveFounder(request, env) {
  try {
    const { email } = await request.json();
    const cleanEmail = String(email || '').toLowerCase().trim();
    if (!cleanEmail) return json({ error: 'Email is required' }, 400);
    const hadSpot = await freeFounderSpot(cleanEmail, env);
    return json({ success: true, removed: hadSpot, left: Math.max(0, FOUNDER_LIMIT - await founderCount(env)) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function freeFounderSpot(cleanEmail, env) {
  const hadSpot = !!(await env.VICE_VAULT_KV.get(`founder:${cleanEmail}`));
  await env.VICE_VAULT_KV.delete(`founder:${cleanEmail}`);
  const str = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
  if (str) {
    const user = JSON.parse(str);
    user.founder = false;
    user.founderNumber = null;
    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));
    const founderRoleId = user.discordUserId ? await getFounderRoleId(env) : null;
    if (founderRoleId && env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID) {
      try {
        await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${user.discordUserId}/roles/${founderRoleId}`, {
          method: 'DELETE', headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
        });
      } catch (e) {}
    }
  }
  return hadSpot;
}

// ─── ADMIN: DELETE MEMBER ──────────────────────────────────
async function handleAdminDeleteUser(request, env) {
  try {
    const { email } = await request.json();
    if (!email) {
      return json({ error: 'Email is required' }, 400);
    }
    const cleanEmail = email.toLowerCase().trim();
    const existingStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (!existingStr) {
      return json({ error: 'User not found' }, 404);
    }

    const user = JSON.parse(existingStr);
    
    // Try to remove Discord roles immediately if user has Discord ID
    if (user.discordUserId && env.DISCORD_BOT_TOKEN && env.DISCORD_GUILD_ID) {
      try {
        const rolesToRemove = [env.DISCORD_PRO_ROLE_ID, env.DISCORD_ELITE_ROLE_ID].filter(Boolean);
        for (const roleId of rolesToRemove) {
          await fetch(`https://discord.com/api/v10/guilds/${env.DISCORD_GUILD_ID}/members/${user.discordUserId}/roles/${roleId}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bot ${env.DISCORD_BOT_TOKEN}` }
          });
        }
      } catch(e) {
        console.error("Discord roles removal on delete failed:", e);
      }
    }

    await env.VICE_VAULT_KV.delete(`user:${cleanEmail}`);
    await env.VICE_VAULT_KV.delete(`founder:${cleanEmail}`); // free the founding-member spot too
    return json({ success: true, message: 'User deleted successfully' });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleRegister(request, env) {
  try {
    const { email, password, firstName, lastName, tier } = await request.json();
    const cleanEmail = (email || '').toLowerCase().trim();
    if (!isValidEmail(cleanEmail) || !password || password.length < 8) {
      return json({ error: 'Valid email and password (min 8 chars) are required' }, 400);
    }

    // Never overwrite an existing account (it may belong to someone who signed in via Google/OTP/Discord)
    const existingStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (existingStr) {
      return json({ error: 'An account with this email already exists. Please sign in instead (use the email code option if you signed up with Google or Discord).' }, 409);
    }

    const passwordHash = await createPasswordHash(password);
    
    let tierName = 'pro';
    if (tier === 'soldier' || tier === '299') tierName = 'soldier';
    if (tier === 'elite' || tier === '999') tierName = 'elite';

    const user = {
      email: cleanEmail,
      passwordHash,
      firstName: firstName || cleanEmail.split('@')[0],
      lastName: lastName || '',
      tier: tierName,
      subscribed: false,
      joinedAt: new Date().toISOString()
    };
    
    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));
    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleLogin(request, env) {
  try {
    const { email, password } = await request.json();
    const cleanEmail = (email || '').toLowerCase().trim();
    if (!cleanEmail || !password) {
      return json({ error: 'Email and password are required' }, 400);
    }
    
    const userStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (!userStr) {
      return json({ error: 'Account not found. Please sign up first.' }, 404);
    }
    
    const user = JSON.parse(userStr);
    if (!user.passwordHash) {
      return json({ error: 'This account was created via social login or OTP. Please sign in using the OTP link or Google/Discord.' }, 400);
    }
    
    const { ok, needsUpgrade } = await verifyPassword(password, user.passwordHash);
    if (!ok) {
      return json({ error: 'Incorrect password. Please try again.' }, 400);
    }

    // Transparently migrate legacy unsalted SHA-256 hashes to salted PBKDF2
    if (needsUpgrade) {
      user.passwordHash = await createPasswordHash(password);
      await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));
    }

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleUserStatus(request, env) {
  try {
    const cleanEmail = await getSessionEmail(request, env);
    if (!cleanEmail) {
      return json({ error: 'Not signed in', authRequired: true }, 401);
    }
    const userStr = await env.VICE_VAULT_KV.get(`user:${cleanEmail}`);
    if (!userStr) {
      return json({ error: 'User not found', authRequired: true }, 401);
    }
    const user = JSON.parse(userStr);
    return json({
      success: true,
      email: cleanEmail,
      subscribed: hasActiveAccess(user), // includes 7-day grace period
      tier: user.tier || 'pro',
      subscriptionExpiresAt: user.subscriptionExpiresAt || ''
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}


// ─── MEMBERS-ONLY CONTENT ──────────────────────────────────
// Paid guide bodies and the full cheat list live here (not in dashboard.html), so they are only
// sent to signed-in members with an active Vault Pass. Edit the guides here.
// CONTENT RULE: only publish facts at least two independent sources agree on, in our own words.
const VAULT_CONTENT = {"articles":{"GTA 6 beginner essentials — what to know in your first hours":{"lead":"The systems that trip up new players in Leonida: saving, protecting your cash, Focus, training, weapons you keep, and how to stay off the police radar.","cat":"Starter Guide","badge":"Sourced · checked 20 Nov 2026","difficulty":"Beginner","protagonist":"Jason & Lucia","loadout":"None needed","body":"\n      <h2>1. Save manually — missions can't be replayed</h2>\n      <p>Open the pause menu and use <strong>Game → Save Game</strong>. Story missions can't be replayed once completed, so keep a manual save at the start and end of each chapter in case you want to go back.</p>\n\n      <h2>2. Protect your cash</h2>\n      <p>Cash you're carrying is lost if you die or get busted. Until you can bank it, hide it in the stash under the floor of Jason's bedroom. A bank account opens with the <strong>Buck Me</strong> mission partway through Chapter 1 — after that, deposit regularly.</p>\n\n      <h2>3. Weapons you buy are yours; pickups aren't</h2>\n      <p>Guns bought from a store stay with you after death. Guns you pick up are lost — unless you store them in your personal car's trunk, which makes them yours. The game starts in <strong>Key Lento</strong>, and its Ammu-Nation (Chuck's Tackle &amp; Shot) is available right after the opening.</p>\n\n      <h2>4. Use Focus constantly</h2>\n      <ol class=\"av-steps\">\n        <li><strong>Activate:</strong> click both sticks (L3 + R3).</li>\n        <li><strong>What it shows:</strong> cash, loot and things you can interact with.</li>\n        <li><strong>Train it:</strong> fishing and shooting hoops raise your Focus. Feeding Jason's pet snake, Dolores, gives a temporary boost.</li>\n      </ol>\n\n      <h2>5. Train at Jason's house</h2>\n      <p>Lifting weights raises maximum health; cardio raises stamina. A protein shake from the fridge helps after a workout. Sleeping in Jason's bed advances time.</p>\n\n      <h2>6. Stay off the police radar</h2>\n      <p>Police can recognise your outfit, face, car, partner and weapons — you'll see this as icons under the wanted stars. Holster your gun in public, keep a spare outfit in your trunk, and destroy CCTV footage in a store's back room after a robbery. Your <strong>Criminal Profile</strong> runs across five tiers from Professional to Irredeemable: killing pushes you down, while non-lethal play keeps you at Professional (where non-lethal takedowns also refill Focus). See our <em>Wanted level and heat</em> guide for the full system.</p>\n\n      <h2>7. Handy tools</h2>\n      <ul>\n        <li><strong>Wrecked your car?</strong> Call Joey to have it repaired and delivered.</li>\n        <li><strong>WAiNK app:</strong> shows a car's sell value and registration cost.</li>\n        <li><strong>Simplified Mini Games</strong> setting makes the gym, basketball and hotwiring easier if you'd rather skip the timing challenges.</li>\n      </ul>\n\n      <div class=\"av-tipbox\">\n        <div class=\"av-tipbox-l\">Don't miss this early</div>\n        <p>During Chapter 1's errand for Shirley's rum, follow the parrot's clue: there's cash hidden in a wall vent by a yellow generator behind the liquor store. The errand can be missed if you leave it too long.</p>\n      </div>\n      \n      <h2>Sources</h2>\n      <p style=\"font-size:.85rem\">Checked 20 Nov 2026. We only state a fact here when at least two of these agree; anything else is marked as unconfirmed.</p>\n      <ul style=\"font-size:.85rem;line-height:1.8\">\n        <li><a href=\"https://www.redbull.com/int-en/gta-6-beginners-guide\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Red Bull Gaming — GTA 6 beginner's guide</a></li><li><a href=\"https://outputlag.com/guides/gta-6-beginner-tips/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Output Lag — GTA 6 beginner tips</a></li><li><a href=\"https://nerdschalk.com/gta-6-beginner-tips-first-hours-keys\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Nerds Chalk — first hours in the Keys</a></li><li><a href=\"https://www.powerpyx.com/gta-6-full-walkthrough-all-missions/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">PowerPyx — full walkthrough (mission replay)</a></li><li><a href=\"https://beebom.com/gta-6-missions-list-walkthrough/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Beebom — missions list</a></li>\n      </ul>\n    "},"Wanted level and heat in GTA 6 — how the police system works":{"lead":"GTA 6 tracks what the police know about you, not just how many stars you have. Here is how stars, heat and recognition work — and how to shake them.","cat":"Wanted Level","badge":"Sourced · checked 20 Nov 2026","difficulty":"Beginner","protagonist":"Jason & Lucia","loadout":"Spare outfit in trunk","body":"\n      <h2>Stars: up to six</h2>\n      <p>The wanted level goes up to <strong>six stars</strong>, and how high it climbs depends on how serious the crime is. Police respond when a crime is reported — witnesses calling it in are the main trigger.</p>\n\n      <h2>What the police know about you</h2>\n      <p>Icons under the stars show what police can identify you by. The ones every source agrees on:</p>\n      <ul>\n        <li><strong>Outfit</strong> — change clothes to clear it.</li>\n        <li><strong>Face / appearance</strong> — masks and face coverings reduce recognition.</li>\n        <li><strong>Vehicle</strong> — switch cars to clear it.</li>\n        <li><strong>Partner</strong> — Jason and Lucia together are recognisable; splitting up clears it.</li>\n      </ul>\n      <p>Security cameras can identify you too. After a store robbery, destroy the footage in the back room.</p>\n\n      <h2>Heat: the search area you leave behind</h2>\n      <p>When you break away, police keep searching the area around your last known location, marked on the map. Leaving that zone ends the immediate pursuit — but if you're spotted there again before the heat dies down, your wanted level comes back. Stay away until it clears.</p>\n\n      <h2>How to lose the cops</h2>\n      <ol class=\"av-steps\">\n        <li><strong>Break line of sight</strong> — alleys, climbing and vaulting on foot work well.</li>\n        <li><strong>Leave the heat zone</strong> shown on the map.</li>\n        <li><strong>Clear what they know</strong> — change outfit (keep a spare in your trunk), swap cars, split the duo.</li>\n        <li><strong>Lie low</strong> before returning to the area.</li>\n      </ol>\n\n      <div class=\"av-tipbox\">\n        <div class=\"av-tipbox-l\">Know the cost</div>\n        <p>Killing police escalates the response and drags your Criminal Profile toward its violent end. If you're busted or killed, you lose the cash you're carrying — bank it first.</p>\n      </div>\n\n      <p style=\"font-size:.85rem;color:var(--muted)\"><strong>Still being confirmed:</strong> exact icon names and colours differ between early guides, and claims such as \"six stars can't be lost by normal means\" come from a single source so far. We'll update this guide as more players confirm them.</p>\n      \n      <h2>Sources</h2>\n      <p style=\"font-size:.85rem\">Checked 20 Nov 2026. We only state a fact here when at least two of these agree; anything else is marked as unconfirmed.</p>\n      <ul style=\"font-size:.85rem;line-height:1.8\">\n        <li><a href=\"https://www.gtabase.com/articles/gta-6/gta-6-wanted-level-explained-police-system-guide\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">GTABase — wanted level & heat guide</a></li><li><a href=\"https://beebom.com/gta-6-heat-system-lose-wanted-level-stars/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Beebom — heat system</a></li><li><a href=\"https://www.redbull.com/int-en/gta-6-beginners-guide\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Red Bull Gaming — beginner's guide (police recognition)</a></li><li><a href=\"https://outputlag.com/guides/gta-6-beginner-tips/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Output Lag — beginner tips (wanted icons, CCTV)</a></li>\n      </ul>\n    "},"Early money in GTA 6 — methods that work in Chapters 1 and 2":{"lead":"The early-game money methods that multiple guides agree on, who buys what, and how to avoid losing your cash. No inflated per-hour numbers — payouts vary and are still being mapped.","cat":"Money Meta","badge":"Sourced · checked 20 Nov 2026","difficulty":"Beginner","protagonist":"Jason & Lucia","loadout":"A gun you own","body":"\n      <h2>First: don't lose what you earn</h2>\n      <p>Cash on hand is lost when you die or get busted. Use the stash under Jason's bedroom floor, then the <strong>BuckMe</strong> bank account once the Buck Me mission opens it in Chapter 1.</p>\n\n      <h2>1. Hit Illegal Operations (Chapter 1+)</h2>\n      <p>Gang hideouts — including the Kingfisher operations out in the swamps — hold narcotics, cash and other loot. In Chapter 1, Brian and Donnie are your outlets for the drugs you take. Expect armed guards, and remember that dying there costs you your pocket cash.</p>\n\n      <h2>2. Kenton's treasure dives (Key Lento)</h2>\n      <p>Work for Kenton in Key Lento (the \"Island Dreams\" mission) and he'll buy valuables you recover from wrecks. It's low risk and a steady early earner.</p>\n\n      <h2>3. Sell stolen cars to Moses (Chapter 2)</h2>\n      <p>From Chapter 2, Moses in Port Gellhorn buys stolen cars. Use the WAiNK app to check a car's value before you take it in.</p>\n\n      <h2>4. Easy early cash: Shirley's rum</h2>\n      <p>During this Chapter 1 errand, follow the parrot's clue to a wall vent by a yellow generator behind the liquor store. It's missable, so do it when it appears.</p>\n\n      <div class=\"av-tipbox\">\n        <div class=\"av-tipbox-l\">Still being confirmed</div>\n        <p>Early guides disagree on several details: exact payouts, whether store robberies open in Chapter 1 or 2, whether you can sell cars before meeting Moses, and how much Chapter 1 cash carries into Chapter 2. One guide reports that only savings carry over — so banking early is the safe play either way. We'll add numbers once they're consistent across sources.</p>\n      </div>\n      \n      <h2>Sources</h2>\n      <p style=\"font-size:.85rem\">Checked 20 Nov 2026. We only state a fact here when at least two of these agree; anything else is marked as unconfirmed.</p>\n      <ul style=\"font-size:.85rem;line-height:1.8\">\n        <li><a href=\"https://www.vice.com/en/article/gta-6-how-to-make-money-fast/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Vice — how to make money fast in GTA 6</a></li><li><a href=\"https://outputlag.com/guides/gta-6-make-money-fast/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Output Lag — GTA 6 money guide</a></li><li><a href=\"https://www.redbull.com/int-en/gta-6-beginners-guide\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Red Bull Gaming — beginner's guide (cash loss, stash)</a></li><li><a href=\"https://nerdschalk.com/gta-6-beginner-tips-first-hours-keys\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Nerds Chalk — first hours in the Keys (Shirley's rum)</a></li>\n      </ul>\n    "},"GTA 6 story structure — chapters, mission count and missables":{"lead":"How long the story is, how it is split, the Chapter 1 mission order, and what you can miss. Mission names only — no plot spoilers.","cat":"Story Mode","badge":"Sourced · checked 20 Nov 2026","difficulty":"Info","protagonist":"Jason & Lucia","loadout":"None needed","body":"\n      <h2>The shape of the story</h2>\n      <p>After a Prologue, the story runs across <strong>five chapters</strong> with <strong>118 main missions</strong> in mission lists published so far:</p>\n      <ul>\n        <li>Chapter 1 — 25 missions</li>\n        <li>Chapter 2 — 18 missions</li>\n        <li>Chapter 3 — 31 missions</li>\n        <li>Chapter 4 — 34 missions</li>\n        <li>Chapter 5 — 10 missions</li>\n      </ul>\n      <p>Optional missions and side activities come on top of these.</p>\n\n      <h2>Chapter 1 main missions, in order</h2>\n      <ol class=\"av-steps\">\n        <li>Gone Fishing</li><li>Gear Up</li><li>Lab Fees</li><li>Just a Scratch</li><li>Unwanted Attention</li>\n        <li>Pipework</li><li>Hey Arnold!</li><li>Island Dreams</li><li>Feng Shui</li><li>Coming Home</li>\n        <li>Clean Up After Donnie</li><li>Buck Me</li><li>Down to Earth</li><li>Deposit Cash Into BuckMe</li><li>Save for the Future</li>\n        <li>Day Release</li><li>Clear Skies</li><li>Building a Life</li><li>Swamped</li><li>Don Gone</li>\n        <li>Donnie's Lost Drugs</li><li>Recalibration</li><li>Tourist Trap</li><li>Home Sweet Home</li><li>Discharge Time</li>\n      </ol>\n\n      <h2>Replays and missables</h2>\n      <p>Completed story missions <strong>can't be replayed</strong>, so make a manual save at the start and end of each chapter. Some optional missions are time-limited and disappear if you don't take them when they appear (for example Shirley's rum in Chapter 1) — one walkthrough reports these don't affect trophies or 100% completion.</p>\n\n      <p style=\"font-size:.85rem;color:var(--muted)\"><strong>Note:</strong> chapter names and exact optional-mission lists differ slightly between early sources, so we've left them out until they settle.</p>\n      \n      <h2>Sources</h2>\n      <p style=\"font-size:.85rem\">Checked 20 Nov 2026. We only state a fact here when at least two of these agree; anything else is marked as unconfirmed.</p>\n      <ul style=\"font-size:.85rem;line-height:1.8\">\n        <li><a href=\"https://www.powerpyx.com/gta-6-full-walkthrough-all-missions/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">PowerPyx — full walkthrough, all missions</a></li><li><a href=\"https://beebom.com/gta-6-missions-list-walkthrough/\" target=\"_blank\" rel=\"noopener\" style=\"color:var(--gold)\">Beebom — GTA 6 missions list</a></li>\n      </ul>\n    "}},"cheats":[{"name":"$250,000","cat":"player","desc":"Adds $250,000 cash. The only money cheat in the game.","code":"U R D L U L D R","unlock":"Finish the story"},{"name":"Raise Heat Level","cat":"player","desc":"Raises your heat level.","code":"L D R D U D U","unlock":"Lose a 3-star Wanted Level 25 times"},{"name":"Raise Wanted Level","cat":"player","desc":"Adds to your Wanted Level.","code":"L D R D U R U","unlock":"Lose a 3-star Wanted Level 50 times"},{"name":"Unlimited Focus","cat":"player","desc":"Your Focus meter never runs out.","code":"D U U D U D U D U R","unlock":"Finish the story"},{"name":"Body Armor","cat":"player","desc":"Adds body armor to your loadout.","code":"D U L U U U U U D D","unlock":"Complete 100 workouts"},{"name":"Drunk","cat":"player","desc":"","code":null,"unlock":null},{"name":"No Fall Damage","cat":"player","desc":"","code":null,"unlock":null},{"name":"Parachute","cat":"player","desc":"","code":null,"unlock":null},{"name":"Repair Vehicle","cat":"player","desc":"","code":null,"unlock":null},{"name":"Unlimited Nitrous","cat":"player","desc":"","code":null,"unlock":null},{"name":"Max Ammo","cat":"combat","desc":"Fills every weapon you carry.","code":"D U R D L L U U D L","unlock":"Earn 25 bronze medals (or better) at shooting ranges"},{"name":"Infinite Ammo","cat":"combat","desc":"Ammo never runs out.","code":"D U R D L L U D D D","unlock":"Earn 25 silver medals (or better) at shooting ranges"},{"name":"No Reload","cat":"combat","desc":"Unlimited ammo with no reloading.","code":"D U R D L L U D D U","unlock":"Earn 25 gold medals at shooting ranges"},{"name":"Attack Force","cat":"combat","desc":"Bullets and melee hits launch people.","code":"D U L L R D D U D","unlock":"Finish the story"},{"name":"Exploding Balls","cat":"combat","desc":"Sports balls explode on impact.","code":"D U L L R D D U R","unlock":"Damage 20 enemies with explosives"},{"name":"Vehicle Force","cat":"combat","desc":"Hitting people with a vehicle launches them.","code":"D U L L R D L U D","unlock":"Kill 25 enemies with a vehicle"},{"name":"All Explosive Weapons","cat":"combat","desc":"","code":null,"unlock":null},{"name":"Incendiary Ammo","cat":"combat","desc":"","code":null,"unlock":null},{"name":"Exploding Bottles","cat":"combat","desc":"","code":null,"unlock":null},{"name":"Explosive Shotgun","cat":"combat","desc":"","code":null,"unlock":null},{"name":"Hauners H-AT","cat":"combat","desc":"","code":null,"unlock":null},{"name":"Maibatsu Boomazoom","cat":"vehicle","desc":"Spawns the Maibatsu Boomazoom.","code":"L U R D L L U L","unlock":"Complete 5 shopping challenges"},{"name":"MTL Pumper","cat":"vehicle","desc":"Spawns the MTL Pumper.","code":"L U R D L R R U","unlock":"Shown in the Progress menu"},{"name":"HVY Bulldozer","cat":"vehicle","desc":"Spawns the HVY Bulldozer.","code":"L U R D L R R D","unlock":"Shown in the Progress menu"},{"name":"Interstate Ambulance","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Airboat 09","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Bravado Banshee","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Tuff BMX","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Nagasaki Carbon RS","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"'65 Vapid Dominator","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Progen Emerus","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Inflatable Flamingo","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Vapid Stanier G2 Taxi","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Hauners P-996 Lazer","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Lapwing Mallard","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Brimstone Golfer","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Hauners Rhino Tank","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Maibatsu Sanchez","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Nagasaki Sea Sparrow","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Speeder 700 GT","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Truffade Thrax","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Western Zombie Bobber","cat":"vehicle","desc":"Vehicle spawn.","code":null,"unlock":null},{"name":"Cycle Weather","cat":"world","desc":"Switches to the next weather type.","code":"D R U D R U R","unlock":"Disputed — sources disagree (finish the story vs. reveal the whole map)"},{"name":"Move Time Forward","cat":"world","desc":"","code":null,"unlock":null},{"name":"Pause Time of Day","cat":"world","desc":"","code":null,"unlock":null},{"name":"Cataclysm","cat":"filter","desc":"Murky, smoky screen filter.","code":"D D U R R U L L R R","unlock":"Shown in the Progress menu"},{"name":"Dollhouse","cat":"filter","desc":"Bright colours with a narrow picture.","code":"D D U R R U L L D R","unlock":"Spend 8 hours with your partner"},{"name":"Faded Glory","cat":"filter","desc":"Old colour CRT TV look.","code":"D D U R R U L L L R","unlock":"Rob 50 stores with your partner"},{"name":"Golden Hour","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Powdered Sugar","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Pinhole","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Neon Jungle","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Yesteryear","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Videotape","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Dark Mirror","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Migraine","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Bubblegum","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Fast Forward","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Fisheye","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Pixel Art","cat":"filter","desc":"Screen filter.","code":null,"unlock":null},{"name":"Hellscape","cat":"filter","desc":"Screen filter.","code":null,"unlock":null}],"cheatsLastChecked":"20 Nov 2026"};

async function handleVaultContent(request, env) {
  const email = await getSessionEmail(request, env);
  if (!email) return json({ error: 'Not signed in', authRequired: true }, 401);
  const str = await env.VICE_VAULT_KV.get(`user:${email}`);
  if (!str || !hasActiveAccess(JSON.parse(str))) return json({ error: 'Vault Pass required' }, 403);
  return new Response(JSON.stringify(VAULT_CONTENT), {
    status: 200,
    headers: { ...CORS, 'Cache-Control': 'private, no-store' }
  });
}