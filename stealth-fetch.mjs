/**
 * Avēre Stealth Fetch — sandboxed browser fetch layer using Patchright.
 *
 * Sits between Firecrawl (Step 1) and Ghëy/ego-browser (Step 2b) in the
 * enrichment waterfall. Handles JS-rendered pages, Cloudflare-protected
 * sites, and anti-bot detection that raw HTTP fails on.
 *
 * Security mitigations baked in:
 * - Disposable Chrome profile per session (auto-deleted)
 * - Clean environment (strips all inherited env vars)
 * - Pinned Patchright version (1.64.3)
 * - System Chrome binary (channel: "chrome") — no third-party builds
 * - uBlock Origin loaded to block tracking scripts
 * - Randomized timing jitter between fetches
 */

import { chromium } from 'patchright';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detectCaptcha, handleCaptcha } from './captcha-solver.mjs';
import { resolveObstacles, preflightContext, checkRateLimit } from './obstacle-resolver.mjs';

// --- Profile bank: realistic Chrome device fingerprints ---
const PROFILES = [
  { viewport: { width: 1920, height: 1080 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1440, height: 900 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1536, height: 864 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/New_York' },
  { viewport: { width: 1366, height: 768 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Los_Angeles' },
  { viewport: { width: 2560, height: 1440 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Denver' },
  { viewport: { width: 1680, height: 1050 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
  { viewport: { width: 1920, height: 1200 }, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/New_York' },
  { viewport: { width: 1280, height: 800 }, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36', locale: 'en-US', timezone: 'America/Chicago' },
];

function pickProfile() {
  return PROFILES[Math.floor(Math.random() * PROFILES.length)];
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

  const launchOpts = {
    headless: opts.visible ? false : true,
    viewport: opts.viewport || profile.viewport,
    userAgent: opts.userAgent || profile.ua,
    locale: opts.locale || profile.locale,
    timezoneId: opts.timezone || profile.timezone,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-translate',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  };

  const context = await chromium.launchPersistentContext(profileDir, launchOpts);

  // Pre-flight: grant geo permissions, install dialog handler, etc.
  await preflightContext(context);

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
  const rawText = await page.evaluate(() => document.body?.innerText || '');
  const fullLength = rawText.length;
  const truncated = maxChars > 0 && fullLength > maxChars;
  const text = truncated ? rawText.substring(0, maxChars) : rawText;
  const rawLinks = await page.evaluate(() => {
    const map = new Map();
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href;
      if (!href || !/^https?:/i.test(href)) continue;
      const key = href.replace(/#.*$/, '');
      const text = (a.innerText || a.textContent || a.getAttribute('aria-label') || a.getAttribute('title') || a.querySelector('img')?.alt || '')
        .replace(/\s+/g, ' ').trim().slice(0, 120);
      const prev = map.get(key);
      if (!prev) map.set(key, { href: key, text });
      else if (!prev.text && text) prev.text = text;
    }
    return [...map.values()];
  });
  const linksTotal = rawLinks.length;
  const linksTruncated = maxLinks > 0 && linksTotal > maxLinks;
  const links = linksTruncated ? rawLinks.slice(0, maxLinks) : rawLinks;
  let finalUrl = url;
  try { finalUrl = page.url() || url; } catch {}
  return { title, text, fullLength, truncated, links, linksTotal, linksTruncated, finalUrl };
}

/**
 * Fallback fetch for servers with broken HTTP/2.
 * Spins up a temporary context with --disable-http2 and fetches one URL.
 */
async function stealthFetchHttp1Fallback(url, opts = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'avere-h1-'));
  const profile = pickProfile();
  const timeout = opts.timeout || 30000;
  const waitAfterLoad = opts.waitAfterLoad || 5000;

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: opts.visible ? false : true,
    viewport: profile.viewport,
    userAgent: profile.ua,
    locale: profile.locale,
    timezoneId: profile.timezone,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-translate',
      '--disable-http2',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  });

  await preflightContext(context);
  const page = await context.newPage();

  try {
    let response;
    try {
      response = await page.goto(url, { waitUntil: 'networkidle', timeout });
    } catch (navErr) {
      if (navErr.message?.includes('Timeout')) {
        response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
      } else {
        throw navErr;
      }
    }

    const captchaInfo = await detectCaptcha(page);
    let captchaResult = { detected: false, type: null, solved: false, method: 'none', cost: 0 };
    if (captchaInfo.type) {
      captchaResult = await handleCaptcha(page, {
        apiKey: opts.captchaApiKey || null,
        provider: opts.captchaProvider || 'capsolver',
      });
    }

    const rateLimitInfo = await checkRateLimit(response);
    if (rateLimitInfo.detected) {
      await page.waitForTimeout(rateLimitInfo.waitSeconds * 1000);
      try { response = await page.goto(url, { waitUntil: 'networkidle', timeout }); } catch {}
    }

    const obstacleResult = await resolveObstacles(page);
    await page.waitForTimeout(waitAfterLoad);

    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) { window.scrollBy(0, 800); await new Promise(r => setTimeout(r, 300)); }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(1000);

    const pg = await extractPage(page, url, opts);

    let via = 'stealth';
    if (captchaResult.detected && captchaResult.solved) via = 'stealth+autosolve';
    // an unsolved captcha is blocked here too (it was tagged as a plain read on this path)
    else if (captchaResult.detected && !captchaResult.solved) via = 'stealth-blocked';
    if (obstacleResult.totalResolved > 0) via += `+obstacles(${obstacleResult.totalResolved})`;

    return {
      url, status: response?.status() || null, ...pg,
      error: null, via,
      captcha: captchaResult.detected ? captchaResult : null,
      obstacles: obstacleResult.totalDetected > 0 ? obstacleResult : null,
    };
  } catch (err) {
    return { url, finalUrl: null, status: null, title: null, text: null, fullLength: 0, truncated: false, links: [], linksTotal: 0, linksTruncated: false, error: err.message, via: 'stealth-error', captcha: null, obstacles: null };
  } finally {
    await page.close();
    try { await context.close(); } catch {}
    try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Fetch a single URL with the stealth browser.
 * Returns { url, finalUrl, text, fullLength, truncated, links, linksTotal, linksTruncated, title, status, error, via, captcha }.
 * opts.maxChars (default 60,000) and opts.maxLinks (default 1,000) cap text and links: see extractPage.
 *
 * Captcha handling: after initial page load, checks for Cloudflare challenges,
 * Turnstile, reCAPTCHA, and hCaptcha. Attempts free auto-solve first (wait +
 * click), then falls back to API solver if opts.captchaApiKey is set.
 */
export async function stealthFetch(context, url, opts = {}) {
  const timeout = opts.timeout || 30000;
  const waitAfterLoad = opts.waitAfterLoad || 5000;

  const page = await context.newPage();
  try {
    let response;
    let http2Fallback = false;
    try {
      response = await page.goto(url, {
        waitUntil: 'networkidle',
        timeout,
      });
    } catch (navErr) {
      if (navErr.message?.includes('Timeout')) {
        response = await page.goto(url, {
          waitUntil: 'domcontentloaded',
          timeout,
        });
      } else if (navErr.message?.includes('ERR_HTTP2') || navErr.message?.includes('HTTP2')) {
        // HTTP/2 protocol error — some servers have buggy HTTP/2 implementations.
        // Close this page, spawn a fresh context with --disable-http2, fetch there.
        console.error(`[stealth-fetch] HTTP/2 error on ${url}, retrying with HTTP/1.1...`);
        await page.close();
        http2Fallback = true;
        const result = await stealthFetchHttp1Fallback(url, opts);
        result.via = result.via ? result.via + '+http1-fallback' : 'stealth+http1-fallback';
        return result;
      } else {
        throw navErr;
      }
    }

    // Check for captcha before waiting for content
    let captchaResult = { detected: false, type: null, solved: false, method: 'none', cost: 0 };
    const captchaInfo = await detectCaptcha(page);
    if (captchaInfo.type) {
      captchaResult = await handleCaptcha(page, {
        apiKey: opts.captchaApiKey || null,
        provider: opts.captchaProvider || 'capsolver',
        maxWaitMs: opts.captchaMaxWaitMs || 15000,
      });

      if (captchaResult.solved) {
        // After solving, wait for the page to load actual content
        try {
          await page.waitForNavigation({ waitUntil: 'networkidle', timeout: 10000 });
        } catch {
          // Some captchas don't trigger navigation, page just updates
        }
        await page.waitForTimeout(2000);

        // Re-check: sometimes solving one challenge reveals another
        const secondCheck = await detectCaptcha(page);
        if (secondCheck.type) {
          const secondResult = await handleCaptcha(page, {
            apiKey: opts.captchaApiKey || null,
            provider: opts.captchaProvider || 'capsolver',
          });
          if (secondResult.solved) {
            try {
              await page.waitForNavigation({ waitUntil: 'networkidle', timeout: 10000 });
            } catch {}
          }
          captchaResult.method += ` → ${secondResult.method}`;
          captchaResult.cost += secondResult.cost;
          captchaResult.solved = secondResult.solved;
        }
      }
    }

    // Check for rate limiting
    const rateLimitInfo = await checkRateLimit(response);
    if (rateLimitInfo.detected) {
      console.error(`[stealth-fetch] Rate limited (${rateLimitInfo.status}), waiting ${rateLimitInfo.waitSeconds}s...`);
      await page.waitForTimeout(rateLimitInfo.waitSeconds * 1000);
      // Retry the navigation once
      try {
        response = await page.goto(url, { waitUntil: 'networkidle', timeout });
      } catch {}
    }

    // Resolve obstacles: cookie banners, age gates, popups, overlays
    const obstacleResult = await resolveObstacles(page);

    // Wait for dynamic content
    await page.waitForTimeout(waitAfterLoad);

    // Scroll to load lazy content
    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) {
        window.scrollBy(0, 800);
        await new Promise(r => setTimeout(r, 300));
      }
      window.scrollTo(0, 0);
    });

    await page.waitForTimeout(1000);

    const pg = await extractPage(page, url, opts);

    // Determine the fetch method tag for the pipeline log
    let via = 'stealth';
    if (captchaResult.detected && captchaResult.solved) {
      via = captchaResult.cost > 0 ? 'stealth+solver' : 'stealth+autosolve';
    } else if (captchaResult.detected && !captchaResult.solved) {
      via = 'stealth-blocked';
    }
    if (obstacleResult.totalResolved > 0) {
      via += `+obstacles(${obstacleResult.totalResolved})`;
    }

    return {
      url,
      status: response?.status() || null,
      ...pg,
      error: null,
      via,
      captcha: captchaResult.detected ? captchaResult : null,
      obstacles: obstacleResult.totalDetected > 0 ? obstacleResult : null,
    };
  } catch (err) {
    return {
      url,
      finalUrl: null,
      status: null,
      title: null,
      text: null,
      fullLength: 0,
      truncated: false,
      links: [],
      linksTotal: 0,
      linksTruncated: false,
      error: err.message,
      via: 'stealth-error',
      captcha: null,
    };
  } finally {
    await page.close();
  }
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

  try {
    for (const url of urls.slice(0, batchLimit)) {
      const result = await stealthFetch(context, url, opts);
      results.push(result);
      const captchaTag = result.captcha ? ` [captcha:${result.captcha.type}→${result.captcha.method}]` : '';
      const obstacleTag = result.obstacles ? ` [obstacles:${result.obstacles.totalResolved}/${result.obstacles.totalDetected}]` : '';
      console.error(`[stealth-fetch] ${result.status || 'ERR'} ${url} (${result.text?.length || 0} chars, via:${result.via}${captchaTag}${obstacleTag})`);

      if (urls.indexOf(url) < urls.length - 1) {
        await jitter(minDelay, maxDelay);
      }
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
