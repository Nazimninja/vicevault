/**
 * ═══════════════════════════════════════════════════════════
 * VICE VAULT — CLOUDFLARE WORKER
 * Newsletter signup + Waitlist handler
 * Deploy at: workers.dev / vicevault.live/api/*
 *
 * KV Namespace binding: VICE_VAULT_KV
 * Environment variables needed:
 *   RESEND_API_KEY    — from resend.com (free tier: 3000 emails/mo)
 *   FROM_EMAIL        — noreply@vicevault.linkwa.in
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
// browser Pixel is blocked. Uses the Razorpay payment ID as event_id, the same ID the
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
const NURTURE_STEPS = [
  { step: 1, afterDays: 2 },   // free beginner tips (value)
  { step: 2, afterDays: 5 }    // Vault Pass offer
];
const NURTURE_MAX_PER_RUN = 30; // Resend free tier = 100 emails/day; leave room for receipts and welcomes

async function queueNurture(email, step, afterDays, env) {
  const due = Date.now() + afterDays * 86400 * 1000;
  await env.VICE_VAULT_KV.put(`nurture:${String(due).padStart(13, '0')}:${step}:${email}`, '1', { expirationTtl: 60 * 86400 });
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
    await env.VICE_VAULT_KV.delete(k.name);

    const rec = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
    if (!rec || JSON.parse(rec).active === false) continue;          // unsubscribed
    const userStr = await env.VICE_VAULT_KV.get(`user:${email}`);
    if (userStr && hasActiveAccess(JSON.parse(userStr))) continue;   // already a paying member

    await sendNurtureEmail(email, step, env);
    sent++;
    const next = NURTURE_STEPS.find(s => s.step === step + 1);
    if (next) {
      const prev = NURTURE_STEPS.find(s => s.step === step);
      await queueNurture(email, next.step, next.afterDays - (prev ? prev.afterDays : 0), env);
    }
  }
}

async function sendNurtureEmail(email, step, env) {
  const unsub = await unsubscribeUrl(email, env);
  const subject = step === 1
    ? 'The GTA 6 mistake that costs new players all their cash'
    : 'Every Vice Vault guide for ₹499 this month';
  const html = step === 1 ? nurtureTipsHTML(unsub) : nurtureOfferHTML(unsub);
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'noreply@vicevault.linkwa.in', to: email, subject, html,
        headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' }
      })
    });
  } catch (e) { console.error('Nurture email error:', e.message); }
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
// Plans don't auto-renew: after the paid period ends the member keeps access for a
// 7-day grace period to renew, then it ends. `subscribed` only means "has not cancelled".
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
    } else if (url.pathname === '/api/pay/create-order' && request.method === 'POST') {
      response = await handleCreateOrder(request, env);
    } else if (url.pathname === '/api/pay/verify' && request.method === 'POST') {
      response = await handleVerifyPayment(request, env);
    } else if (url.pathname === '/api/pay/gumroad/checkout' && request.method === 'POST') {
      response = await handleGumroadCheckout(request, env);
    } else if (url.pathname === '/api/pay/gumroad/ping' && request.method === 'POST') {
      response = await handleGumroadPing(request, env);
    } else if (url.pathname === '/api/pay/upi/info' && request.method === 'POST') {
      response = await handleUpiInfo(request, env);
    } else if (url.pathname === '/api/pay/upi/submit' && request.method === 'POST') {
      response = await handleUpiSubmit(request, env);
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
    ctx.waitUntil(runNurture(env));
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
    await sendWelcomeEmail(email, position, env, 'waitlist');
    await queueNurture(email, NURTURE_STEPS[0].step, NURTURE_STEPS[0].afterDays, env);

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
      message: `You're on the list! Check your email.`,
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
async function handleNewsletter(request, env) {
  try {
    const body = await request.json();
    const email = (body.email || '').toLowerCase().trim();

    if (!isValidEmail(email)) {
      return json({ error: 'Invalid email address' }, 400);
    }

    const existing = await env.VICE_VAULT_KV.get(`newsletter:${email}`);
    if (existing && JSON.parse(existing).active !== false) {
      return json({ success: true, duplicate: true, message: "You're already subscribed — check your inbox for the cheat sheet." });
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
    await sendWelcomeEmail(email, null, env, 'newsletter');
    await queueNurture(email, NURTURE_STEPS[0].step, NURTURE_STEPS[0].afterDays, env);

    // Report the signup to Meta (server side, same event ID as the browser Pixel)
    if (typeof body.eventId === 'string' && body.eventId.length <= 64) {
      await sendMetaLead(env, request, { email, eventId: body.eventId, fbp: body.fbp, fbc: body.fbc, sourceUrl: body.sourceUrl, source });
    }

    return json({
      success: true,
      message: "Done! The cheat sheet is on its way to your inbox.",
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
  if (!env.RESEND_API_KEY) return; // Skip if no key configured

  const isWaitlist = type === 'waitlist';
  const isPremium = type === 'premium';
  
  let subject = 'Your GTA 6 cheat sheet: all 18 known codes 🎮';
  if (isPremium) {
    subject = 'Your Vault Pass is active — welcome to Vice Vault 🔑';
  }

  // Waitlist and newsletter signups both get the cheat sheet; purchases get the receipt-style welcome
  const unsub = isPremium ? null : await unsubscribeUrl(email, env);
  const html = isPremium ? premiumEmailHTML(details) : cheatSheetEmailHTML(unsub);
  const extraHeaders = unsub ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined;

  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'noreply@vicevault.linkwa.in',
        to: email,
        subject,
        html,
        ...(extraHeaders ? { headers: extraHeaders } : {}),
      }),
    });
  } catch (err) {
    console.error('Email send error:', err);
    // Don't fail the request if email fails
  }
}

// ─── ADMIN NOTIFICATION ─────────────────────────────────────
async function sendAdminNotification(count, env) {
  if (!env.RESEND_API_KEY || !env.ADMIN_EMAIL) return;
  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: env.FROM_EMAIL || 'noreply@vicevault.linkwa.in',
        to: env.ADMIN_EMAIL,
        subject: `🎯 Vice Vault waitlist hit ${count.toLocaleString()} signups`,
        html: `<p>Vice Vault waitlist just crossed <strong>${count.toLocaleString()}</strong> signups. Keep going!</p>`,
      }),
    });
  } catch {}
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
  <h1 style="font-size:22px;margin:0 0 8px">Every Vice Vault guide for ₹499</h1>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:0 0 16px">One Vault Pass, 30 days, everything unlocked.</p>
  <div style="background:#0f0d1c;border:1px solid #26233a;border-radius:10px;padding:16px 18px;font-size:14px;color:#ede8df;line-height:1.8">
    ✓ Every guide in the vault, plus each new one as it's published<br>
    ✓ Early money, wanted level &amp; heat and story structure guides<br>
    ✓ Full cheat vault: all 61 cheats with unlock challenges<br>
    ✓ Tell us which topics to cover next<br>
    ✓ Discord crew channel
  </div>
  <p style="font-size:14px;color:#b9b6c8;line-height:1.6;margin:16px 0">Every fact is checked against at least two released-game sources before we publish it. One payment for 30 days, and it never auto-renews.</p>
  <p style="text-align:center;margin:22px 0"><a href="https://vicevault.live/signup?utm_source=email&utm_medium=nurture&utm_campaign=vault-pass-offer" style="${EMAIL_BTN}">Get the Vault Pass — ₹499</a></p>
  <p style="font-size:13px;color:#9a97ab;line-height:1.6;margin:0">Want to see everything first? <a href="https://vicevault.live/preorder?utm_source=email&utm_medium=nurture&utm_campaign=vault-pass-offer" style="color:#ff3d9a">See what's inside</a>.</p>`,
    unsubUrl, "You're getting this because you asked for the Vice Vault cheat sheet. This is the last offer email in the series.");
}

function premiumEmailHTML(tier) {
  const tierName = 'Vault Pass';
  const priceLabel = '₹499 · 30 days of access';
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
      <div style="font-size:12px;color:#7a788a">${priceLabel} · no auto-renewal</div>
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
    <a href="https://vicevault.live/dashboard.html" style="display:inline-block;background-color:#0070f3;color:#030308;font-size:13px;font-weight:800;letter-spacing:1.5px;text-transform:uppercase;padding:14px 35px;border-radius:2px;text-decoration:none;margin-bottom:30px">Go to Dashboard →</a>
    <div style="font-size:11px;color:#7a788a;border-top:1px solid rgba(255,255,255,0.05);padding-top:20px;line-height:1.6;text-align:center">
      Got questions? Hit us up at support@vicevault.linkwa.in. Plans don't auto-renew: your access runs for the period you paid for, and we'll never charge you again unless you choose to renew.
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
    if (env.RESEND_API_KEY) {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: env.FROM_EMAIL || 'noreply@vicevault.linkwa.in',
          to: cleanEmail,
          subject: `${otp} is your Vice Vault verification code`,
          html: otpEmailHTML(otp),
        }),
      });
    } else {
      console.log(`Resend not configured. Generated OTP for ${cleanEmail}: ${otp}`);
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
        if (user.founder && env.DISCORD_FOUNDER_ROLE_ID) {
          rolesToAssign.push(env.DISCORD_FOUNDER_ROLE_ID);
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

    // Cancelling never shortens a period the member already paid for: access runs to
    // subscriptionExpiresAt, then the 7-day grace period, then ends (plans don't auto-renew).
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

// ─── RAZORPAY: CREATE ORDER ────────────────────────────────
// One product: the Vault Pass, ₹499 for 30 days. It is stored as tier "pro" so existing
// access checks and Discord roles keep working. Older soldier/elite members keep what they paid for.
const VAULT_PASS_TIER = 'pro';
const VAULT_PASS_PRICE_PAISE = 49900; // ₹499
const TIER_ACCESS_DAYS = { soldier: 30, pro: 30, elite: 30 };

async function handleCreateOrder(request, env) {
  try {
    const sessionEmail = await getSessionEmail(request, env);
    if (!sessionEmail) {
      return json({ error: 'Please sign in before checking out.' }, 401);
    }
    await request.json().catch(() => ({})); // any tier sent by an old page is ignored

    const tier = VAULT_PASS_TIER;
    const amount = VAULT_PASS_PRICE_PAISE;

    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return json({ error: 'Payment gateway not configured.' }, 500);
    }

    const credentials = btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`);

    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${credentials}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        amount,
        currency: 'INR',
        receipt: `vv_${tier}_${Date.now()}`,
        payment_capture: 1,
        notes: { email: sessionEmail, tier }
      })
    });

    if (!rzpRes.ok) {
      const err = await rzpRes.text();
      return json({ error: 'Failed to create Razorpay order: ' + err }, 500);
    }

    const order = await rzpRes.json();

    // Bind the order to this account + tier server-side (24h to complete payment)
    await env.VICE_VAULT_KV.put(`order:${order.id}`, JSON.stringify({
      email: sessionEmail, tier, amount, createdAt: new Date().toISOString()
    }), { expirationTtl: 86400 });
    return json({
      success: true,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: env.RAZORPAY_KEY_ID
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── RAZORPAY: VERIFY PAYMENT ──────────────────────────────
async function handleVerifyPayment(request, env) {
  try {
    const sessionEmail = await getSessionEmail(request, env);
    if (!sessionEmail) {
      return json({ error: 'Your session expired. Please sign in again — your payment is safe; contact support if access is not granted.' }, 401);
    }
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, firstName, lastName, fbp, fbc, sourceUrl } = await request.json();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return json({ error: 'Missing payment verification fields' }, 400);
    }
    if (!env.RAZORPAY_KEY_SECRET) {
      return json({ error: 'Payment gateway not configured.' }, 500);
    }

    // Verify HMAC SHA256 signature
    const message = `${razorpay_order_id}|${razorpay_payment_id}`;
    const encoder = new TextEncoder();
    const keyData = encoder.encode(env.RAZORPAY_KEY_SECRET);
    const msgData = encoder.encode(message);

    const cryptoKey = await crypto.subtle.importKey(
      'raw', keyData, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
    );
    const signatureBuffer = await crypto.subtle.sign('HMAC', cryptoKey, msgData);
    const expectedSignature = Array.from(new Uint8Array(signatureBuffer))
      .map(b => b.toString(16).padStart(2, '0')).join('');

    if (!timingSafeEqual(expectedSignature, String(razorpay_signature))) {
      return json({ error: 'Payment verification failed — invalid signature.' }, 400);
    }

    // The order must be one WE created, for THIS signed-in account
    const orderStr = await env.VICE_VAULT_KV.get(`order:${razorpay_order_id}`);
    if (!orderStr) {
      return json({ error: 'Unknown or expired order. Please contact support with your payment ID.' }, 400);
    }
    const order = JSON.parse(orderStr);
    if (order.email !== sessionEmail) {
      return json({ error: 'This payment belongs to a different account.' }, 403);
    }

    const user = await activateVaultPass(env, request, {
      email: sessionEmail, paymentId: razorpay_payment_id, orderId: razorpay_order_id,
      tier: order.tier, amountPaise: order.amount, provider: 'razorpay',
      firstName, lastName, fbp, fbc, sourceUrl
    });
    if (!user) {
      return json({ error: 'This payment has already been used.' }, 409);
    }
    await env.VICE_VAULT_KV.delete(`order:${razorpay_order_id}`);

    return await authSuccess(user, env);
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ACTIVATE A PAID PASS (shared by every payment provider) ──
// Returns the updated user, or null if this payment ID was already used (so webhook retries are safe).
async function activateVaultPass(env, request, {
  email, paymentId, orderId, tier = VAULT_PASS_TIER, amountPaise = VAULT_PASS_PRICE_PAISE, provider,
  firstName, lastName, fbp, fbc, sourceUrl, clientIp, clientUa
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
    lastPaymentId: paymentId,
    lastOrderId: orderId || null,
    lastPaymentProvider: provider || null,
    joinedAt: user.joinedAt || new Date().toISOString()
  };

  // Founding members: the first FOUNDER_LIMIT paying members keep the Founding Member role for life
  if (!user.founder) {
    const n = await claimFounderSpot(cleanEmail, env);
    if (n) {
      user.founder = true;
      user.founderNumber = n;
      if (user.discordUserId) await addDiscordRole(user.discordUserId, env.DISCORD_FOUNDER_ROLE_ID, env);
    }
  }

  await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));

  // Report the sale to Meta (server side) for ad optimisation
  await sendMetaPurchase(env, request, {
    email: cleanEmail, value: amountPaise / 100, tier,
    eventId: paymentId, fbp, fbc, sourceUrl, clientIp, clientUa
  });

  // Send purchase welcome email via Resend
  await sendWelcomeEmail(cleanEmail, tier, env, 'premium');

  // Send Discord Webhook alert
  if (env.DISCORD_WEBHOOK_URL) {
    try {
      await fetch(env.DISCORD_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          embeds: [{
            title: '💳 New Payment Received!',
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
    if (!res.ok || !data.success || p.sale_id !== saleId) {
      return json({ received: true, ignored: 'not verified' });
    }
    if (p.refunded || p.chargebacked || p.disputed) {
      return json({ received: true, ignored: 'refunded' });
    }
    if (p.test && env.GUMROAD_ALLOW_TEST !== 'true') {
      return json({ received: true, ignored: 'test purchase' });
    }

    const recStr = ref && /^[0-9a-f]{24}$/.test(ref) ? await env.VICE_VAULT_KV.get(`gref:${ref}`) : null;
    const rec = recStr ? JSON.parse(recStr) : {};
    const email = String(rec.email || p.email || '').toLowerCase().trim();
    if (!isValidEmail(email)) return json({ received: true, ignored: 'no email' });

    await activateVaultPass(env, request, {
      email, paymentId: `gr_${saleId}`, orderId: ref || null, provider: 'gumroad',
      firstName: rec.firstName, lastName: rec.lastName, fbp: rec.fbp, fbc: rec.fbc,
      sourceUrl: rec.sourceUrl, clientIp: rec.clientIp ?? null, clientUa: rec.clientUa ?? null
    });
    return json({ received: true });
  } catch (e) {
    console.error('Gumroad ping error', e);
    return json({ error: e.message }, 500); // non-2xx makes Gumroad retry
  }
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

async function handleUpiInfo(request, env) {
  const sessionEmail = await getSessionEmail(request, env);
  if (!sessionEmail) return json({ error: 'Please sign in before checking out.' }, 401);
  if (!env.UPI_VPA) return json({ error: 'UPI payments are being set up. Please try again soon.' }, 503);
  // Short note the buyer's UPI app shows, so the admin can match the payment
  const note = 'VV ' + (await sha256Hex(sessionEmail)).slice(0, 6).toUpperCase();
  return json({ success: true, vpa: env.UPI_VPA, name: env.UPI_PAYEE_NAME || "Social Ninja's", amount: UPI_AMOUNT_INR, note });
}

async function handleUpiSubmit(request, env) {
  try {
    const sessionEmail = await getSessionEmail(request, env);
    if (!sessionEmail) return json({ error: 'Please sign in before checking out.' }, 401);
    const body = await request.json().catch(() => ({}));
    const utr = String(body.utr || '').replace(/\s+/g, '');
    if (!/^\d{12}$/.test(utr)) {
      return json({ error: 'The UPI transaction ID (UTR) is the 12-digit number in your UPI app\'s payment details.' }, 400);
    }
    if (await env.VICE_VAULT_KV.get(`upiclaim:${utr}`)) {
      return json({ error: 'This transaction ID has already been submitted.' }, 409);
    }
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
      utr, email: sessionEmail, status: 'pending', submittedAt: new Date().toISOString(),
      firstName: str(body.firstName, 60), lastName: str(body.lastName, 60),
      fbp: str(body.fbp, 100), fbc: str(body.fbc, 500),
      sourceUrl: typeof body.sourceUrl === 'string' && body.sourceUrl.startsWith(SITE_ORIGIN + '/') ? body.sourceUrl.slice(0, 500) : '',
      clientIp: request.headers.get('CF-Connecting-IP') || null,
      clientUa: (request.headers.get('User-Agent') || '').slice(0, 500) || null
    };
    await env.VICE_VAULT_KV.put(`upiclaim:${utr}`, JSON.stringify(claim));
    await notifyDiscord(env, '🟠 UPI payment to confirm', [
      { name: 'Email', value: sessionEmail, inline: true },
      { name: 'UTR', value: utr, inline: true },
      { name: 'Amount', value: `₹${UPI_AMOUNT_INR}`, inline: true }
    ]);
    return json({ success: true });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

async function handleAdminUpiClaims(env) {
  const list = await env.VICE_VAULT_KV.list({ prefix: 'upiclaim:' });
  const claims = [];
  for (const k of list.keys) {
    const c = JSON.parse(await env.VICE_VAULT_KV.get(k.name) || 'null');
    if (c) claims.push({ utr: c.utr, email: c.email, status: c.status, submittedAt: c.submittedAt, decidedAt: c.decidedAt || null });
  }
  claims.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
  return json({ success: true, claims });
}

async function handleAdminUpiDecide(request, env) {
  try {
    const { utr, approve } = await request.json();
    if (!/^\d{12}$/.test(String(utr || ''))) return json({ error: 'Invalid UTR' }, 400);
    const str = await env.VICE_VAULT_KV.get(`upiclaim:${utr}`);
    if (!str) return json({ error: 'Claim not found' }, 404);
    const claim = JSON.parse(str);
    if (claim.status !== 'pending') return json({ error: `Already ${claim.status}` }, 409);

    claim.status = approve ? 'approved' : 'rejected';
    claim.decidedAt = new Date().toISOString();
    await env.VICE_VAULT_KV.put(`upiclaim:${utr}`, JSON.stringify(claim));

    if (approve) {
      await activateVaultPass(env, request, {
        email: claim.email, paymentId: `upi_${utr}`, orderId: utr, provider: 'upi',
        firstName: claim.firstName, lastName: claim.lastName, fbp: claim.fbp, fbc: claim.fbc,
        sourceUrl: claim.sourceUrl, clientIp: claim.clientIp ?? null, clientUa: claim.clientUa ?? null
      });
    }
    return json({ success: true, status: claim.status });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: GET STATS ──────────────────────────────────────
async function handleAdminStats(env) {
  try {
    const userList = await env.VICE_VAULT_KV.list({ prefix: 'user:' });
    let totalMembers = userList.keys.length;
    let activeSubs = 0;
    let soldierCount = 0;
    let proCount = 0;
    let eliteCount = 0;

    for (const key of userList.keys) {
      const val = await env.VICE_VAULT_KV.get(key.name);
      if (val) {
        try {
          const user = JSON.parse(val);
          if (hasActiveAccess(user)) {
            activeSubs++;
            if (user.tier === 'soldier') soldierCount++;
            else if (user.tier === 'elite') eliteCount++;
            else proCount++; // default/pro
          }
        } catch(e) {}
      }
    }

    const waitlistCount = await realWaitlistCount(env);

    // Monthly revenue from members with active access. New sales are all the ₹499 Vault Pass (tier "pro");
    // soldier/elite counts are legacy members from the old three-tier pricing.
    const mrr = (soldierCount * 299) + (proCount * 499) + (eliteCount * 999);

    return json({
      success: true,
      stats: {
        totalMembers,
        activeSubs,
        soldierCount,
        proCount,
        eliteCount,
        waitlistCount,
        mrr
      }
    });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: LIST MEMBERS ───────────────────────────────────
async function handleAdminUsers(env) {
  try {
    const userList = await env.VICE_VAULT_KV.list({ prefix: 'user:' });
    const users = [];
    for (const key of userList.keys) {
      const val = await env.VICE_VAULT_KV.get(key.name);
      if (val) {
        try {
          users.push(publicUser(JSON.parse(val)));
        } catch(e) {}
      }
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
    const wlList = await env.VICE_VAULT_KV.list({ prefix: 'waitlist:' });
    const waitlist = [];
    for (const key of wlList.keys) {
      if (key.name === 'waitlist:count') continue;
      const val = await env.VICE_VAULT_KV.get(key.name);
      if (val) {
        try {
          waitlist.push(JSON.parse(val));
        } catch(e) {
          waitlist.push({ email: val, joinedAt: new Date().toISOString() });
        }
      }
    }
    // Sort by joinedAt descending
    waitlist.sort((a, b) => new Date(b.joinedAt || 0) - new Date(a.joinedAt || 0));
    return json({ success: true, waitlist });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// ─── ADMIN: UPDATE MEMBER ──────────────────────────────────
async function handleAdminUpdateUser(request, env) {
  try {
    const { email, tier, subscribed, subscriptionExpiresAt } = await request.json();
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

    await env.VICE_VAULT_KV.put(`user:${cleanEmail}`, JSON.stringify(user));
    return json({ success: true, user: publicUser(user) });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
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
