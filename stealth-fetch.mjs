/**
 * Avēre Stealth Fetch — sandboxed browser fetch layer using Patchright.
 *
 * Sits between Firecrawl (Step 1) and Ghëy/ego-browser (Step 2b) in the
 * enrichment waterfall. Handles JS-rendered pages, Cloudflare-protected
 * sites, and anti-bot detection that raw HTTP fails on.
 *
 * Security mitigations baked in:
 * - Disposable Chrome profile per session (auto-deleted)
 * - Pinned Patchright version (1.64.3), driving its bundled full Chromium (Chrome for Testing, new
 *   headless) by default; STEALTH_FETCH_CHANNEL=headless-shell uses the lighter headless shell,
 *   =chrome the system Chrome (see launchOptions)
 * - No location shared with sites unless the caller passes opts.geolocation; opts.timezone sets the zone
 * - Images, fonts and media are not downloaded (opts.blockResources: false turns it off); their URLs stay
 *   in the page, so menu images can still be found
 * - Randomized timing jitter between fetches
 * (The old header promised a clean environment, system Chrome and uBlock Origin; none of the three was
 * ever in the code.)
 */

import { chromium } from 'patchright';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detectCaptcha, handleCaptcha, detectWall } from './captcha-solver.mjs';
import { resolveObstacles, preflightContext, checkRateLimit } from './obstacle-resolver.mjs';

// --- Profile bank: realistic Chrome device fingerprints ---
const PROFILES = [
  { viewport: { width: 1920, height: 1080 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1440, height: 900 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1536, height: 864 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/New_York' },
  { viewport: { width: 1366, height: 768 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Los_Angeles' },
  { viewport: { width: 2560, height: 1440 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Denver' },
  { viewport: { width: 1680, height: 1050 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1920, height: 1200 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/New_York' },
  { viewport: { width: 1280, height: 800 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
];

// The Chrome major the bundled Chromium really is (patchright-core's browsers.json, as Scrapling reads it). The
// profile bank said Chrome 128-131 on top of Chromium 156: a User-Agent that disagrees with the browser's own
// version, client hints and TLS is a standard bot signal on Cloudflare and Akamai. null when it cannot be read.
function drivenChromeMajor() {
  const req = createRequire(import.meta.url);
  const cands = [];
  try { cands.push(req.resolve('patchright-core/browsers.json')); } catch {}
  try { cands.push(path.join(path.dirname(req.resolve('patchright-core/package.json')), 'browsers.json')); } catch {}
  try { const p = req.resolve('patchright'); cands.push(path.join(p.slice(0, p.lastIndexOf(`${path.sep}patchright${path.sep}`)), 'patchright-core', 'browsers.json')); } catch {}
  for (const f of cands) {
    try {
      const v = JSON.parse(readFileSync(f, 'utf8')).browsers?.find((b) => b.name === 'chromium')?.browserVersion;
      if (v) return Number(String(v).split('.')[0]) || null;
    } catch {}
  }
  return null;
}
const CHROME_MAJOR = drivenChromeMajor();
// The operating system the UA names is the one the browser really runs on: a Windows UA from a Mac browser
// disagrees with navigator.platform and the client hints.
const HOST_OS = process.platform === 'darwin' ? /Macintosh/ : process.platform === 'win32' ? /Windows/ : null;

function pickProfile() {
  const pool = HOST_OS ? PROFILES.filter((p) => HOST_OS.test(p.ua)) : PROFILES;
  const p = (pool.length ? pool : PROFILES)[Math.floor(Math.random() * (pool.length || PROFILES.length))];
  let ua = p.ua;
  if (CHROME_MAJOR) ua = ua.replace(/Chrome\/[\d.]+/, `Chrome/${CHROME_MAJOR}.0.0.0`);
  if (process.platform === 'linux') ua = ua.replace(/\([^)]*\)/, '(X11; Linux x86_64)');
  return { ...p, ua };
}

// Launch flags: a safe subset of Scrapling's STEALTH_ARGS / DEFAULT_ARGS (scrapling/engines/constants.py). Each
// either removes a headless or automation tell (the hover / pointer settings report a mouse, as a desktop
// browser does) or turns off background work a fetch never needs. Left out: flags that weaken security, enable
// device APIs or change network features.
const LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-sync',
  '--disable-translate',
  '--no-pings',
  '--disable-infobars',
  '--disable-breakpad',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-hang-monitor',
  '--disable-session-crashed-bubble',
  '--disable-search-engine-choice-screen',
  '--mute-audio',
  '--hide-scrollbars',
  '--disable-logging',
  '--start-maximized',
  '--window-position=0,0',
  '--disable-print-preview',
  '--disable-dev-shm-usage',
  '--metrics-recording-only',
  '--disable-crash-reporter',
  '--disable-prompt-on-repost',
  '--force-color-profile=srgb',
  '--disable-domain-reliability',
  '--disable-background-networking',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--autoplay-policy=user-gesture-required',
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  '--disable-features=AudioServiceOutOfProcess,TranslateUI',
];
// Playwright defaults a real browser never has (Scrapling's HARMFUL_ARGS).
const IGNORE_DEFAULT_ARGS = ['--enable-automation', '--disable-popup-blocking', '--disable-component-update', '--disable-default-apps', '--disable-extensions'];

// Which browser (Neon D4, Phase 0 probe 27 Dec): the bundled full Chromium ("Chrome for Testing", new headless) by
// default. The headless shell is a third of the memory (348 vs 1,125 MB) but its client hints name
// "HeadlessChrome", which Patchright's options cannot change. STEALTH_FETCH_CHANNEL=headless-shell (or
// opts.channel: 'headless-shell' / null) goes back to it; 'chrome' drives the system Chrome; opts.executablePath
// (Ego Lite) a browser of its own. The profile's user agent (bundled Chromium's real version) is set for the
// bundled browsers only: a system Chrome or Ego Lite keeps its own.
function launchOptions(opts, profile, extraArgs = []) {
  const raw = opts.channel !== undefined ? opts.channel : (process.env.STEALTH_FETCH_CHANNEL || 'chromium');
  const channel = !raw || raw === 'headless-shell' || raw === 'none' ? undefined : raw;
  const o = {
    headless: opts.visible ? false : true,
    viewport: opts.viewport || profile.viewport,
    locale: opts.locale || profile.locale,
    timezoneId: opts.timezone || profile.timezone,
    args: [...LAUNCH_ARGS, ...extraArgs],
    ignoreDefaultArgs: IGNORE_DEFAULT_ARGS,
  };
  const bundled = !opts.executablePath && (!channel || channel === 'chromium' || channel === 'chrome-for-testing');
  if (opts.userAgent) o.userAgent = opts.userAgent;
  else if (bundled) o.userAgent = profile.ua;
  if (opts.executablePath) o.executablePath = opts.executablePath;
  else if (channel) o.channel = channel;
  if (opts.proxy) o.proxy = opts.proxy;
  return o;
}
export { launchOptions, pickProfile };

// What a text read never needs. A Cloudflare / captcha frame is never touched, so a challenge renders as before.
const BLOCKED_TYPES = new Set(['image', 'font', 'media']);
// (Neon plan 1.5: the other firewalls' challenge assets too, so blocking images cannot break their check)
const CHALLENGE_HOST_RE = /challenges\.cloudflare\.com|hcaptcha\.com|recaptcha|gstatic\.com\/recaptcha|captcha|perimeterx|px-cdn|px-cloud|datadome|captcha-delivery|awswaf|incapsula|imperva|akstat/i;
async function blockHeavy(page, opts) {
  if (opts.blockResources === false) return;
  try {
    await page.route('**/*', (route) => {
      const req = route.request();
      if (BLOCKED_TYPES.has(req.resourceType()) && !CHALLENGE_HOST_RE.test(req.url())) return route.abort();
      return route.continue();
    });
  } catch {}
}

// Navigation: the DOM, then up to opts.settleMs (default 8 s) for the network to go quiet. A blocking 30 s wait
// for networkidle hung on analytics-heavy sites and then loaded the page a second time.
async function gotoSettled(page, url, opts, timeout) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
  try { await page.waitForLoadState('networkidle', { timeout: opts.settleMs ?? 8000 }); } catch {}
  return response;
}

function jitter(minMs, maxMs) {
  return new Promise(resolve =>
    setTimeout(resolve, minMs + Math.random() * (maxMs - minMs))
  );
}

/**
 * Create a sandboxed browser session.
 * Returns { context, profileDir, cleanup }.
 * Call cleanup() when done — it deletes the disposable profile.
 *
 * Uses Patchright's bundled Chromium in headless mode by default.
 * No visible windows ever appear on the user's screen.
 * Pass { visible: true } only for debugging in Ego Lite's window group.
 */
export async function createSession(opts = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'avere-stealth-'));
  const profile = pickProfile();

  const context = await chromium.launchPersistentContext(profileDir, launchOptions(opts, profile));

  // Pre-flight: no location shared unless opts.geolocation is given (Neon D1), dialog handler
  await preflightContext(context, opts);

  const cleanup = async () => {
    try { await context.close(); } catch {}
    try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  };

  return { context, profileDir, cleanup };
}

/**
 * Page text and links, shared by stealthFetch and its HTTP/1.1 fallback so the two cannot drift.
 * Limits (opts.maxChars, default 60,000; opts.maxLinks, default 1,000): a rendered restaurant page
 * (Popmenu, Toast) runs about 40,000 characters, so the old 15,000 cut dropped happy hour sections and
 * footer dates; 60,000 matches the Avēre callers' own page cap. Links are http(s) only and de-duplicated
 * (desktop, mobile and footer menus repeat them 2-4x) before the 1,000 cap, so a chain's full location
 * list survives. A link with no visible text (a hidden dropdown or an image link) keeps its textContent,
 * aria-label, title or image alt instead of being dropped. truncated / fullLength / linksTotal /
 * linksTruncated say when a cap was hit; finalUrl is the address after any redirect.
 */
async function extractPage(page, url, opts = {}) {
  const maxChars = opts.maxChars ?? 60_000;
  const maxLinks = opts.maxLinks ?? 1_000;
  const title = await page.title();
  // Open shadow roots (web components) are outside body.innerText: their text is added after the page's,
  // once per root and only when the page text does not already hold it (Scrapling's SHADOW_SNAPSHOT_JS idea).
  const { rawText, shadowChars } = await page.evaluate(() => {
    const main = document.body?.innerText || '';
    const parts = [];
    const roots = new Set();
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (!el.shadowRoot || roots.has(el.shadowRoot)) continue;
        roots.add(el.shadowRoot);
        const t = [...el.shadowRoot.children].filter((c) => !/^(STYLE|SCRIPT|TEMPLATE|LINK)$/.test(c.tagName)).map((c) => c.innerText || '').join('\n').trim();
        if (t && !main.includes(t)) parts.push(t);
        walk(el.shadowRoot);
      }
    };
    walk(document);
    const extra = parts.join('\n');
    return { rawText: extra ? `${main}\n${extra}` : main, shadowChars: extra.length };
  });
  const fullLength = rawText.length;
  const truncated = maxChars > 0 && fullLength > maxChars;
  const text = truncated ? rawText.substring(0, maxChars) : rawText;
  const rawLinks = await page.evaluate(() => {
    const map = new Map();
    // links inside open shadow roots too
    const anchors = [...document.querySelectorAll('a[href]')];
    const walk = (root) => { for (const el of root.querySelectorAll('*')) if (el.shadowRoot) { anchors.push(...el.shadowRoot.querySelectorAll('a[href]')); walk(el.shadowRoot); } };
    walk(document);
    for (const a of anchors) {
      const href = a.href;
      if (!href || !/^https?:/i.test(href)) continue;
      const key = href.replace(/#.*$/, '');
      // each candidate trimmed before the next is tried: a pretty-printed image link's textContent is only
      // whitespace, which used to win over its aria-label, title and image alt
      const text = [a.innerText, a.textContent, a.getAttribute('aria-label'), a.getAttribute('title'), a.querySelector('img')?.alt]
        .map((s) => String(s || '').replace(/\s+/g, ' ').trim()).find(Boolean)?.slice(0, 120) || '';
      const prev = map.get(key);
      if (!prev) map.set(key, { href: key, text });
      else if (!prev.text && text) prev.text = text;
    }
    return [...map.values()];
  });
  const linksTotal = rawLinks.length;
  const linksTruncated = maxLinks > 0 && linksTotal > maxLinks;
  const links = linksTruncated ? rawLinks.slice(0, maxLinks) : rawLinks;
  // Menu images: the page's own <img> tags (lazy data-src too), not logos or icons; their URLs survive image
  // blocking. Capped at opts.maxImages (default 40).
  const images = await page.evaluate((max) => {
    const out = new Map();
    const skip = /logo|icon|favicon|sprite|avatar|badge|pixel|spacer|tracking/i;
    const abs = (x) => { try { return x ? new URL(x, location.href).href : ''; } catch { return ''; } };
    for (const img of document.querySelectorAll('img')) {
      const src = [img.currentSrc, img.getAttribute('src'), img.getAttribute('data-src'), img.getAttribute('data-image'), img.getAttribute('data-lazy-src')]
        .map(abs).find((x) => /^https?:/i.test(x)) || '';
      if (!src || /\.svg(\?|$)/i.test(src) || skip.test(src) || skip.test(String(img.className || ''))) continue;
      const key = src.replace(/#.*$/, '');
      if (!out.has(key)) out.set(key, { src: key, alt: String(img.alt || '').trim().slice(0, 160) });
      if (out.size >= max) break;
    }
    return [...out.values()];
  }, opts.maxImages ?? 40).catch(() => []);
  let finalUrl = url;
  try { finalUrl = page.url() || url; } catch {}
  // The rendered HTML, on request (opts.includeHtml): links and menu <img> tags that only exist after the
  // page's scripts ran. Capped at opts.maxHtml (default 2,000,000 characters) so a site dump is not held.
  let html = '', htmlTruncated = false;
  if (opts.includeHtml) {
    try {
      html = await page.content();
      const maxHtml = opts.maxHtml ?? 2_000_000;
      if (maxHtml > 0 && html.length > maxHtml) { html = html.slice(0, maxHtml); htmlTruncated = true; }
    } catch {}
  }
  return { title, text, fullLength, truncated, links, linksTotal, linksTruncated, finalUrl, shadowChars, html, htmlTruncated, images };
}

// One HTTP/1.1 fallback browser at a time (Neon D4): each one is a second full Chromium next to the main one.
let http1Queue = Promise.resolve();

/**
 * Fallback fetch for servers with broken HTTP/2: a temporary browser with --disable-http2, the same lifecycle
 * as stealthFetch (runFetchLifecycle), so the two paths cannot drift (they had: no post-solve wait, no second
 * check, no solver tag on this one).
 */
async function stealthFetchHttp1Fallback(url, opts = {}) {
  const run = http1Queue.then(() => http1Once(url, opts));
  http1Queue = run.catch(() => {});
  return run;
}

async function http1Once(url, opts) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'avere-h1-'));
  const profile = pickProfile();
  let context = null, page = null;
  try {
    context = await chromium.launchPersistentContext(profileDir, launchOptions(opts, profile, ['--disable-http2']));
    await preflightContext(context, opts);
    page = await context.newPage();
    await blockHeavy(page, opts);
    return await runFetchLifecycle(page, url, opts);
  } catch (err) {
    return errorResult(url, err);
  } finally {
    try { await page?.close(); } catch {}
    try { await context?.close(); } catch {}
    try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  }
}

function errorResult(url, err) {
  return { url, finalUrl: null, status: null, initialStatus: null, title: null, text: null, fullLength: 0, truncated: false, links: [], linksTotal: 0, linksTruncated: false,
    shadowChars: 0, html: '', htmlTruncated: false, images: [], error: String(err?.message || err), via: 'stealth-error', captcha: null, obstacles: null, wall: null, blockClass: 'stealth_error' };
}

// The main frame's document responses, in order. The status a fetch reports is the LAST one: a Cloudflare
// challenge is served 403 / 503, and the page it hands over after a solve is a new navigation (200). The first
// response was kept before, so every solved page came back "403" and both callers threw it away.
function trackNavigation(page) {
  const nav = { initialStatus: null, latest: null, count: 0 };
  page.on('response', (res) => {
    try {
      if (res.frame() === page.mainFrame() && res.request().isNavigationRequest()) {
        if (nav.initialStatus === null) nav.initialStatus = res.status();
        nav.latest = res;
        nav.count++;
      }
    } catch {}
  });
  return nav;
}

// Solve only a captcha that blocks the page. A widget in a contact or newsletter form, or an invisible
// reCAPTCHA v3, is part of a readable page: noted (blocking: false), never solved, never "stealth-blocked".
async function solveIfBlocking(page, opts, nav) {
  const info = await detectCaptcha(page, { status: nav.latest ? nav.latest.status() : null });
  if (!info.type) return { detected: false, type: null, blocking: false, solved: false, method: 'none', cost: 0 };
  if (!info.blocking) return { detected: true, type: info.type, blocking: false, solved: false, method: 'ignored-embedded', cost: 0 };
  const before = nav.count;
  const r = await handleCaptcha(page, { apiKey: opts.captchaApiKey || null, provider: opts.captchaProvider || 'capsolver', maxWaitMs: opts.captchaMaxWaitMs || 15000, info });
  if (r.solved) {
    // the page a solve hands over may already have loaded while the solver polled; wait only if it has not
    if (nav.count === before) { try { await page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10000 }); } catch {} }
    try { await page.waitForLoadState('networkidle', { timeout: opts.settleMs ?? 5000 }); } catch {}
  }
  return { ...r, blocking: true };
}

const mergeObstacles = (a, b) => ({ obstacles: [...(a?.obstacles || []), ...(b?.obstacles || [])], totalDetected: (a?.totalDetected || 0) + (b?.totalDetected || 0), totalResolved: (a?.totalResolved || 0) + (b?.totalResolved || 0) });

// One label for why a read failed (or 'ok'), for the callers' failure counts.
function classifyBlock({ status, captcha, wall }) {
  if (wall) return wall.vendor === 'cloudflare-block' ? 'cf_hard_block' : `non_cf_waf:${wall.vendor}`;
  if (captcha?.blocking && !captcha.solved) return /hard-block/.test(captcha.method || '') ? 'cf_hard_block' : captcha.type === 'cloudflare-challenge' ? 'cf_timeout' : 'challenge_unsolved';
  if (status === 404 || status === 410) return 'http_404_gone';
  if ((status || 0) >= 400) return `http_${status}`;
  return 'ok';
}

/** Everything after a tab exists: navigate, solve a blocking challenge, wait, clear popups, read, classify. */
async function runFetchLifecycle(page, url, opts) {
  const timeout = opts.timeout || 30000;
  const waitAfterLoad = opts.waitAfterLoad || 5000;
  const nav = trackNavigation(page);
  const response = await gotoSettled(page, url, opts, timeout);
  if (!nav.latest && response) { nav.latest = response; nav.initialStatus = response.status(); nav.count = 1; }

  let captcha = await solveIfBlocking(page, opts, nav);
  // solving one challenge can reveal another
  if (captcha.blocking && captcha.solved) {
    const again = await solveIfBlocking(page, opts, nav);
    if (again.blocking) captcha = { ...captcha, method: `${captcha.method} → ${again.method}`, cost: (captcha.cost || 0) + (again.cost || 0), solved: again.solved };
  }

  // A real rate limit (429, or a 503 that is not a challenge): wait as told, reload once, look for a challenge
  // again. A challenge's own 503 no longer sleeps 30 s and reloads.
  const rl = await checkRateLimit(nav.latest);
  if (rl.detected && !captcha.blocking) {
    console.error(`[stealth-fetch] Rate limited (${rl.status}), waiting ${rl.waitSeconds}s...`);
    await page.waitForTimeout(rl.waitSeconds * 1000);
    try { await gotoSettled(page, url, opts, timeout); } catch {}
    const after = await solveIfBlocking(page, opts, nav);
    if (after.detected) captcha = after;
  }

  const first = await resolveObstacles(page);
  await page.waitForTimeout(waitAfterLoad);
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) { window.scrollBy(0, 800); await new Promise((r) => setTimeout(r, 300)); }
    window.scrollTo(0, 0);
  }).catch(() => {});
  await page.waitForTimeout(1000);
  // popups that open after a delay or on scroll (newsletter, promos); waiting rooms were checked the first time
  const second = await resolveObstacles(page, { skipWaitingRoom: true });
  const obstacles = mergeObstacles(first, second);

  const pg = await extractPage(page, url, opts);
  const status = nav.latest ? nav.latest.status() : null;
  const wall = await detectWall(page, nav.latest, pg);

  let via = 'stealth';
  if (captcha.blocking) via = captcha.solved ? (captcha.cost > 0 ? 'stealth+solver' : 'stealth+autosolve') : 'stealth-blocked';
  if (wall) via = 'stealth-blocked';
  if (obstacles.totalResolved > 0) via += `+obstacles(${obstacles.totalResolved})`;

  return {
    url, status, initialStatus: nav.initialStatus, ...pg, error: null, via,
    captcha: captcha.detected ? captcha : null,
    obstacles: obstacles.totalDetected > 0 ? obstacles : null,
    wall, blockClass: classifyBlock({ status, captcha, wall }),
  };
}

/**
 * Fetch a single URL with the stealth browser.
 * Returns { url, finalUrl, status, initialStatus, text, fullLength, truncated, links, linksTotal, linksTruncated,
 * images, title, html, error, via, captcha, obstacles, wall, blockClass }.
 * status is the last main-frame response (after a solved challenge, the real page's); initialStatus the first.
 * wall names a non-solvable firewall page (Cloudflare block, PerimeterX, DataDome, Akamai, Imperva, AWS WAF,
 * Wordfence, Sucuri, ModSecurity); via is then 'stealth-blocked'. blockClass is one label for the outcome.
 * opts: timeout, settleMs, waitAfterLoad, maxChars, maxLinks, maxImages, includeHtml, maxHtml, blockResources,
 * captchaApiKey (paid solvers run only when this is passed).
 */
export async function stealthFetch(context, url, opts = {}) {
  // a dead browser fails here: returned as an error result (the reader then reopens it), never thrown
  let page;
  try { page = await context.newPage(); } catch (err) { return errorResult(url, err); }
  await blockHeavy(page, opts);
  try {
    return await runFetchLifecycle(page, url, opts);
  } catch (err) {
    const m = String(err?.message || '');
    if (m.includes('ERR_HTTP2') || m.includes('HTTP2')) {
      // some servers have broken HTTP/2: a temporary browser with --disable-http2 (one at a time)
      console.error(`[stealth-fetch] HTTP/2 error on ${url}, retrying with HTTP/1.1...`);
      try { await page.close(); } catch {}
      const result = await stealthFetchHttp1Fallback(url, opts);
      result.via = result.via ? result.via + '+http1-fallback' : 'stealth+http1-fallback';
      return result;
    }
    return errorResult(url, err);
  } finally {
    try { await page.close(); } catch {}
  }
}

// A PDF or an image, by its first bytes (or an image content type)
function binaryKind(buf, type) {
  if (!buf || !buf.length) return null;
  if (buf.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
  const b = buf;
  if ((b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) || (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
      (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP')) return 'image';
  if (/^image\//i.test(type || '') && !/svg/i.test(type)) return 'image';
  return null;
}

/**
 * A PDF or menu image behind a wall, with the browser's session (Neon plan 1.8). A tab is never sent to a .pdf
 * (that gives a download error or an empty viewer). Order: (1) context.request with the session's cookies
 * (a cf_clearance from an earlier page of the same site); (2) open the referer (or the site's home page) in a tab,
 * solving its challenge, and fetch the file from inside that page, so the browser's own connection, cookies and
 * Referer are used; (3) context.request again with the cookies the tab earned. Returns
 * { ok, status, contentType, kind ('pdf'|'image'), bytes (Buffer), finalUrl, via, error }. maxBytes: 15 MB.
 */
export async function stealthFetchBinary(context, url, opts = {}) {
  const { referer = null, timeout = 30000, maxBytes = 15 * 1024 * 1024, warmOrigin = true } = opts;
  const viaRequest = async () => {
    try {
      const res = await context.request.get(url, { headers: referer ? { Referer: referer } : undefined, timeout, maxRedirects: 10 });
      const type = res.headers()['content-type'] || '';
      if (Number(res.headers()['content-length'] || 0) > maxBytes) { await res.dispose(); return { ok: false, status: res.status(), contentType: type, error: 'over maxBytes' }; }
      const buf = await res.body();
      const finalUrl = res.url();
      await res.dispose();
      if (buf.length > maxBytes) return { ok: false, status: res.status(), contentType: type, error: 'over maxBytes' };
      const kind = binaryKind(buf, type);
      if (res.status() < 400 && kind) return { ok: true, status: res.status(), contentType: type, kind, bytes: buf, finalUrl };
      return { ok: false, status: res.status(), contentType: type, error: kind ? `http ${res.status()}` : 'not a PDF or image' };
    } catch (e) { return { ok: false, status: 0, error: String(e.message || e).slice(0, 200) }; }
  };
  let r = await viaRequest();
  if (r.ok) return { ...r, via: 'stealth-binary' };
  if (!warmOrigin) return { ...r, bytes: null, via: 'stealth-binary' };

  let warmUrl;
  try { warmUrl = referer || `${new URL(url).origin}/`; } catch { return { ...r, bytes: null, via: 'stealth-binary' }; }
  const page = await context.newPage();
  try {
    await blockHeavy(page, opts);
    await runFetchLifecycle(page, warmUrl, { ...opts, waitAfterLoad: 1000, maxChars: 1000, maxLinks: 1, includeHtml: false });
    const inPage = await page.evaluate(async ({ u, max }) => {
      try {
        const res = await fetch(u, { credentials: 'include' });
        const type = res.headers.get('content-type') || '';
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.length > max) return { status: res.status, type, tooBig: true };
        let s = '';
        for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
        return { status: res.status, type, b64: btoa(s), url: res.url };
      } catch (e) { return { error: String(e && e.message || e) }; }
    }, { u: url, max: maxBytes });
    if (inPage?.b64) {
      const bytes = Buffer.from(inPage.b64, 'base64');
      const kind = binaryKind(bytes, inPage.type);
      if (inPage.status < 400 && kind) return { ok: true, status: inPage.status, contentType: inPage.type, kind, bytes, finalUrl: inPage.url || url, via: 'stealth-binary+warmed' };
    }
  } catch {} finally { try { await page.close(); } catch {} }
  r = await viaRequest();
  return r.ok ? { ...r, via: 'stealth-binary+warmed' } : { ...r, bytes: null, via: 'stealth-binary+warmed' };
}

/**
 * Fetch multiple URLs with jitter between requests.
 * Returns array of fetch results.
 */
export async function batchFetch(urls, opts = {}) {
  const minDelay = opts.minDelayMs || 2000;
  const maxDelay = opts.maxDelayMs || 8000;
  const batchLimit = opts.batchLimit || 50;

  const { context, cleanup } = await createSession(opts);
  const results = [];

  // The pause is per site: two different restaurants need no gap between them, the same site gets 2-8 s
  const lastByHost = new Map();
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
  try {
    for (const url of urls.slice(0, batchLimit)) {
      const last = lastByHost.get(hostOf(url));
      if (last) { const gap = minDelay + Math.random() * (maxDelay - minDelay) - (Date.now() - last); if (gap > 0) await jitter(gap, gap); }
      lastByHost.set(hostOf(url), Date.now());
      const result = await stealthFetch(context, url, opts);
      results.push(result);
      const captchaTag = result.captcha ? ` [captcha:${result.captcha.type}→${result.captcha.method}]` : '';
      const obstacleTag = result.obstacles ? ` [obstacles:${result.obstacles.totalResolved}/${result.obstacles.totalDetected}]` : '';
      console.error(`[stealth-fetch] ${result.status || 'ERR'} ${url} (${result.text?.length || 0} chars, via:${result.via}${captchaTag}${obstacleTag})`);
    }
  } finally {
    await cleanup();
  }

  return results;
}

// --- CLI mode ---
if (process.argv[1] && process.argv[1].endsWith('stealth-fetch.mjs')) {
  const urls = process.argv.slice(2);
  if (urls.length === 0) {
    console.error('Usage: node stealth-fetch.mjs <url> [url2] [url3] ...');
    process.exit(1);
  }

  const results = await batchFetch(urls);
  for (const r of results) {
    console.log(JSON.stringify({
      url: r.url,
      status: r.status,
      title: r.title,
      textLength: r.text?.length || 0,
      linkCount: r.links?.length || 0,
      via: r.via,
      captcha: r.captcha || null,
      obstacles: r.obstacles || null,
      error: r.error,
      textPreview: r.text?.substring(0, 500) || null,
    }, null, 2));
  }
}
