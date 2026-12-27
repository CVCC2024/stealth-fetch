# stealth-fetch

Free, zero-credit browser fetch pipeline. Handles JS-rendered pages, Cloudflare challenges, captchas, cookie banners, age gates, popups, rate limits, and more — all without paying per-page API credits.

Built on [Patchright](https://github.com/AjaxRu/patchright) (MIT-licensed patched Playwright that fixes the CDP automation leak).

## What it does

| Feature | Module | Cost |
|---------|--------|------|
| JS-rendered page fetch | `stealth-fetch.mjs` | Free |
| Cloudflare / Turnstile / reCAPTCHA / hCaptcha | `captcha-solver.mjs` | Free (auto-click) or ~$0.002/solve (API fallback) |
| Cookie banners, age gates, newsletter popups, overlays | `obstacle-resolver.mjs` | Free |
| Crawl mode (follow links with depth limit) | `stealth-extras.mjs` | Free |
| Sitemap discovery (robots.txt + sitemap.xml) | `stealth-extras.mjs` | Free |
| Clean text / Markdown extraction | `stealth-extras.mjs` | Free |
| Screenshots (full page or viewport) | `stealth-extras.mjs` | Free |
| Firecrawl-compatible output format | `stealth-fetch-bridge.mjs` | Free |
| HTTP/2 fallback for buggy servers | `stealth-fetch.mjs` | Free |
| Headed escalation (optional) | `stealth-fetch-bridge.mjs` | Free |

## Install

```bash
npm install
npx patchright install chromium
```

## Quick start

### Single page

```javascript
import { stealthRead } from 'stealth-fetch/bridge';

const result = await stealthRead('https://example.com');
console.log(result.ok, result.text, result.links);
```

### Batch fetch

```javascript
import { stealthReadBatch } from 'stealth-fetch/bridge';

const results = await stealthReadBatch([
  'https://site-a.com',
  'https://site-b.com',
  'https://site-c.com',
], { minDelayMs: 2000, maxDelayMs: 6000 });

for (const [url, r] of results) {
  console.log(url, r.ok, r.text.length);
}
```

### Crawl a site

```javascript
import { crawl } from 'stealth-fetch/extras';

const pages = await crawl('https://example.com', {
  maxDepth: 2,
  maxPages: 20,
  sameDomain: true,
});

for (const p of pages) {
  console.log(`[depth ${p.depth}] ${p.url} — ${p.text?.length || 0} chars`);
}
```

### Discover all URLs (sitemap + crawl)

```javascript
import { mapSite } from 'stealth-fetch/extras';

const urls = await mapSite('https://example.com', { maxUrls: 200 });
console.log(`Found ${urls.length} URLs`);
```

### CLI

```bash
# Single page
node stealth-fetch-bridge.mjs https://example.com

# Multiple pages
node stealth-fetch-bridge.mjs https://site-a.com https://site-b.com

# With headed escalation (opens a browser window if headless fails)
node stealth-fetch-bridge.mjs --headed https://example.com

# Raw stealth-fetch (JSON output with full details)
node stealth-fetch.mjs https://example.com
```

## Architecture

```
httpGet (plain HTTP, free)
  ↓ fails?
stealth-fetch (Patchright headless, free)
  ↓ captcha?  → auto-click → API solver fallback
  ↓ obstacle? → cookie banner / age gate / popup / overlay resolver
  ↓ HTTP/2 error? → automatic HTTP/1.1 fallback
  ↓ still blocked?
stealth-fetch headed (optional, via Ego Lite or system Chrome)
  ↓ still blocked?
Firecrawl / Apify (paid, last resort)
```

## Modules

### stealth-fetch.mjs
Core browser fetch. Creates sandboxed Patchright sessions with randomized fingerprints (viewport, timezone, locale). By default it runs the bundled full Chromium (Chrome for Testing, new headless, ~1.1 GB) because the lighter headless shell names "HeadlessChrome" in its client hints; `STEALTH_FETCH_CHANNEL=headless-shell` switches back. No location is shared with sites unless `geolocation` is passed. The reported `status` is the last main-frame response (after a solved challenge, the real page's) and `initialStatus` the first; `wall` names a firewall page no click passes (Cloudflare block, PerimeterX, DataDome, Akamai, Imperva, AWS WAF, Wordfence, Sucuri, ModSecurity) and `blockClass` labels the outcome. `stealthFetchBinary()` downloads a walled PDF or menu image with the browser's session. The user agent names the Chrome version the bundled Chromium really is (read from patchright-core's `browsers.json`) and the operating system the browser runs on, so it agrees with the browser's own client hints and TLS. Launch flags are a safe subset of Scrapling's stealth set. Images, fonts and media are not downloaded (`blockResources: false` turns this off). Navigation waits for the DOM, then up to `settleMs` (default 8 s) for the network to go quiet. Text includes open shadow roots (web components); the rendered HTML is returned with `includeHtml: true`. Automatic HTTP/2 fallback.

**Exports:** `createSession()`, `stealthFetch()`, `stealthFetchBinary()`, `batchFetch()`

### captcha-solver.mjs
Detects and solves Cloudflare challenges (including pages known only by their `cType` script; the block page stops at once as `cf-hard-block`). A Turnstile, reCAPTCHA v2 or hCaptcha widget in an ordinary form on a readable page, and any invisible reCAPTCHA v3, is noted as `blocking: false` and never solved or counted as a block. Turnstile, reCAPTCHA v2/v3, and hCaptcha. Free auto-click first (the Cloudflare box is also clicked by position, which reaches a checkbox in a closed shadow root), then optional API solver (CapSolver/2Captcha) for hard blocks.

**Exports:** `detectCaptcha()`, `handleCaptcha()`, `autoSolve()`, `apiSolve()`, `clickChallengeBox()`, `detectWall()`

### obstacle-resolver.mjs
Resolves non-captcha content blockers: cookie consent (OneTrust, CookieBot, TrustArc, Quantcast, Civic, Osano, Complianz + generic), age gates, newsletter popups, generic overlays, anti-adblock walls, rate limits, waiting rooms, and geolocation prompts.

**Exports:** `resolveObstacles()`, `preflightContext()`, `resolveCookieConsent()`, `resolveAgeGate()`, `resolveNewsletterPopup()`, `resolveGenericOverlay()`, `resolveAntiAdblock()`, `checkRateLimit()`, `resolveWaitingRoom()`, `blockGeolocationPrompt()`

### stealth-extras.mjs
Firecrawl-equivalent features: recursive crawling with depth limits, sitemap discovery via robots.txt + sitemap.xml, clean text extraction, DOM-to-Markdown conversion, and screenshot capture.

**Exports:** `extractCleanText()`, `extractMarkdown()`, `screenshot()`, `crawl()`, `discoverUrls()`, `mapSite()`

### stealth-fetch-bridge.mjs
Pipeline adapter that converts stealth-fetch output to Firecrawl-compatible format (`{ ok, http, text, title, links, images, meta }`). Includes headed escalation path and batch mode. `createStealthReader()` keeps one browser open for many reads (`stealthRead()` launches a new Chromium per URL): concurrent first calls share one launch, at most `maxConcurrency` tabs (default 2), per-site pacing (2-8 s), the browser reopened every `maxPagesPerSession` pages (default 40) and after a crash, and `fetchBinary()` for walled PDFs and images. `ok` is false for an error, a 400+ status, an unsolved challenge or a firewall page. Headed escalation only with `allowHeaded: true`.

**Exports:** `stealthRead()`, `stealthReadBatch()`, `createStealthReader()`

## Configuration

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `STEALTH_HEADED_BROWSER` | Ego Lite path, then bundled Chromium | Path to headed browser executable |
| `STEALTH_FETCH_CHANNEL` | `chromium` (bundled full Chromium) | `headless-shell` for the lighter headless shell; `chrome` for the system Chrome (its own user agent is then kept) |
| `CAPSOLVER_API_KEY` | — | Not read automatically: a paid solver runs only when the caller passes `captchaApiKey` |
| `TWOCAPTCHA_API_KEY` | — | Not read automatically (as above) |

### Session options

```javascript
const { context, cleanup } = await createSession({
  visible: false,       // true = headed mode (debugging)
  viewport: { width: 1920, height: 1080 },
  userAgent: '...',     // override randomized UA
  locale: 'en-US',
  timezone: 'America/Chicago',
  channel: 'chromium',  // default; 'headless-shell' = lighter browser, 'chrome' = system Chrome
  geolocation: null,    // { latitude, longitude } to share one; none is shared by default
});
```

### Fetch options

```javascript
const r = await stealthFetch(context, url, {
  timeout: 30000,          // navigation timeout
  settleMs: 8000,          // after the DOM, how long to wait for the network to go quiet
  waitAfterLoad: 5000,     // then a fixed wait for late scripts
  maxChars: 60000,         // text cap (truncated / fullLength report a cut)
  maxLinks: 1000,          // de-duplicated links cap
  includeHtml: false,      // true = r.html is the rendered HTML (capped at maxHtml, default 2,000,000)
  blockResources: true,    // false = download images, fonts and media
});
```

## Output format (bridge)

```json
{
  "ok": true,
  "http": 200,
  "text": "Page content as plain text...",
  "title": "Page Title",
  "markdown": "Page content...",
  "links": [{ "url": "https://...", "text": "Link text" }],
  "images": [],
  "meta": {
    "statusCode": 200,
    "via": "stealth+obstacles(1)",
    "captcha": null,
    "obstacles": { "totalDetected": 1, "totalResolved": 1 },
    "creditsUsed": 0
  }
}
```

## What it replaces

| Paid service | Credits/cost | stealth-fetch equivalent |
|-------------|-------------|------------------------|
| Firecrawl scrape | 1 credit/page | `stealthRead()` |
| Firecrawl crawl | 1 credit/page | `crawl()` |
| Firecrawl map | 1 credit/call | `mapSite()` |
| Firecrawl markdown | included | `extractMarkdown()` |
| Firecrawl screenshot | included | `screenshot()` |
| Apify (non-Meta/Google) | $0.25-5/1k pages | `batchFetch()` |

**Keep Apify for:** Facebook, Instagram, heavy Google Search (Meta's anti-bot is enterprise-grade; Google rate-limits aggressively).

## License

MIT
