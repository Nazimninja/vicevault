/**
 * ═══════════════════════════════════════════════════════════
 * VICE VAULT — GLOBAL COUNTDOWN + PREORDER SYSTEM
 * File: vv-global.js
 * Include in every page: <script src="vv-global.js"></script>
 * Also requires: vv-global.css (included below as injected style)
 * ═══════════════════════════════════════════════════════════
 *
 * What this file does:
 * 1. Injects a sticky launch countdown bar at the top of every page
 * 2. Injects the preorder deal modal (opens on CTA click)
 * 3. Runs the live countdown timer
 * 4. Handles preorder deal selection + email capture
 * 5. Tracks referral source via URL params
 *
 * HOW TO USE:
 * Add before </body> on every HTML page:
 * <script src="vv-global.js"></script>
 *
 * To open preorder modal from any button:
 * onclick="VV.openPreorder()"
 *
 * To set launch date, change LAUNCH_DATE below.
 * ═══════════════════════════════════════════════════════════
 */

(function () {
  'use strict';

  // ─── CONFIG ──────────────────────────────────────────────
  // UPDATE THIS to the actual GTA 6 / Vice Vault launch date
  const LAUNCH_DATE = new Date('2026-11-19T06:00:00+05:30');

  const API_BASE = window.location.hostname.includes('localhost') || window.location.hostname.includes('127.0.0.1')
    ? 'http://localhost:8787'
    : 'https://vicevault.live';

  function setupCustomCursorHover(el) {
    const cur = document.getElementById('cur');
    const crng = document.getElementById('crng');
    if (!cur || !crng || !el) return;
    el.addEventListener('mouseenter', () => {
      cur.style.width = '16px'; cur.style.height = '16px';
      crng.style.width = '52px'; crng.style.height = '52px';
      crng.style.opacity = '.9';
    });
    el.addEventListener('mouseleave', () => {
      cur.style.width = '10px'; cur.style.height = '10px';
      crng.style.width = '36px'; crng.style.height = '36px';
      crng.style.opacity = '.5';
    });
  }

  // Google Analytics ID (e.g., 'G-XXXXXXXXXX')
  // Centralizes tracking: set this and GA4 is enabled across all pages automatically!
  const GA_TRACKING_ID = '';

  // Meta Pixel / dataset ID from Events Manager (e.g. '123456789012345'). Empty = Pixel off.
  // Also set META_PIXEL_ID in wrangler.toml so the Worker sends the matching server-side Purchase.
  const META_PIXEL_ID = '1647353937424013'; // "Vice Vault" dataset, Social Ninja's business portfolio
  const TIER_VALUE_INR = { soldier: 299, pro: 699, elite: 999 };

  const PREORDER_DEALS = [
    // One product: the Vault Pass. Must match preorder.html and worker.js (VAULT_PASS_PRICE_PAISE).
    // Internal id stays 'pro' so existing access checks keep working.
    // List only features that actually exist — no invented content or reference prices.
    {
      id: 'pro',
      name: 'Vault Pass',
      price: 699,
      period: 'month',
      badge: '🔑 Everything unlocked',
      color: 'var(--blue)',
      hot: true,
      features: [
        'Every guide, plus each new one as it\'s published',
        'Full cheat vault — all 61 cheats with unlock challenges',
        'Verified Leonida locations board',
        'Discord crew channel',
        'Guide topic requests',
      ],
      locked: [],
      note: null,
    },
  ];

  // ─── INJECT CSS ──────────────────────────────────────────
  const css = `
/* VV COUNTDOWN BAR */
#vv-bar {
  position: fixed;
  top: 0; left: 0; right: 0;
  z-index: 9000;
  background: linear-gradient(90deg, #0d0d18, #131320, #0d0d18);
  border-bottom: 1px solid rgba(0,112,243,0.25);
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 1.5rem;
  transform: translateY(-100%);
  animation: vv-bar-in 0.6s 0.5s cubic-bezier(0.4,0,0.2,1) forwards;
}
@keyframes vv-bar-in {
  to { transform: translateY(0); }
}
#vv-bar.vv-bar-hidden { display: none; }

.vv-bar-left {
  display: flex;
  align-items: center;
  gap: 0.8rem;
  flex: 1;
}
.vv-bar-pulse {
  width: 6px; height: 6px;
  border-radius: 50%;
  background: #0070f3;
  animation: vv-pulse 2s ease-in-out infinite;
  flex-shrink: 0;
}
@keyframes vv-pulse {
  0%,100%{ box-shadow: 0 0 0 0 rgba(0,112,243,0.7); }
  50%{ box-shadow: 0 0 0 6px rgba(0,112,243,0); }
}
.vv-bar-label {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.7rem;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #ede8df;
  white-space: nowrap;
}
.vv-bar-label .vv-bl-accent { color: #0070f3; }

.vv-countdown {
  display: flex;
  align-items: center;
  gap: 0.3rem;
  flex-shrink: 0;
}
.vv-cd-unit {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 36px;
}
.vv-cd-num {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.1rem;
  line-height: 1;
  color: #0070f3;
  background: rgba(0,112,243,0.08);
  border: 1px solid rgba(0,112,243,0.2);
  border-radius: 3px;
  padding: 0.1rem 0.4rem;
  min-width: 32px;
  text-align: center;
}
.vv-cd-label {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.45rem;
  font-weight: 800;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: #7a788a;
  margin-top: 1px;
}
.vv-cd-sep {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1rem;
  color: rgba(0,112,243,0.4);
  margin-bottom: 8px;
}

.vv-bar-cta {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.68rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  background: #0070f3;
  color: #030308;
  border: none;
  padding: 0.38rem 1rem;
  border-radius: 2px;
  cursor: pointer;
  transition: background 0.2s, transform 0.15s;
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: 0;
}
.vv-bar-cta:hover { background: #00a3ff; transform: translateY(-1px); }

.vv-bar-close {
  background: none;
  border: none;
  color: #7a788a;
  font-size: 1rem;
  cursor: pointer;
  padding: 0.2rem 0.4rem;
  margin-left: 0;
  line-height: 1;
  transition: color 0.2s;
  flex-shrink: 0;
}
.vv-bar-close:hover { color: #ede8df; }

/* Offset nav for the bar */
body.vv-bar-active nav { top: 44px !important; }
body.vv-bar-active .hero,
body.vv-bar-active .about-hero,
body.vv-bar-active .drop-hero { padding-top: calc(120px + 44px) !important; }

/* VV PREORDER MODAL */
#vv-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 9500;
  background: rgba(3,3,8,0.88);
  backdrop-filter: blur(12px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.25s ease;
}
#vv-modal-overlay.vv-open {
  opacity: 1;
  pointer-events: all;
}
#vv-modal {
  background: #0d0d18;
  border: 1px solid rgba(0,112,243,0.25);
  border-radius: 8px;
  width: 100%;
  max-width: 840px;
  max-height: 90vh;
  overflow-y: auto;
  position: relative;
  transform: translateY(20px) scale(0.98);
  transition: transform 0.25s ease;
}
#vv-modal-overlay.vv-open #vv-modal {
  transform: translateY(0) scale(1);
}
#vv-modal::-webkit-scrollbar { width: 4px; }
#vv-modal::-webkit-scrollbar-thumb { background: #2a2838; }

.vvm-header {
  padding: 2rem 2rem 1.5rem;
  border-bottom: 1px solid rgba(255,255,255,0.07);
  position: relative;
}
.vvm-close {
  position: absolute;
  top: 1.2rem; right: 1.2rem;
  background: rgba(255,255,255,0.06);
  border: 1px solid rgba(255,255,255,0.1);
  color: #7a788a;
  width: 32px; height: 32px;
  border-radius: 50%;
  font-size: 0.9rem;
  cursor: pointer;
  display: flex; align-items: center; justify-content: center;
  transition: all 0.2s;
}
.vvm-close:hover { background: rgba(255,255,255,0.1); color: #ede8df; }

.vvm-eye {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.62rem;
  font-weight: 800;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: #0070f3;
  margin-bottom: 0.4rem;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.vvm-eye-dot {
  width: 5px; height: 5px;
  border-radius: 50%;
  background: #0070f3;
  animation: vv-pulse 1.5s ease-in-out infinite;
}
.vvm-title {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 2rem;
  letter-spacing: 0.06em;
  color: #ede8df;
  margin-bottom: 0.3rem;
}
.vvm-sub {
  font-size: 0.84rem;
  color: #7a788a;
  line-height: 1.6;
}

/* Countdown in modal */
.vvm-countdown {
  display: flex;
  gap: 0.6rem;
  margin-top: 1rem;
  flex-wrap: wrap;
}
.vvm-cd-unit {
  background: rgba(0,112,243,0.07);
  border: 1px solid rgba(0,112,243,0.18);
  border-radius: 4px;
  padding: 0.5rem 0.8rem;
  text-align: center;
  min-width: 60px;
}
.vvm-cd-num {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.6rem;
  color: #0070f3;
  line-height: 1;
}
.vvm-cd-label {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.58rem;
  font-weight: 800;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #7a788a;
}

/* Deal cards */
.vvm-deals {
  display: grid;
  grid-template-columns: 1fr;
  gap: 1px;
  background: rgba(255,255,255,0.07);
  margin: 0;
}
.vvm-deal {
  background: #0d0d18;
  padding: 1.5rem 1.3rem;
  cursor: pointer;
  transition: background 0.2s;
  position: relative;
  display: flex;
  flex-direction: column;
}
.vvm-deal:hover { background: #131320; }
.vvm-deal.selected {
  background: #131320;
  box-shadow: inset 0 0 0 2px var(--deal-color, #0070f3);
}
.vvm-deal-badge {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.6rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--deal-color, #0070f3);
  margin-bottom: 0.6rem;
  min-height: 1.2rem;
}
.vvm-deal-name {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 1.3rem;
  letter-spacing: 0.08em;
  color: var(--deal-color, #0070f3);
  margin-bottom: 0.3rem;
}
.vvm-deal-price-row {
  display: flex;
  align-items: baseline;
  gap: 0.4rem;
  margin-bottom: 0.15rem;
}
.vvm-deal-orig {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.9rem;
  font-weight: 700;
  color: #7a788a;
  text-decoration: line-through;
}
.vvm-deal-price {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 2.2rem;
  color: #ede8df;
  line-height: 1;
}
.vvm-deal-cur {
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 1rem;
  font-weight: 700;
  color: #7a788a;
}
.vvm-deal-per {
  font-size: 0.72rem;
  color: #7a788a;
  margin-bottom: 1rem;
  font-family: 'Barlow Condensed', sans-serif;
  font-weight: 600;
  letter-spacing: 0.06em;
}
.vvm-deal-note {
  font-size: 0.72rem;
  color: #00d4aa;
  line-height: 1.5;
  margin-bottom: 0.8rem;
  font-style: italic;
}
.vvm-feats {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 0.38rem;
  flex: 1;
}
.vvm-feats li {
  font-size: 0.78rem;
  color: #ede8df;
  display: flex;
  align-items: flex-start;
  gap: 0.45rem;
  line-height: 1.5;
}
.vvm-feats li::before { content: '✓'; color: #0070f3; flex-shrink: 0; margin-top: 1px; font-weight: 700; }
.vvm-feats li.vvm-locked { color: #7a788a; opacity: 0.45; }
.vvm-feats li.vvm-locked::before { content: '×'; color: #2a2838; }
.vvm-select-check {
  position: absolute;
  top: 0.8rem; right: 0.8rem;
  width: 20px; height: 20px;
  border-radius: 50%;
  background: var(--deal-color, #0070f3);
  display: flex; align-items: center; justify-content: center;
  font-size: 0.7rem; color: #030308;
  opacity: 0;
  transform: scale(0.5);
  transition: opacity 0.2s, transform 0.2s;
}
.vvm-deal.selected .vvm-select-check { opacity: 1; transform: scale(1); }

/* Footer */
.vvm-footer {
  padding: 1.5rem 2rem;
  border-top: 1px solid rgba(255,255,255,0.07);
}
.vvm-form {
  display: flex;
  gap: 0.6rem;
  flex-wrap: wrap;
  margin-bottom: 0.8rem;
}
.vvm-email {
  flex: 1;
  min-width: 220px;
  background: #131320;
  border: 1px solid rgba(255,255,255,0.14);
  color: #ede8df;
  font-family: 'Barlow', sans-serif;
  font-size: 0.9rem;
  padding: 0.85rem 1rem;
  border-radius: 3px;
  outline: none;
  transition: border-color 0.2s;
}
.vvm-email::placeholder { color: #7a788a; }
.vvm-email:focus { border-color: #0070f3; }
.vvm-submit {
  background: #0070f3;
  color: #030308;
  font-family: 'Barlow Condensed', sans-serif;
  font-size: 0.88rem;
  font-weight: 800;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  padding: 0.85rem 1.8rem;
  border-radius: 3px;
  border: none;
  cursor: pointer;
  transition: background 0.2s, transform 0.15s;
  white-space: nowrap;
}
.vvm-submit:hover { background: #00a3ff; transform: translateY(-1px); }
.vvm-submit:disabled { opacity: 0.5; pointer-events: none; }
.vvm-terms {
  font-size: 0.72rem;
  color: #7a788a;
  line-height: 1.6;
}
.vvm-terms a { color: #0070f3; }

/* Success */
.vvm-success {
  display: none;
  text-align: center;
  padding: 2.5rem 2rem;
}
.vvm-success.vvm-shown { display: block; }
.vvm-success-icon { font-size: 3rem; margin-bottom: 0.8rem; }
.vvm-success-title {
  font-family: 'Bebas Neue', sans-serif;
  font-size: 2rem;
  letter-spacing: 0.06em;
  color: #00d4aa;
  margin-bottom: 0.5rem;
}
.vvm-success-sub { font-size: 0.88rem; color: #7a788a; line-height: 1.75; max-width: 400px; margin: 0 auto; }

@media (max-width: 700px) {
  .vvm-deals { grid-template-columns: 1fr; }
  #vv-bar .vv-bar-label .vv-bar-long { display: none; }
  .vvm-header { padding: 1.5rem 1rem; }
  .vvm-footer { padding: 1.2rem 1rem; }
}
@media (max-width: 480px) {
  .vv-countdown { display: none; }
}

/* ═══════════════════════════════════════════════════════════
   PREMIUM EFFECTS (INSPIRA & ANIMATE UI STYLE)
   ═══════════════════════════════════════════════════════════ */

@media (hover: hover) and (pointer: fine) {
  /* DOUBLE-GLOW DYNAMIC CARD BORDERS (Only applies on mouse/stylus devices with hover capability) */
  .bc, .cheat-card, .rc, .deal-card, .tag, .mistake, .secret, .day-card, .tier-card {
    position: relative;
    background-clip: padding-box !important;
    border: 1px solid transparent !important;
    transition: transform 0.3s cubic-bezier(0.2, 0.8, 0.2, 1), border-color 0.3s;
  }
  /* Glowing Border (Underneath) */
  .bc::before, .cheat-card::before, .rc::before, .deal-card::before, .tag::before, .mistake::before, .secret::before, .day-card::before, .tier-card::before {
    content: '';
    position: absolute;
    inset: -1px;
    border-radius: inherit;
    background: radial-gradient(180px circle at var(--mouse-x, 0px) var(--mouse-y, 0px), rgba(0, 112, 243, 0.45), transparent 70%);
    opacity: 0;
    transition: opacity 0.4s ease;
    z-index: 1;
    pointer-events: none;
  }
  /* Inner Light Spotlight */
  .bc::after, .cheat-card::after, .rc::after, .deal-card::after, .tag::after, .mistake::after, .secret::after, .day-card::after, .tier-card::after {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: inherit;
    background: radial-gradient(350px circle at var(--mouse-x, 0px) var(--mouse-y, 0px), rgba(0, 112, 243, 0.14), transparent 50%);
    opacity: 0;
    transition: opacity 0.4s ease;
    z-index: 2;
    pointer-events: none;
  }
  .bc:hover::before, .cheat-card:hover::before, .rc:hover::before, .deal-card:hover::before, .tag:hover::before, .mistake:hover::before, .secret:hover::before, .day-card:hover::before, .tier-card:hover::before,
  .bc:hover::after, .cheat-card:hover::after, .rc:hover::after, .deal-card:hover::after, .tag:hover::after, .mistake:hover::after, .secret:hover::after, .day-card:hover::after, .tier-card:hover::after {
    opacity: 1;
  }
}

/* SHIMMER TEXTS */
.text-shimmer {
  background: linear-gradient(90deg, #ede8df 0%, #7a788a 25%, #ede8df 50%, #7a788a 75%, #ede8df 100%);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: text-shimmer-run 5s linear infinite;
}
.text-shimmer-brand {
  background: linear-gradient(90deg, var(--pink) 0%, var(--purple) 30%, #fff 50%, var(--purple) 70%, var(--pink) 100%);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: text-shimmer-run 5s linear infinite;
}
@keyframes text-shimmer-run {
  to { background-position: 200% center; }
}

/* BORDER BEAM EFFECT */
.border-beam-container {
  position: relative;
}
.border-beam-line {
  position: absolute;
  inset: 0;
  border: 1px solid transparent;
  border-radius: inherit;
  pointer-events: none;
  mask: linear-gradient(#fff 0 0) padding-box, linear-gradient(#fff 0 0);
  mask-composite: exclude;
  -webkit-mask: linear-gradient(#fff 0 0) padding-box, linear-gradient(#fff 0 0);
  -webkit-mask-composite: xor;
  background: linear-gradient(90deg, var(--pink), var(--blue), var(--teal), var(--pink));
  background-size: 200% 200%;
  animation: border-beam-anim 4s linear infinite;
  z-index: 10;
}
@keyframes border-beam-anim {
  0% { background-position: 0% 50%; }
  50% { background-position: 100% 50%; }
  100% { background-position: 0% 50%; }
}

/* DYNAMIC SHOOTING METEORS */
.vv-meteor {
  position: absolute;
  height: 2px;
  width: 2px;
  background-color: #64748b;
  border-radius: 9999px;
  box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.1);
  transform: rotate(215deg);
  animation: vv-meteor-anim 6s linear infinite;
  pointer-events: none;
  z-index: 1;
}
.vv-meteor::before {
  content: '';
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  width: 60px;
  height: 1px;
  background: linear-gradient(90deg, rgba(100, 116, 139, 0.4), transparent);
}
@keyframes vv-meteor-anim {
  0% {
    transform: rotate(215deg) translateX(0);
    opacity: 1;
  }
  70% {
    opacity: 1;
  }
  100% {
    transform: rotate(215deg) translateX(-600px);
    opacity: 0;
  }
}

/* LENIS OVERRIDES FOR FLUID SMOOTHNESS */
html.lenis, html.lenis body, html.lenis-smooth, html.lenis-scrolling {
  height: auto;
  scroll-behavior: auto !important;
}
.lenis-smooth [data-lenis-prevent], html.lenis [data-lenis-prevent] {
  overscroll-behavior: contain;
}
.lenis-stopped {
  overflow: hidden;
}
.lenis-scrolling iframe {
  pointer-events: none;
}

/* UNIFIED MOBILE NAVIGATION OVERLAY */
.nav-close-btn {
  display: none;
  position: fixed;
  top: 1rem;
  right: 1rem;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.15);
  border-radius: 50%;
  width: 40px;
  height: 40px;
  cursor: pointer;
  z-index: 1002;
  color: #fff;
  font-size: 1.2rem;
  line-height: 1;
  transition: background 0.2s;
  align-items: center;
  justify-content: center;
}
/* Show the close button only while the mobile menu is open (it used to cover the menu icon) */
@supports selector(:has(*)) {
  nav:not(:has(.nav-toggle.active)) .nav-close-btn { display: none !important; }
  nav:has(.nav-toggle.active) .nav-toggle { visibility: hidden; }
}
.nav-close-btn:hover {
  background: rgba(255, 255, 255, 0.18);
}
.nav-toggle {
  display: none;
  flex-direction: column;
  justify-content: space-between;
  width: 24px;
  height: 18px;
  background: transparent;
  border: none;
  cursor: pointer;
  padding: 0;
  z-index: 1001;
  position: relative;
  flex-shrink: 0;
}
.nav-toggle .bar {
  width: 100%;
  height: 2px;
  background-color: #fff;
  transition: all 0.3s ease;
  transform-origin: center;
}

@media (max-width: 640px) {
  nav {
    padding: 0 1rem !important;
    height: 56px !important;
  }
  .nav-toggle {
    display: flex !important;
  }
  .nav-close-btn {
    display: flex !important;
  }
  .nav-links {
    display: none !important;
    position: fixed !important;
    top: 0 !important;
    left: 0 !important;
    right: 0 !important;
    bottom: 0 !important;
    width: 100% !important;
    height: 100% !important;
    background: rgba(3, 3, 8, 0.98) !important;
    backdrop-filter: blur(20px) !important;
    -webkit-backdrop-filter: blur(20px) !important;
    flex-direction: column !important;
    justify-content: center !important;
    align-items: center !important;
    gap: 2rem !important;
    z-index: 999 !important;
    padding: 4rem 2rem 2rem !important;
    margin: 0 !important;
    list-style: none !important;
    overflow-y: auto !important;
  }
  .nav-links.active {
    display: flex !important;
  }
  .nav-links a {
    font-size: 1.4rem !important;
    font-weight: 700 !important;
    letter-spacing: 0.12em !important;
    color: #fff !important;
    padding: 0.5rem 1rem !important;
    display: block !important;
    text-align: center !important;
  }
  .nav-links .nav-cta {
    background: linear-gradient(90deg, var(--pink), var(--blue)) !important;
    padding: 0.7rem 2rem !important;
    border-radius: 3px !important;
    margin-top: 0.5rem !important;
    color: #fff !important;
  }
  .nav-toggle.active .bar:nth-child(1) {
    transform: rotate(45deg) translate(5px, 5px);
  }
  .nav-toggle.active .bar:nth-child(2) {
    opacity: 0;
  }
  .nav-toggle.active .bar:nth-child(3) {
    transform: rotate(-45deg) translate(6px, -6px);
  }
  
  /* Logo adjustments */
  .nav-logo img {
    height: 30px !important;
    width: 30px !important;
    object-fit: contain !important;
  }
  .nav-logo-text {
    font-size: 1rem !important;
    letter-spacing: 0.08em !important;
  }
  .nav-logo {
    gap: 0.4rem !important;
  }
  .nav-dot {
    width: 5px !important;
    height: 5px !important;
  }
}
`;

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  // ─── BUILD COUNTDOWN BAR ─────────────────────────────────
  function buildBar() {
    if (document.getElementById('vv-bar')) return;

    const isLive = new Date() >= LAUNCH_DATE;
    const bar = document.createElement('div');
    bar.id = 'vv-bar';
    
    if (isLive) {
      bar.innerHTML = `
        <div class="vv-bar-left">
          <span class="vv-bar-pulse" style="background:#00d4aa;box-shadow:0 0 8px #00d4aa"></span>
          <span class="vv-bar-label">
            <span class="vv-bl-accent" style="color:#00d4aa">GTA 6 IS LIVE:</span>
            <span class="vv-bar-long"> Day-1 Gameplay Walkthroughs, Confirmed Cheats &amp; Interactive Map Active</span>
          </span>
        </div>
        <div class="vv-bar-right" style="display:flex;align-items:center;gap:1rem">
          <span style="font-family:'Barlow Condensed',sans-serif;font-size:0.7rem;font-weight:800;letter-spacing:0.12em;text-transform:uppercase;color:#00d4aa;padding:0.2rem 0.6rem;background:rgba(0,212,170,0.15);border:1px solid rgba(0,212,170,0.35);border-radius:2px">● LIVE NOW</span>
          <button class="vv-bar-cta" onclick="location.href='preorder.html'">Get VIP Pass →</button>
          <button class="vv-bar-close" onclick="VV.closeBar()" aria-label="Close">✕</button>
        </div>
      `;
    } else {
      bar.innerHTML = `
        <div class="vv-bar-left">
          <span class="vv-bar-pulse"></span>
          <span class="vv-bar-label">
            <span class="vv-bl-accent">Vice Vault</span>
            <span class="vv-bar-long"> — sourced GTA 6 guides &amp; cheats</span>
          </span>
        </div>
        <div class="vv-bar-right" style="display:flex;align-items:center;gap:1.2rem">
          <div class="vv-countdown">
            <div class="vv-cd-unit"><div class="vv-cd-num" id="vvb-d">00</div><div class="vv-cd-label">Days</div></div>
            <span class="vv-cd-sep">:</span>
            <div class="vv-cd-unit"><div class="vv-cd-num" id="vvb-h">00</div><div class="vv-cd-label">Hrs</div></div>
            <span class="vv-cd-sep">:</span>
            <div class="vv-cd-unit"><div class="vv-cd-num" id="vvb-m">00</div><div class="vv-cd-label">Min</div></div>
            <span class="vv-cd-sep">:</span>
            <div class="vv-cd-unit"><div class="vv-cd-num" id="vvb-s">00</div><div class="vv-cd-label">Sec</div></div>
          </div>
          <button class="vv-bar-cta" onclick="VV.openPreorder()">See plans</button>
          <button class="vv-bar-close" onclick="VV.closeBar()" aria-label="Close">✕</button>
        </div>
      `;
    }
    document.body.insertBefore(bar, document.body.firstChild);
    document.body.classList.add('vv-bar-active');

    // Attach custom cursor listeners to dynamically added buttons
    const ctaBtn = bar.querySelector('.vv-bar-cta');
    const closeBtn = bar.querySelector('.vv-bar-close');
    if (ctaBtn) setupCustomCursorHover(ctaBtn);
    if (closeBtn) setupCustomCursorHover(closeBtn);
  }

  // ─── BUILD MODAL ─────────────────────────────────────────
  function buildModal() {
    if (document.getElementById('vv-modal-overlay')) return;

    const dealsHTML = PREORDER_DEALS.map((d, i) => `
      <div class="vvm-deal ${i === 0 ? 'selected border-beam-container' : ''}" data-id="${d.id}"
           style="--deal-color:${d.color}" onclick="VV.selectDeal('${d.id}')">
        ${i === 0 ? '<div class="border-beam-line"></div>' : ''}
        <div class="vvm-select-check">✓</div>
        <div class="vvm-deal-badge">${d.badge || '&nbsp;'}</div>
        <div class="vvm-deal-name">${d.name}</div>
        <div class="vvm-deal-price-row">
          <span class="vvm-deal-cur">₹</span>
          <span class="vvm-deal-price">${d.price}</span>
          ${d.originalPrice ? `<span class="vvm-deal-orig">₹${d.originalPrice}</span>` : ''}
        </div>
        <div class="vvm-deal-per">per ${d.period} · cancel anytime</div>
        ${d.note ? `<div class="vvm-deal-note">${d.note}</div>` : ''}
        <ul class="vvm-feats">
          ${d.features.map(f => `<li>${f}</li>`).join('')}
          ${d.locked.map(f => `<li class="vvm-locked">${f}</li>`).join('')}
        </ul>
      </div>
    `).join('');

    const overlay = document.createElement('div');
    overlay.id = 'vv-modal-overlay';
    overlay.innerHTML = `
      <div id="vv-modal">
        <div class="vvm-header">
          <button class="vvm-close" onclick="VV.closePreorder()" aria-label="Close">✕</button>
          <div class="vvm-eye"><span class="vvm-eye-dot"></span>GTA 6 is out · sourced guides</div>
          <div class="vvm-title">The Vault Pass</div>
          <div class="vvm-sub">Every sourced GTA 6 guide, the full cheat vault and the Discord crew. ₹699 a month, one plan, everything included.</div>
        </div>
        <div class="vvm-deals">${dealsHTML}</div>
        <div class="vvm-footer" id="vvm-footer-main">
          <div class="vvm-form">
            <input type="email" class="vvm-email" id="vvm-email" placeholder="your@email.com" aria-label="Email address">
            <button class="vvm-submit" id="vvm-submit" onclick="VV.submitPreorder()">
              Continue — Vault Pass ₹699/month →
            </button>
          </div>
          <div class="vvm-terms">
            Access starts as soon as you pay. Cards renew monthly until you cancel; UPI is paid month by month. <a href="terms.html">Terms</a> · <a href="privacy.html">Privacy</a>
          </div>
        </div>
        <div class="vvm-success" id="vvm-success">
          <div class="vvm-success-icon">💳</div>
          <div class="vvm-success-title">Almost there!</div>
          <div class="vvm-success-sub">Complete checkout to unlock your membership straight away.</div>
          <a id="vvm-checkout-link" href="signup.html" class="vvm-submit" style="display:inline-block;text-align:center;text-decoration:none;margin-top:1.2rem;width:100%">Complete Checkout Now →</a>
        </div>
      </div>
    `;
    overlay.addEventListener('click', e => { if (e.target === overlay) VV.closePreorder(); });
    document.body.appendChild(overlay);
  }

  // ─── COUNTDOWN LOGIC ─────────────────────────────────────
  function tick() {
    const now = new Date();
    const diff = LAUNCH_DATE - now;
    if (diff <= 0) {
      ['vvb-d','vvb-h','vvb-m','vvb-s','vvm-d','vvm-h','vvm-m','vvm-s'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '00';
      });
      return;
    }
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);
    const pad = n => String(n).padStart(2, '0');
    const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = pad(val); };
    set('vvb-d', d); set('vvb-h', h); set('vvb-m', m); set('vvb-s', s);
    set('vvm-d', d); set('vvm-h', h); set('vvm-m', m); set('vvm-s', s);
  }

  // ─── PUBLIC API ──────────────────────────────────────────
  let selectedDealId = 'pro';

  window.VV = {
    openPreorder() {
      const overlay = document.getElementById('vv-modal-overlay');
      if (overlay) overlay.classList.add('vv-open');
      document.body.style.overflow = 'hidden';
    },
    closePreorder() {
      const overlay = document.getElementById('vv-modal-overlay');
      if (overlay) overlay.classList.remove('vv-open');
      document.body.style.overflow = '';
    },
    closeBar() {
      const bar = document.getElementById('vv-bar');
      if (bar) bar.classList.add('vv-bar-hidden');
      document.body.classList.remove('vv-bar-active');
    },
    selectDeal(id) {
      selectedDealId = id;
      document.querySelectorAll('.vvm-deal').forEach(el => {
        el.classList.toggle('selected', el.dataset.id === id);
      });
      const deal = PREORDER_DEALS.find(d => d.id === id);
      const btn = document.getElementById('vvm-submit');
      if (btn && deal) {
        btn.textContent = `Continue — ${deal.name} ₹${deal.price} →`;
      }
    },
    async submitPreorder() {
      const emailEl = document.getElementById('vvm-email');
      const btn = document.getElementById('vvm-submit');
      const email = emailEl ? emailEl.value.trim() : '';

      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        if (emailEl) { emailEl.style.borderColor = '#0070f3'; setTimeout(() => emailEl.style.borderColor = '', 2000); }
        return;
      }

      if (btn) { btn.disabled = true; btn.textContent = 'Locking in...'; }

      try {
        const res = await fetch('/api/waitlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, source: 'preorder', tier: selectedDealId }),
        });
        const data = await res.json();
        document.getElementById('vvm-footer-main').style.display = 'none';
        const success = document.getElementById('vvm-success');
        if (success) {
          success.classList.add('vvm-shown');

          const checkoutLink = document.getElementById('vvm-checkout-link');
          if (checkoutLink) {
            const tierPrice = selectedDealId === 'soldier' ? '299' : (selectedDealId === 'elite' ? '999' : '699');
            checkoutLink.href = `signup.html?email=${encodeURIComponent(email)}&tier=${tierPrice}`;
          }
        }
      } catch {
        // Fallback — show success anyway (email stored client-side)
        document.getElementById('vvm-footer-main').style.display = 'none';
        const success = document.getElementById('vvm-success');
        if (success) {
          success.classList.add('vvm-shown');
          const checkoutLink = document.getElementById('vvm-checkout-link');
          if (checkoutLink) {
            const tierPrice = selectedDealId === 'soldier' ? '299' : (selectedDealId === 'elite' ? '999' : '699');
            checkoutLink.href = `signup.html?email=${encodeURIComponent(email)}&tier=${tierPrice}`;
          }
        }
      }
    },
    logout() { logout(); },
    cancelSubscription() { cancelSubscription(); }
  };

  // ─── AUTHENTICATION SYSTEM ──────────────────────────────────
  const USER_KEY = 'vv_user';
  // Signed session token issued by the Worker. Kept in its own key so pages that
  // rewrite the cached vv_user object can never drop it. The server derives the
  // account from this token only — never from an email the browser sends.
  const SESSION_KEY = 'vv_session';

  function getSessionToken() {
    try { return localStorage.getItem(SESSION_KEY) || ''; } catch (e) { return ''; }
  }

  function storeSession(data) {
    if (data && data.sessionToken) {
      try { localStorage.setItem(SESSION_KEY, data.sessionToken); } catch (e) {}
    }
  }

  function clearSession() {
    try {
      localStorage.removeItem(SESSION_KEY);
      localStorage.removeItem(USER_KEY);
    } catch (e) {}
  }

  function authHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const token = getSessionToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    return headers;
  }

  const TIER_LEVELS = {
    'none': 0,
    'free': 0,
    'soldier': 1,
    'pro': 2,
    'vaultpro': 2,
    'elite': 3,
    'elitecrew': 3
  };

  function getCurrentUser() {
    try {
      const u = localStorage.getItem(USER_KEY);
      return u ? JSON.parse(u) : null;
    } catch (e) {
      return null;
    }
  }

  async function login(email, password) {
    if (!email || !password) return { success: false, error: 'Email and password are required' };
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (data.success && data.user) {
        storeSession(data);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        return { success: true, user: data.user };
      }
      return { success: false, error: data.error || 'Login failed' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  async function register(email, password, firstName, lastName, tier) {
    try {
      const res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, firstName, lastName, tier })
      });
      const data = await res.json();
      if (data.success && data.user) {
        storeSession(data);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
        return { success: true, user: data.user };
      }
      return { success: false, error: data.error || 'Registration failed' };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }

  function signup(email, firstName, lastName, tierId) {
    if (!email) return false;
    let tier = 'pro';
    if (tierId === '199' || tierId === '299' || tierId === 'soldier') tier = 'soldier';
    if (tierId === '1199' || tierId === '999' || tierId === 'elite') tier = 'elite';

    const user = {
      email,
      firstName: firstName || email.split('@')[0],
      lastName: lastName || '',
      tier,
      subscribed: false,
      joinedAt: new Date().toISOString()
    };
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    return true;
  }

  function logout() {
    clearSession();
    window.location.href = 'index.html';
  }

  async function cancelSubscription() {
    if (!confirm("Are you sure you want to cancel your Vice Vault subscription? This will revoke your private Discord access immediately.")) {
      return;
    }
    const user = getCurrentUser();
    if (!user) return;

    const btn = document.getElementById('cancelSubBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Cancelling...";
    }

    try {
      const res = await fetch(`${API_BASE}/api/auth/cancel-subscription`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({})
      });
      if (res.status === 401) {
        alert("Your session has expired. Please sign in again to manage your subscription.");
        clearSession();
        window.location.href = 'signup.html?mode=login';
        return;
      }
      const data = await res.json();
      if (data.success) {
        alert("Subscription cancelled successfully! Discord roles have been revoked.");
        user.subscribed = false;
        user.tier = 'none';
        localStorage.setItem(USER_KEY, JSON.stringify(user));
        window.location.reload();
      } else {
        alert("Failed to cancel: " + (data.error || "Unknown error"));
        if (btn) {
          btn.disabled = false;
          btn.textContent = "Cancel Subscription";
        }
      }
    } catch (e) {
      alert("Error cancelling subscription: " + e.message);
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Cancel Subscription";
      }
    }
  }

  function checkAccess(requiredTier) {
    const user = getCurrentUser();
    if (!user) return false;
    
    // Same rule as the Worker: access lasts until the paid-until date + 7-day grace
    const expiresAt = user.subscriptionExpiresAt ? new Date(user.subscriptionExpiresAt) : null;
    if (!user.subscribed) return false;
    if (expiresAt && Date.now() > expiresAt.getTime() + 7 * 86400 * 1000) return false;
    
    const userTier = user.tier.toLowerCase().replace(/[^a-z]/g, '');
    const reqTier = requiredTier.toLowerCase().replace(/[^a-z]/g, '');
    
    const userLevel = TIER_LEVELS[userTier] || 0;
    const reqLevel = TIER_LEVELS[reqTier] || 0;
    
    return userLevel >= reqLevel;
  }

  function updateNavigationUI() {
    const user = getCurrentUser();
    if (!user) return;

    const navLinks = document.querySelector('.nav-links');
    if (navLinks) {
      const loginCTA = navLinks.querySelector('.nav-cta');
      if (loginCTA && loginCTA.textContent.toLowerCase().includes('login')) {
        loginCTA.textContent = 'Dashboard';
        loginCTA.href = 'dashboard.html';

        const logoutLi = document.createElement('li');
        const logoutA = document.createElement('a');
        logoutA.href = '#';
        logoutA.textContent = 'Logout';
        logoutA.style.marginLeft = "1rem";
        logoutA.style.cursor = "pointer";
        logoutA.onclick = (e) => {
          e.preventDefault();
          logout();
        };
        setupCustomCursorHover(logoutA);
        logoutLi.appendChild(logoutA);
        navLinks.appendChild(logoutLi);
      }
    }
  }

  function processContentGating() {
    const paywalls = document.querySelectorAll('.paywall');
    if (paywalls.length === 0) return;

    paywalls.forEach(pw => {
      const reqTier = pw.getAttribute('data-required-tier') || 'pro';
      if (checkAccess(reqTier)) {
        pw.classList.add('unlocked');
      }
    });
  }

  function injectPaywallCSS() {
    const style = document.createElement('style');
    style.textContent = `
      .paywall {
        position: relative;
        overflow: hidden;
      }
      .paywall:not(.unlocked) .pw-blur {
        filter: blur(6px) grayscale(40%);
        opacity: 0.3;
        user-select: none !important;
        pointer-events: none !important;
        max-height: 320px;
        overflow: hidden;
      }
      .paywall:not(.unlocked) .pw-gate {
        position: absolute;
        inset: 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        background: linear-gradient(180deg, rgba(3,3,8,0.15) 0%, rgba(3,3,8,0.9) 35%, #030308 95%);
        z-index: 20;
        padding: 2.5rem 1.5rem;
        text-align: center;
      }
      .paywall.unlocked .pw-blur {
        filter: none !important;
        opacity: 1 !important;
        user-select: auto !important;
        pointer-events: auto !important;
        max-height: none !important;
      }
      .paywall.unlocked .pw-gate {
        display: none !important;
      }
      .pw-gate-box {
        background: rgba(13,13,24,0.92);
        border: 1px solid rgba(0,240,255,0.3);
        border-radius: 6px;
        padding: 2rem 2.2rem;
        max-width: 520px;
        box-shadow: 0 16px 40px rgba(0,0,0,0.8), 0 0 30px rgba(0,240,255,0.1);
        text-align: center;
      }
      .pw-badge {
        display: inline-flex;
        align-items: center;
        gap: .4rem;
        background: rgba(0,240,255,0.1);
        border: 1px solid rgba(0,240,255,0.3);
        color: #00f0ff;
        font-family: 'Barlow Condensed', sans-serif;
        font-size: .65rem;
        font-weight: 800;
        letter-spacing: .16em;
        text-transform: uppercase;
        padding: .25rem .75rem;
        border-radius: 2px;
        margin-bottom: .8rem;
      }
      .pw-title {
        font-family: 'Bebas Neue', sans-serif;
        font-size: 1.8rem;
        letter-spacing: .04em;
        color: #fff;
        margin-bottom: .4rem;
        line-height: 1.1;
      }
      .pw-desc {
        font-size: .84rem;
        color: #7a788a;
        line-height: 1.6;
        margin-bottom: 1.4rem;
      }
      .pw-btns {
        display: flex;
        gap: .8rem;
        justify-content: center;
        flex-wrap: wrap;
      }
      .pw-btn-primary {
        background: linear-gradient(90deg, #00f0ff, #0070f3);
        color: #000;
        font-family: 'Barlow Condensed', sans-serif;
        font-size: .8rem;
        font-weight: 800;
        letter-spacing: .12em;
        text-transform: uppercase;
        padding: .65rem 1.4rem;
        border-radius: 2px;
        text-decoration: none;
        transition: transform .15s, opacity .2s;
        display: inline-flex;
        align-items: center;
        gap: .4rem;
      }
      .pw-btn-primary:hover {
        transform: translateY(-1px);
        opacity: .9;
      }
      .pw-btn-secondary {
        background: transparent;
        border: 1px solid rgba(255,255,255,0.15);
        color: #fff;
        font-family: 'Barlow Condensed', sans-serif;
        font-size: .8rem;
        font-weight: 800;
        letter-spacing: .12em;
        text-transform: uppercase;
        padding: .65rem 1.2rem;
        border-radius: 2px;
        text-decoration: none;
        transition: background .2s;
      }
      .pw-btn-secondary:hover {
        background: rgba(255,255,255,0.06);
      }
    `;
    document.head.appendChild(style);
  }

  async function sendOTP(email) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/send-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email })
      });
      const data = await res.json();
      return data;
    } catch (e) {
      return { error: e.message };
    }
  }

  async function verifyOTP(email, code, tierId) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code, tierId })
      });
      const data = await res.json();
      if (data.success && data.user) {
        storeSession(data);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
      }
      return data;
    } catch (e) {
      return { error: e.message };
    }
  }

  async function loginWithGoogle(token, tierId) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/google`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, tierId })
      });
      const data = await res.json();
      if (data.success && data.user) {
        storeSession(data);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
      }
      return data;
    } catch (e) {
      return { error: e.message };
    }
  }

  // If a session exists, the Worker links Discord to that signed-in account;
  // otherwise it signs in with the Discord account's verified email.
  async function loginWithDiscord(code, redirectUri, tierId) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/discord`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ code, redirectUri, tierId })
      });
      const data = await res.json();
      if (data.success && data.user) {
        storeSession(data);
        localStorage.setItem(USER_KEY, JSON.stringify(data.user));
      }
      return data;
    } catch (e) {
      return { error: e.message };
    }
  }

  // Export to window.VV
  window.VV = {
    ...window.VV,
    getCurrentUser,
    getSessionToken,
    authHeaders,
    clearSession,
    login,
    register,
    signup,
    logout,
    checkAccess,
    sendOTP,
    verifyOTP,
    loginWithGoogle,
    loginWithDiscord,
    pay: initCheckout,
    subscribeLead
  };

  // ─── KEYBOARD CLOSE ──────────────────────────────────────
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') VV.closePreorder();
  });

  // ─── GOOGLE ANALYTICS ────────────────────────────────────
  function initGA() {
    if (!GA_TRACKING_ID) return;

    // Inject Google Analytics script tag
    const script = document.createElement('script');
    script.async = true;
    script.src = `https://www.googletagmanager.com/gtag/js?id=${GA_TRACKING_ID}`;
    document.head.appendChild(script);

    // Initialize tracking
    window.dataLayer = window.dataLayer || [];
    function gtag() { window.dataLayer.push(arguments); }
    window.gtag = gtag;
    gtag('js', new Date());
    gtag('config', GA_TRACKING_ID);
  }

  // ─── META PIXEL ──────────────────────────────────────────
  function initMetaPixel() {
    if (!META_PIXEL_ID || window.fbq) return;
    if (/localhost|127\.0\.0\.1/.test(window.location.hostname)) return; // keep test traffic out of ad data
    /* Meta's standard base code */
    !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
    n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
    n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
    t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
    document,'script','https://connect.facebook.net/en_US/fbevents.js');
    window.fbq('init', META_PIXEL_ID);
    window.fbq('track', 'PageView');
    if (/\/preorder(\.html)?$/.test(window.location.pathname)) {
      window.fbq('track', 'ViewContent', { content_name: 'pricing', content_type: 'product', currency: 'INR', value: TIER_VALUE_INR.pro });
    }
  }

  // Safe wrapper: no-op when the Pixel is off or blocked
  function track(eventName, params, eventId) {
    try {
      if (!window.fbq) return;
      if (eventId) window.fbq('track', eventName, params || {}, { eventID: eventId });
      else window.fbq('track', eventName, params || {});
    } catch (e) {}
  }

  function readCookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // _fbc is normally set by the Pixel; build it from ?fbclid= if the Pixel hasn't yet
  function getFbc() {
    const c = readCookie('_fbc');
    if (c) return c;
    const id = new URLSearchParams(window.location.search).get('fbclid');
    return id ? `fb.1.${Date.now()}.${id}` : '';
  }

  // ─── LEAD CAPTURE (free cheat sheet by email) ─────────────
  // Signup → /api/newsletter (welcome email + follow-up sequence) and a Meta "Lead" event,
  // sent from the browser and the Worker with the same event ID so Meta counts it once.
  async function subscribeLead(email, source) {
    email = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { success: false, error: 'Please enter a valid email address.' };
    const eventId = 'lead_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
      const res = await fetch(`${API_BASE}/api/newsletter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, source: source || 'lead-box', eventId, fbp: readCookie('_fbp'), fbc: getFbc(), sourceUrl: window.location.href.split('#')[0] })
      });
      const data = await res.json();
      if (data.success && !data.duplicate) track('Lead', { content_name: source || 'lead-box' }, eventId);
      return data;
    } catch (e) {
      return { success: false, error: 'Could not reach the server. Please try again.' };
    }
  }

  // ─── FRESHNESS LABELS ─────────────────────────────────────
  // <span data-vv-updated="2026-11-20">checked 20 Nov 2026</span> → "checked 1 day ago".
  // The date is the real last-checked date; update it whenever the content is re-verified.
  function initFreshness() {
    document.querySelectorAll('[data-vv-updated]').forEach(el => {
      const d = new Date(el.getAttribute('data-vv-updated') + 'T12:00:00+05:30');
      if (isNaN(d)) return;
      const days = Math.floor((Date.now() - d.getTime()) / 86400000);
      if (days < 0 || days > 60) return; // keep the absolute date when it's old
      const verb = el.getAttribute('data-vv-verb') || 'checked';
      el.title = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
      el.textContent = days === 0 ? `${verb} today` : days === 1 ? `${verb} yesterday` : `${verb} ${days} days ago`;
    });
  }

  // ─── FOUNDING MEMBER SPOTS (real count from /api/founders) ─
  // Renders into any <div data-vv-founders></div>. Shows nothing if the API fails or spots run out,
  // so the page never displays a number that isn't real.
  async function initFounderCounters() {
    const slots = document.querySelectorAll('[data-vv-founders]');
    if (!slots.length) return;
    let data;
    try {
      const res = await fetch(`${API_BASE}/api/founders`);
      data = await res.json();
    } catch (e) { return; }
    if (!data || typeof data.left !== 'number' || data.left <= 0) return;
    // "99 of 100 left" tells visitors nobody has bought yet; only show the counter once it builds trust
    if (typeof data.taken !== 'number' || data.taken < 10) return;
    const pct = Math.round((data.taken / data.limit) * 100);
    slots.forEach(slot => {
      slot.innerHTML = `
        <div style="max-width:480px;margin:1.2rem auto;padding:1rem 1.2rem;border-radius:12px;border:1px solid rgba(255,61,154,.4);background:rgba(255,61,154,.08);text-align:left;font-family:'Barlow',sans-serif">
          <div style="display:flex;justify-content:space-between;align-items:baseline;gap:1rem;margin-bottom:.55rem">
            <strong style="color:#fff;font-size:.95rem">🔑 Founding Member spots</strong>
            <span style="color:#ff3d9a;font-weight:800;font-size:.95rem;white-space:nowrap">${data.left} of ${data.limit} left</span>
          </div>
          <div style="height:6px;border-radius:999px;background:rgba(255,255,255,.1);overflow:hidden">
            <div style="height:100%;width:${Math.max(pct, 2)}%;background:linear-gradient(90deg,#ff3d9a,#c830ff)"></div>
          </div>
          <div style="font-size:.8rem;color:#c9c6d6;margin-top:.55rem;line-height:1.5">The first ${data.limit} Vault Pass members keep a <strong style="color:#fff">lifetime Founding Member role</strong> on our Discord, even if they renew later.</div>
        </div>`;
    });
  }

  // Visitors who clicked one of our Meta ads (the ad links carry utm_medium=paid; Meta adds fbclid)
  function isAdVisitor() {
    const p = new URLSearchParams(window.location.search);
    return p.get('utm_medium') === 'paid' || p.has('fbclid');
  }

  // Renders into any <div data-vv-lead="source-name"></div>.
  // The ads promise the cheat sheet by email, so ad visitors get the box right under the headline;
  // everyone else keeps it where the page puts it.
  function initLeadBoxes() {
    const slots = document.querySelectorAll('[data-vv-lead]');
    if (!slots.length) return;
    if (!document.getElementById('vv-lead-style')) {
      const st = document.createElement('style');
      st.id = 'vv-lead-style';
      st.textContent = `
        .vv-lead{max-width:760px;margin:2.5rem auto;padding:1.6rem 1.5rem;border-radius:14px;background:linear-gradient(135deg,rgba(255,61,154,.12),rgba(0,112,243,.10));border:1px solid rgba(255,61,154,.35);text-align:center}
        .vv-lead h3{font-family:'Bebas Neue',sans-serif;font-size:1.9rem;letter-spacing:.04em;margin:0 0 .35rem;color:#fff;line-height:1.05}
        .vv-lead p{font-size:.92rem;color:#c9c6d6;margin:0 0 1.1rem;line-height:1.55}
        .vv-lead form{display:flex;gap:.6rem;flex-wrap:wrap;justify-content:center}
        .vv-lead input{flex:1 1 220px;max-width:340px;padding:.85rem 1rem;border-radius:999px;border:1px solid rgba(255,255,255,.18);background:rgba(7,6,13,.75);color:#fff;font-size:16px}
        .vv-lead button{padding:.85rem 1.4rem;border-radius:999px;border:0;background:linear-gradient(90deg,#ff3d9a,#c830ff);color:#fff;font-weight:800;letter-spacing:.06em;text-transform:uppercase;font-size:.82rem;cursor:pointer}
        .vv-lead button:disabled{opacity:.6;cursor:default}
        .vv-lead small{display:block;margin-top:.8rem;font-size:.72rem;color:#8d8a9e}
        .vv-lead .vv-lead-msg{margin-top:.8rem;font-size:.9rem;color:#00d4aa;font-weight:700}
        .vv-lead .vv-lead-msg.err{color:#ff6b8b}
        .vv-lead-top{margin:1rem auto 1.6rem;padding:1.3rem 1.1rem}
        @media(max-width:600px){.vv-lead-top input,.vv-lead-top button{flex:1 1 100%;max-width:none;width:100%}}`;
      document.head.appendChild(st);
    }
    const fromAd = isAdVisitor();
    const headline = fromAd ? document.querySelector('h1') : null;
    slots.forEach((slot, i) => {
      let source = slot.getAttribute('data-vv-lead') || 'lead-box';
      const onTop = !!headline && i === 0;
      if (onTop) {
        source += '-ad'; // lets us count ad signups separately
        slot.style.cssText = 'position:relative;z-index:2;width:100%;padding:0';
        headline.insertAdjacentElement('afterend', slot);
      }
      slot.innerHTML = `<div class="vv-lead${onTop ? ' vv-lead-top' : ''}">
        <h3>${onTop ? 'Get your free cheat sheet' : 'Get the cheat sheet by email'}</h3>
        <p>${onTop
          ? 'All 18 known GTA 6 codes on one page, plus how to enter them on PS5 and Xbox. We email it to you, then send two short emails with tips and our Vault Pass offer.'
          : 'All 18 known GTA 6 cheat codes on one page, plus how to enter them, free. Then two short emails with the beginner tips that save your cash.'}</p>
        <form novalidate><input type="email" inputmode="email" autocomplete="email" placeholder="Your email" aria-label="Your email" required><button type="submit">${onTop ? 'Send my cheat sheet' : 'Send it'}</button></form>
        <div class="vv-lead-msg" hidden></div>
        <small>No spam. One click to unsubscribe. <a href="privacy.html" style="color:#8d8a9e">Privacy</a></small>
      </div>`;
      const form = slot.querySelector('form'), input = slot.querySelector('input'), btn = slot.querySelector('button'), msg = slot.querySelector('.vv-lead-msg');
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        btn.disabled = true; btn.textContent = 'Sending…';
        const r = await subscribeLead(input.value, source);
        msg.hidden = false;
        msg.classList.toggle('err', !r.success);
        msg.textContent = r.success ? (r.message || 'Done! Check your inbox.') : (r.error || 'Something went wrong. Please try again.');
        if (r.success) { form.style.display = 'none'; } else { btn.disabled = false; btn.textContent = onTop ? 'Send my cheat sheet' : 'Send it'; }
      });
    });
  }

  function setupDashboardUI() {
    const user = getCurrentUser();
    if (!user) {
      if (window.location.pathname.includes('dashboard.html')) {
        window.location.href = 'signup.html?mode=login';
      }
      return;
    }

    if (!window.location.pathname.includes('dashboard.html')) return;

    // Update avatar and name
    const avatar = document.querySelector('.sb-avatar');
    if (avatar && user.firstName) {
      avatar.textContent = user.firstName[0].toUpperCase();
    }
    const nameEl = document.querySelector('.sb-name');
    if (nameEl) {
      nameEl.textContent = user.firstName + (user.lastName ? ' ' + user.lastName : '');
    }
    const tierEl = document.querySelector('.sb-tier');
    if (tierEl) {
      // One product now; older soldier/elite members are shown as Vault Pass holders too
      tierEl.textContent = user.founder
        ? '🔑 Founding Member' + (user.founderNumber ? ' #' + user.founderNumber : '')
        : '⭐ ' + (user.subscribed ? 'Vault Pass' : 'Vault Member');
    }

    // Update sub title on dashboard: "Welcome back, Nazim"
    const subEl = document.getElementById('pageSub');
    if (subEl && subEl.textContent.startsWith('Welcome back')) {
      subEl.textContent = 'Welcome back, ' + user.firstName;
    }
    if (window.subs) {
      window.subs.dashboard = 'Welcome back, ' + user.firstName;
    }

    // Settings view navigation is handled by onclick="showView('settings')" in HTML
    
    // Admin Link
    if (user.isAdmin) {
      const nav = document.querySelector('.sb-nav');
      if (nav && !document.getElementById('sb-admin-link')) {
        const adminLink = document.createElement('div');
        adminLink.id = 'sb-admin-link';
        adminLink.className = 'sb-item';
        adminLink.style.color = 'var(--pink)';
        adminLink.innerHTML = `<span class="ico">🛡️</span><a href="admin.html" style="color:inherit">Admin Center</a>`;
        nav.appendChild(adminLink);
      }
    }
  }

  // ─── INIT ────────────────────────────────────────────────
  // ─── CANVAS PARTICLES GENERATOR CLASS ────────────────────
  class ParticlesBg {
    constructor(canvas) {
      this.canvas = canvas;
      this.container = canvas.parentElement;
      this.ctx = canvas.getContext('2d');
      this.circles = [];
      this.mouse = { x: 0, y: 0 };
      this.canvasSize = { w: 0, h: 0 };
      this.quantity = parseInt(canvas.dataset.quantity) || 80;
      this.staticity = parseInt(canvas.dataset.staticity) || 50;
      this.ease = parseInt(canvas.dataset.ease) || 50;
      this.color = canvas.dataset.color || '255, 255, 255';
      this.pixelRatio = window.devicePixelRatio || 1;
      this.animationId = null;
      this.init();
    }
    init() {
      this.resize();
      this.createParticles();
      this.animate();
      window.addEventListener('resize', () => this.resize());
      this.container.addEventListener('mousemove', (e) => {
        const rect = this.canvas.getBoundingClientRect();
        const x = e.clientX - rect.left - this.canvasSize.w / 2;
        const y = e.clientY - rect.top - this.canvasSize.h / 2;
        const inside = x < this.canvasSize.w / 2 && x > -this.canvasSize.w / 2 && y < this.canvasSize.h / 2 && y > -this.canvasSize.h / 2;
        if (inside) { this.mouse.x = x; this.mouse.y = y; }
      });
      this.container.addEventListener('mouseleave', () => { this.mouse.x = 0; this.mouse.y = 0; });
    }
    resize() {
      this.circles = [];
      this.canvasSize.w = this.container.offsetWidth;
      this.canvasSize.h = this.container.offsetHeight;
      this.canvas.width = this.canvasSize.w * this.pixelRatio;
      this.canvas.height = this.canvasSize.h * this.pixelRatio;
      this.canvas.style.width = `${this.canvasSize.w}px`;
      this.canvas.style.height = `${this.canvasSize.h}px`;
      this.ctx.scale(this.pixelRatio, this.pixelRatio);
    }
    createParticles() {
      this.ctx.clearRect(0, 0, this.canvasSize.w, this.canvasSize.h);
      for (let i = 0; i < this.quantity; i++) {
        const circle = this.circleParams();
        this.drawCircle(circle);
      }
    }
    circleParams() {
      const x = Math.floor(Math.random() * this.canvasSize.w);
      const y = Math.floor(Math.random() * this.canvasSize.h);
      const size = Math.floor(Math.random() * 2) + 0.6;
      const targetAlpha = parseFloat((Math.random() * 0.4 + 0.08).toFixed(2));
      return {
        x, y, translateX: 0, translateY: 0, size, alpha: 0, targetAlpha,
        dx: (Math.random() - 0.5) * 0.15,
        dy: (Math.random() - 0.5) * 0.15,
        magnetism: 0.1 + Math.random() * 3
      };
    }
    drawCircle(circle, update = false) {
      const { x, y, translateX, translateY, size, alpha } = circle;
      this.ctx.translate(translateX, translateY);
      this.ctx.beginPath();
      this.ctx.arc(x, y, size, 0, 2 * Math.PI);
      this.ctx.fillStyle = `rgba(${this.color}, ${alpha})`;
      this.ctx.fill();
      this.ctx.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
      if (!update) { this.circles.push(circle); }
    }
    remapValue(value, start1, end1, start2, end2) {
      const remapped = ((value - start1) * (end2 - start2)) / (end1 - start1) + start2;
      return remapped > 0 ? remapped : 0;
    }
    animate() {
      this.ctx.clearRect(0, 0, this.canvasSize.w, this.canvasSize.h);
      this.circles.forEach((circle, i) => {
        const edge = [
          circle.x + circle.translateX - circle.size,
          this.canvasSize.w - circle.x - circle.translateX - circle.size,
          circle.y + circle.translateY - circle.size,
          this.canvasSize.h - circle.y - circle.translateY - circle.size,
        ];
        const closestEdge = edge.reduce((a, b) => Math.min(a, b));
        const remapClosestEdge = parseFloat(this.remapValue(closestEdge, 0, 20, 0, 1).toFixed(2));
        if (remapClosestEdge > 1) {
          circle.alpha += 0.02;
          if (circle.alpha > circle.targetAlpha) circle.alpha = circle.targetAlpha;
        } else {
          circle.alpha = circle.targetAlpha * remapClosestEdge;
        }
        circle.x += circle.dx;
        circle.y += circle.dy;
        circle.translateX += (this.mouse.x / (this.staticity / circle.magnetism) - circle.translateX) / this.ease;
        circle.translateY += (this.mouse.y / (this.staticity / circle.magnetism) - circle.translateY) / this.ease;
        if (circle.x < -circle.size || circle.x > this.canvasSize.w + circle.size || circle.y < -circle.size || circle.y > this.canvasSize.h + circle.size) {
          this.circles.splice(i, 1);
          const newCircle = this.circleParams();
          this.drawCircle(newCircle);
        } else {
          this.drawCircle({ ...circle, x: circle.x, y: circle.y, translateX: circle.translateX, translateY: circle.translateY, alpha: circle.alpha }, true);
        }
      });
      this.animationId = requestAnimationFrame(() => this.animate());
    }
  }

  function init() {
    // buildBar(); // Top countdown banner removed as requested
    buildModal();
    tick();
    setInterval(tick, 1000);
    initGA();
    initMetaPixel();
    initLeadBoxes();
    initFounderCounters();
    initFreshness();

    // Auth initialization
    injectPaywallCSS();
    updateNavigationUI();
    processContentGating();
    setupDashboardUI();

    // Silent verify subscription status with server
    const currentUser = getCurrentUser();
    if (currentUser && currentUser.email) {
      fetch(`${API_BASE}/api/auth/status`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({})
      })
      .then(res => res.json())
      .then(data => {
        if (data.authRequired) {
          // No valid session (e.g. signed in before session tokens existed): treat as signed out
          currentUser.subscribed = false;
          currentUser.subscriptionExpiresAt = '';
          clearSession();
          processContentGating();
          return;
        }
        if (data.success) {
          currentUser.subscribed = data.subscribed;
          currentUser.tier = data.tier;
          if (data.subscriptionExpiresAt) currentUser.subscriptionExpiresAt = data.subscriptionExpiresAt;
          localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
          
          // Re-trigger content gating checks
          processContentGating();
        }
      })
      .catch(() => {});
    }

    // ─── DYNAMIC SMOOTH SCROLL (LENIS) ──────────────────────
    const isTouchDevice = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
    const isDashboard = window.location.pathname.includes('dashboard');
    if (!window.Lenis && window.innerWidth > 768 && !isTouchDevice && !isDashboard) {
      const s = document.createElement('script');
      s.src = 'https://unpkg.com/lenis@1.1.13/dist/lenis.min.js';
      s.onload = () => {
        const lenis = new Lenis({
          duration: 1.2,
          easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
          smoothWheel: true,
          smoothTouch: false
        });
        function raf(time) {
          lenis.raf(time);
          requestAnimationFrame(raf);
        }
        requestAnimationFrame(raf);
        window.lenisInstance = lenis;
      };
      document.head.appendChild(s);
    }

    // ─── ANCHOR SMOOTH SCROLL ROUTER ────────────────────────
    document.addEventListener('click', e => {
      const link = e.target.closest('a[href*="#"]');
      if (link && window.lenisInstance) {
        const url = new URL(link.href, window.location.href);
        if (url.pathname === window.location.pathname) {
          const targetId = url.hash;
          const targetEl = document.querySelector(targetId);
          if (targetEl) {
            e.preventDefault();
            window.lenisInstance.scrollTo(targetEl, {
              offset: -80,
              duration: 1.5,
              easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t))
            });
          }
        }
      }
    });

    // ─── RADIAL HOVER GLOW VARIABLE TRACKER ────────────────
    document.addEventListener('mousemove', e => {
      const card = e.target.closest('.bc, .cheat-card, .rc, .deal-card, .tag, .mistake, .secret, .day-card, .tier-card');
      if (card) {
        const rect = card.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        card.style.setProperty('--mouse-x', `${x}px`);
        card.style.setProperty('--mouse-y', `${y}px`);
      }
    });

    // ─── AUTO-INIT CANVAS PARTICLES ────────────────────────
    if (window.innerWidth > 768) {
      document.querySelectorAll('.particles-bg').forEach(canvas => {
        new ParticlesBg(canvas);
      });
    } else {
      // Hide particles canvases on mobile to maximize battery life and scroll smoothness
      document.querySelectorAll('.particles-bg').forEach(canvas => {
        canvas.style.display = 'none';
      });
    }

    // ─── AUTO-INIT SHOOTING METEORS ────────────────────────
    if (window.innerWidth > 768) {
      document.querySelectorAll('.vv-meteors').forEach(container => {
        const count = parseInt(container.dataset.count) || 20;
        for (let i = 0; i < count; i++) {
          const span = document.createElement('span');
          span.className = 'vv-meteor';
          span.style.top = `${Math.floor(Math.random() * 80) - 20}%`;
          span.style.left = `${Math.floor(Math.random() * 80) + 10}%`;
          span.style.animationDelay = `${Math.random() * 6 + 0.2}s`;
          span.style.animationDuration = `${Math.floor(Math.random() * 6) + 3}s`;
          container.appendChild(span);
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Define global error logger to make it safe
  window.addEventListener('error', e => {
    console.warn("Global Auth Handled Error:", e.message);
  });

  // ─── CHECKOUT ──────────────────────────────────────────────
  // Two ways to pay for the ₹699/month Vault Pass:
  //  • Card (worldwide): the Worker returns a Gumroad checkout link for this account; Gumroad pings
  //    the Worker after the sale and the pass activates. The buyer comes back to /payment-return.
  //  • UPI (India): the buyer pays our UPI ID and submits the 12-digit UTR; we confirm it by hand.
  function checkoutExtras() {
    const user = getCurrentUser();
    return {
      firstName: user?.firstName || '',
      lastName:  user?.lastName  || '',
      // For the server-side Meta Purchase event (ignored if Meta isn't configured)
      fbp: readCookie('_fbp'),
      fbc: getFbc(),
      sourceUrl: window.location.href.split('#')[0]
    };
  }

  function needSignIn(res) {
    if (res.status !== 401) return false;
    alert('Please sign in (or create your account) before checking out.');
    clearSession();
    window.location.href = 'signup.html?mode=login';
    return true;
  }

  async function initCheckout(tier) {
    tier = 'pro'; // one product: the ₹699/month Vault Pass
    const btn = document.getElementById('payBtn') || document.getElementById(`pay-btn-${tier}`);
    const btnText = btn ? btn.innerHTML : '';
    const reset = () => { if (btn) { btn.disabled = false; btn.innerHTML = btnText; } };
    if (btn) { btn.disabled = true; btn.textContent = 'Opening secure checkout…'; }

    try {
      const res = await fetch(`${API_BASE}/api/pay/gumroad/checkout`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(checkoutExtras())
      });
      if (needSignIn(res)) return;
      const data = await res.json();
      if (!data.success || !data.checkoutUrl) {
        alert('Could not start checkout: ' + (data.error || 'Unknown error'));
        reset();
        return;
      }
      track('InitiateCheckout', { value: TIER_VALUE_INR[tier], currency: 'INR', content_name: tier, content_ids: [tier], content_type: 'product', num_items: 1 });
      // Brief pause so the Pixel request leaves before the page changes
      setTimeout(() => { window.location.href = data.checkoutUrl; }, window.fbq ? 400 : 0);
    } catch(e) {
      alert('Payment error: ' + e.message);
      reset();
    }
  }

  // Returns { vpa, name, amount, note } for the signed-in buyer, or null (after alerting)
  async function upiInfo() {
    const res = await fetch(`${API_BASE}/api/pay/upi/info`, { method: 'POST', headers: authHeaders(), body: '{}' });
    if (needSignIn(res)) return null;
    const data = await res.json();
    if (!data.success) { alert(data.error || 'UPI is not available right now.'); return null; }
    track('InitiateCheckout', { value: TIER_VALUE_INR.pro, currency: 'INR', content_name: 'pro', content_ids: ['pro'], content_type: 'product', num_items: 1 });
    return data;
  }

  // Sends the buyer's UTR for confirmation. Returns { success } or { error }.
  async function upiSubmit(utr) {
    const res = await fetch(`${API_BASE}/api/pay/upi/submit`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ utr, ...checkoutExtras() })
    });
    if (needSignIn(res)) return { error: 'Please sign in again.' };
    return res.json();
  }

  // Latest UPI claim for the signed-in buyer: { status, utr, submittedAt } or null
  async function upiStatus() {
    try {
      const res = await fetch(`${API_BASE}/api/pay/upi/status`, { method: 'POST', headers: authHeaders(), body: '{}' });
      if (!res.ok) return null;
      return (await res.json()).claim || null;
    } catch (e) { return null; }
  }

  // Expose to global scope
  window.VV = window.VV || {};
  window.VV.pay = initCheckout;
  window.VV.upiStatus = upiStatus;
  window.VV.upiInfo = upiInfo;
  window.VV.upiSubmit = upiSubmit;
  window.VV.track = track;

})();
