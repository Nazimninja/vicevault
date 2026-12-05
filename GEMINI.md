# Vice Vault - Master Project Memory & Guidelines

> **Permanent Project Memory & Guidelines**  
> Consolidated from all previous engineering, architectural, SEO, UI/UX, Cloudflare Worker backend, pricing, and optimization chat sessions for Vice Vault.  
> Loaded automatically by Antigravity / Gemini for all future tasks in this workspace.

---

## 1. Project Overview & Architecture

- **Primary Product**: **Vice Vault** (`https://vicevault.live`) — The premier underground intelligence hub, interactive guides portal, heist blueprint archive, cheat codes database, and community platform for **Grand Theft Auto VI (GTA 6)**.
- **Parent Brand / Agency**: **Social Ninja's** (`https://socialninjas.in`) — Growth Systems, Automation, Content Studio.
- **Owner / Founder**: Nazim (`nazim.socialninja@gmail.com`).
- **Authoritative Domain**: `https://vicevault.live` (hosted via Cloudflare Pages and Cloudflare Workers).
  - *Note*: `vicevault.gg` was the historical planning domain; production is live on `vicevault.live`.
- **Repository**: `https://github.com/Nazimninja/vicevault` (tracked on `main` branch).
- **Target Launch Window**: Expected Grand Theft Auto VI release date (configured as `2026-11-19T06:00:00+05:30` / Fall 2026).
- **Core Technology Stack**:
  - **Frontend**: Clean semantic HTML5, modern vanilla CSS design system (obsidian/carbon theme with Vice City neon cyan `#00f0ff`, magenta/pink `#ff007f`, and gold `#ffd700` HUD accents).
  - **Motion & Interactions**: Lenis smooth scroll engine, custom GPU-accelerated cursor, particle canvas background (`ParticlesBg`), dynamic shooting meteors, HUD vector cards.
  - **Serverless Backend**: Cloudflare Worker (`worker.js` / `wrangler.toml` named `vice-vault-api`) running with `nodejs_compat`.
  - **Storage**: Cloudflare Workers KV (`VICE_VAULT_KV`, ID: `31d5ed49d5ee4891a890ad47f4aad99a`, Preview ID: `f2c6cbddba344806aed74123479fa214`).
  - **Automated Cron Jobs**: Hourly cron (`0 * * * *`) to synchronize subscription states and Discord roles.
  - **Email Service**: Resend API (`RESEND_API_KEY`) via `noreply@vicevault.live` (domain verified in Resend); replies go to `support@vicevault.live`, forwarded by Cloudflare Email Routing, with admin notifications to `ADMIN_EMAIL`.

---

## 2. Core Features & Key Modules

### A. Pre-Order & Waitlist Subscription System
- **Billing Strategy**:
  - **One product: the Vault Pass, ₹699 a month.** Card buyers get a Gumroad monthly membership that renews automatically (each renewal ping is verified against the license key and subscription ID); UPI buyers pay month by month and get reminder emails. The Worker charges `VAULT_PASS_PRICE_PAISE` whatever tier a page sends and stores it as tier `pro`. Each payment adds 30 days, and early payments stack on top of the remaining time. Only describe automatic renewal for card payments; UPI never renews on its own.
  - Legacy Soldier/Elite buyers keep what they paid for; any member with active access sees every dashboard section.
- **7-Day Grace Period & Paywall**:
  - Access = now ≤ `subscriptionExpiresAt` + 7 days (`hasActiveAccess` in `worker.js`). The `subscribed` flag alone never grants access; cancelling never shortens a paid period.
  - Enforced in `dashboard.html`, `vv-global.js` access checks, and `worker.js` backend endpoints (`/api/auth/status`).
- **Pre-Launch Limited Dashboard Access**:
  - Instead of blocking paid pre-launch users with a blank/lock screen, members receive limited access with an interactive pre-launch status banner and preview content to ensure immediate purchase satisfaction and prevent buyer remorse.

### B. Membership & Pricing (single plan since 21 Nov 2026)
| Plan | Price | Access | Features (only what exists) |
|---|---|---|---|
| **Vault Pass** | ₹699 | per month; card renews automatically, UPI paid monthly | Every published guide + each new one, full 61-cheat vault, verified Leonida locations board, Discord crew channel (Pro role), guide topic requests. |

Why one plan: with only a handful of live guides there wasn't enough to split into tiers, and one price keeps ads and checkout simple on a small ad budget. Reconsider tiers once ~15+ guides are published.

### C. Authentication & Access Control
- Multi-provider authentication in `signup.html` & `worker.js`:
  - **Google OAuth**: One-click Google sign-in.
  - **Discord OAuth**: Connects Discord account for automatic Discord role assignment in the community server.
  - **Email OTP**: Secure one-time password verification via Resend.
- Default authentication state for new signups is `unsubscribed` until payment confirmation callback verifies active membership.
- Server-side access verification on `dashboard.html` entry prevents URL parameter bypass.
- **Session tokens (security rule)**: every sign-in endpoint returns a signed `sessionToken` (HMAC with the `SESSION_SECRET` Worker secret, 30-day expiry), stored in the browser under `localStorage['vv_session']`. Account-specific endpoints (`/api/auth/status`, `cancel-subscription`, `discord` linking, `/api/pay/*`, `/api/admin/*`) identify the user ONLY from `Authorization: Bearer <token>` — never trust an email, tier or price sent in a request body. Use `VV.authHeaders()` in front-end code.
- **Payments**: `create-order` stores `order:<id>` in KV bound to the signed-in email + tier; `verify` takes the tier from that record and marks `payment:<id>` used so a payment can't be replayed. Every purchase grants 30 days.
- Passwords are salted PBKDF2 (legacy SHA-256 hashes upgrade automatically on next login). OTPs allow 5 wrong attempts and one resend per minute.

### C2. Content Accuracy Rule (MANDATORY)
- **Never invent game content.** No made-up missions, heists, payouts ($/hr figures), locations, coordinates, cheat codes, vehicle stats, member counts or "verified" claims.
- Only publish a GTA 6 fact when **at least two independent released-game sources** agree. Write it in our own words and list the sources + "checked" date at the end of the guide.
- Anything single-source or disputed is labelled as unconfirmed. Topics we can't source yet are shown as **"In progress"**, never filled with generated text.
- Dashboard guides live in `ARTICLES_DB` (dashboard.html); the catalogue is `guideData` (a title is "live" only if it exists in `ARTICLES_DB`). Cheats live in `CHEATS_DATA`. Verified places live in `MAP_POIS` (no coordinates until confirmed in-game).

### D. Content Architecture: Guides vs. Blogs
- **Strict Separation**:
  - `guides.html`: Dedicated gameplay hub featuring 14+ game walkthroughs, heist maps, and strategy guides with filter tabs.
  - `blog.html`: Dedicated gaming news and editorial articles separated from guides to avoid user confusion.
  - `index.html`: Displays a curated set of 6 featured guides with a clean "Show More" button routing to `guides.html`.
  - `cheat-codes.html`: High-intent SEO landing page dedicated to GTA 6 cheats across PlayStation and Xbox.
  - `weekly.html`: The Weekly Heist briefing newsletter with live email subscription wired to Cloudflare Worker `/api/newsletter`.

---

## 3. Performance, UI & Mobile Optimization Rules

1. **Mobile Responsiveness**:
   - Lenis smooth scrolling is strictly disabled on touch / mobile devices (`pointer: coarse`) to eliminate scrolling jitter and rubber-banding.
   - Canvas particle animations (`ParticlesBg`) pause on mobile viewports to conserve battery and GPU resources.
   - Double-glow hover borders are restricted to devices with fine pointers (`pointer: fine`).
   - Mobile navigation utilizes a dedicated hamburger overlay with an explicit, accessible close button.
   - Category cards and waitlist email forms collapse cleanly into vertical single-column layouts on mobile viewports.

2. **GPU-Accelerated Interactions**:
   - Custom cursor positioning and parallax transitions site-wide use `translate3d` and `transform: scale` for 60fps hardware-accelerated rendering, avoiding CPU-heavy layout reflows (width/height modifications).
   - Cursor dots remain hidden until initial mouse movement (`mousemove`).

3. **Dashboard Split-Pane Layout**:
   - Body-level scrolling with a sticky sidebar (`align-self: flex-start`) allows independent scrolling for main content feed and sidebar tabs.
   - For Elite tier users, the "Upgrade to Elite" CTA is automatically suppressed.

---

## 4. Search Engine Optimization (SEO) & Discovery

- **Clean Slug Architecture**:
  - Historical blog filenames (`blog1.html` - `blog8.html`) have been permanently mapped to keyword-targeted slugs:
    - `gta-6-character-customization-hair-gym.html`
    - `gta-6-crypto-in-game-economy.html`
    - `gta-6-dynamic-weather-hurricane-mechanics.html`
    - `gta-6-leonida-map-locations-real-miami.html`
    - `gta-6-lucia-jason-protagonists.html`
    - `gta-6-next-gen-features-graphics.html`
    - `gta-6-pc-release-date-expectations-rockstar.html`
    - `gta-6-police-ai-wanted-system-features.html`
    - `gta-6-release-date-latest-delay-rumors.html`
    - `gta-6-soundtrack-radio-stations.html`
    - `gta6-confirmed-vehicles.html`
    - `gta6-leonida-map-size.html`
    - `gta6-weapon-customization.html`
  - `_redirects` preserves 301 permanent redirects from legacy paths.
- **Search Verification & Crawlers**:
  - **Bing Webmaster Tools**: Meta tag and verification file `BingSiteAuth.xml`.
  - **Yandex**: Verification token file `yandex_4f71a467a9c8cec3.html`.
  - **IndexNow**: Automatic indexing key `8f7f1ad4b9714ebca808d4b3c95e1d90.txt`.
  - **Sitemap**: Clean XML entities in `sitemap.xml` pointing to `https://vicevault.live`.
- **Structured Data**:
  - Validated JSON-LD schemas (`Product`, `NewsArticle`, `Organization`, `BreadcrumbList`) across `preorder.html`, `weekly.html`, and guide pages.
- **Off-Page SEO**:
  - `backlink-seo-kit.md`: Outlines forum outreach, Reddit gaming community threads, and gaming directory listings.

---

## 5. Development & Deployment Commands

```bash
# Run local frontend server (port 3000)
npm run dev:site

# Run local Cloudflare Worker API
npm run dev:api

# Run both frontend and backend concurrently
npm run dev

# Deploy Cloudflare Worker API
npm run deploy:api
```
