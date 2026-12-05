# Vice Vault - Agent Guidelines & Project Memory

Please refer to [GEMINI.md](file:///D:/Social%20Ninja's/projects/vicevault/GEMINI.md) for full project architecture, technical specifications, design standards, GEO/SEO optimizations, Cloudflare Worker backend endpoints, and operational rules.

### Quick Reference:
1. **Authoritative Domain**: `https://vicevault.live` (hosted via Cloudflare Pages and Cloudflare Workers).
2. **Parent Brand**: **Social Ninja's** (`https://socialninjas.in`), Founder Nazim (`nazim.socialninja@gmail.com`).
3. **Core Billing Rules**: One product, the **Vault Pass: ₹699 a month** (stored as tier `pro`). Card buyers are on a Gumroad monthly membership that renews automatically until they cancel at Gumroad; UPI buyers pay each month by hand after a reminder email (`runRenewalReminders` in `worker.js`). Each payment adds 30 days, and early payments stack on remaining time. Legacy Soldier/Elite buyers keep what they paid for.
4. **Subscription Paywall & Grace Period**: Access lasts until the paid-until date plus a 7-day grace period to renew, then ends (`hasActiveAccess` in `worker.js`). Cancelling never shortens a paid period.
5. **Mobile & Performance Standards**: Never enable Lenis smooth scrolling or animated background canvas on mobile/touch viewports (`pointer: coarse`). Always use `translate3d` and `scale` for GPU-accelerated cursor animations to prevent layout reflows.
6. **Content Separation**: Keep gameplay guides (`guides.html`) strictly separated from gaming news/articles (`blog.html`).
