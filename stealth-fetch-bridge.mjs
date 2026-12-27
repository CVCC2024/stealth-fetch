#!/usr/bin/env node
/**
 * stealth-fetch-bridge.mjs — Adapts stealth-fetch output to the format
 * expected by the Avēre enrichment pipeline (research-firecrawl.mjs, enrich-v2).
 *
 * Drop-in replacement for the Firecrawl call path: returns
 * { ok, http, markdown, links, meta, text, title, images }
 * matching what readPage() expects.
 *
 * Usage:
 *   import { stealthRead, stealthReadBatch, createStealthReader } from './stealth-fetch-bridge.mjs';
 *
 *   // Many pages on one browser (the pipelines use this)
 *   const reader = createStealthReader({ timezone: 'America/Chicago' });
 *   const r = await reader.read('https://example.com', { includeHtml: true });
 *   const pdf = await reader.fetchBinary('https://example.com/menu.pdf', { referer: 'https://example.com/' });
 *   await reader.close();
 *
 *   // Single page (creates+destroys a browser session)
 *   const result = await stealthRead('https://example.com');
 *
 * Escalation chain:
 *   1. Patchright headless (default)
 *   2. Patchright headless + HTTP/1.1 fallback (if HTTP/2 error)
 *   3. Patchright headed via Ego Lite (if headless is blocked/captcha unsolved)
 *      → Only when opts.allowHeaded is true (owner D5: never in batch runs by default)
 */

import { createSession, stealthFetch, stealthFetchBinary, launchOptions, pickProfile } from './stealth-fetch.mjs';
import { chromium } from 'patchright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { preflightContext } from './obstacle-resolver.mjs';

const EGO_LITE_PATH = '/Applications/Ego Lite.app/Contents/MacOS/Chromium';
// the browser closed under us: reopen once
const DEAD_RE = /has been closed|Target closed|browser has disconnected|Target page, context or browser has been closed/i;

/**
 * Convert stealth-fetch result to pipeline-compatible format.
 * ok is false for an error, a refusing status (400+), an unsolved challenge (via ...blocked) or a firewall page
 * (wall), whatever the length of the text: a block page over 80 characters used to come back ok, so headed
 * escalation never ran and callers had to re-check (Neon plan 1.6).
 */
function toPipelineFormat(result) {
  const r = result || {};
  const blocked = !!r.error || (r.status || 0) >= 400 || /blocked/i.test(r.via || '') || !!r.wall;
  const text = r.text || '';
  const finalUrl = r.finalUrl || r.url || null;
  return {
    ok: !blocked && text.length > 80,
    http: r.status || (blocked ? 0 : 200),
    error: r.error || null,
    text,
    title: r.title || '',
    markdown: text, // stealth-fetch returns plaintext; pipeline uses mdText() on markdown
    links: (r.links || []).map((l) => ({ url: l.href, text: l.text })),
    images: (r.images || []).map((i) => i.src),
    finalUrl,
    ...(r.html ? { html: r.html } : {}),
    meta: {
      statusCode: r.status ?? null,
      initialStatus: r.initialStatus ?? null,
      via: r.via || 'stealth-error',
      finalUrl,
      fullLength: r.fullLength ?? text.length,
      truncated: !!r.truncated,
      linksTotal: r.linksTotal ?? (r.links?.length || 0),
      linksTruncated: !!r.linksTruncated,
      shadowChars: r.shadowChars || 0,
      imageDetails: r.images || [],
      wall: r.wall || null,
      blockClass: r.blockClass || (r.error ? 'stealth_error' : null),
      captcha: r.captcha || null,
      obstacles: r.obstacles || null,
      creditsUsed: 0,
    },
  };
}

const fetchOpts = (o) => ({
  timeout: o.timeout || 30000,
  waitAfterLoad: o.waitAfterLoad || 5000,
  captchaApiKey: o.captchaApiKey || null,
  maxChars: o.maxChars, maxLinks: o.maxLinks, maxImages: o.maxImages, includeHtml: !!o.includeHtml, blockResources: o.blockResources, settleMs: o.settleMs,
});

/**
 * Read a single URL through the stealth-fetch pipeline.
 * Returns pipeline-compatible { ok, http, text, title, links, meta }.
 */
export async function stealthRead(url, opts = {}) {
  const { context, cleanup } = await createSession({ ...opts, visible: false });
  let formatted;
  try {
    formatted = toPipelineFormat(await stealthFetch(context, url, fetchOpts(opts)));
  } finally {
    await cleanup();
  }
  // Escalation: if headless failed and headed is allowed, try Ego Lite (its own browser, after this one closed)
  if (!formatted.ok && opts.allowHeaded === true) {
    console.error(`[stealth-bridge] Headless failed for ${url}, trying headed via Ego Lite...`);
    const headed = await stealthReadHeaded(url, opts);
    if (headed.ok) return headed;
  }
  return formatted;
}

/**
 * Read a URL in headed mode via Ego Lite (STEALTH_HEADED_BROWSER or opts.headedBrowserPath overrides the path;
 * Patchright's bundled Chromium when neither exists). The escalation path when headless fails, opt-in only.
 * Launch options, profile, time zone and location rules are the shared ones (launchOptions, preflightContext).
 */
async function stealthReadHeaded(url, opts = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'avere-headed-'));
  let execPath = opts.headedBrowserPath || process.env.STEALTH_HEADED_BROWSER || EGO_LITE_PATH;
  try {
    const { statSync } = await import('node:fs');
    statSync(execPath);
  } catch {
    console.error('[stealth-bridge] headed browser not found, falling back to bundled Chromium');
    execPath = undefined;
  }
  let context = null;
  try {
    context = await chromium.launchPersistentContext(profileDir, launchOptions({ ...opts, visible: true, executablePath: execPath, viewport: { width: 1440, height: 900 } }, pickProfile()));
    await preflightContext(context, opts);
    const result = await stealthFetch(context, url, { ...fetchOpts(opts), timeout: opts.timeout || 45000, waitAfterLoad: opts.waitAfterLoad || 7000 });
    const formatted = toPipelineFormat(result);
    formatted.meta.via = (formatted.meta.via || 'stealth') + '+headed';
    return formatted;
  } catch (err) {
    return { ok: false, http: 0, error: `headed fetch failed: ${err.message}`, text: '', title: '', markdown: '', links: [], images: [], meta: { via: 'stealth+headed-error', blockClass: 'stealth_error' } };
  } finally {
    try { await context?.close(); } catch {}
    try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  }
}

const hostKey = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return String(u); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One browser for many reads: { read(url, opts), fetchBinary(url, opts), close(), stats() }.
 * - One browser, ever: concurrent first calls share one launch (a check-then-set race launched one Chromium per
 *   caller, and only the last was ever closed).
 * - At most maxConcurrency tabs at once (default 2), whatever the caller's own concurrency.
 * - Per-site pacing: each read of a site reserves its slot before waiting (2-8 s apart, minDelayMs / maxDelayMs);
 *   different sites need none.
 * - The browser is closed and reopened every maxPagesPerSession pages (default 40) once no tab is open, so memory
 *   cannot creep up over a long run (Neon D4: full Chromium is ~1.1 GB).
 * - A browser that died is reopened once, by the first caller to see it.
 * - allowHeaded (default false) escalates a failed read to a visible browser.
 * Session options (timezone, geolocation, channel, proxy) go in base.
 */
export function createStealthReader(base = {}) {
  const minDelay = base.minDelayMs ?? 2000;
  const maxDelay = base.maxDelayMs ?? 8000;
  const maxConcurrency = Math.max(1, base.maxConcurrency ?? 2);
  const maxPagesPerSession = Math.max(1, base.maxPagesPerSession ?? 40);
  const nextAt = new Map();
  let session = null, sessionPromise = null, active = 0, pages = 0, launches = 0, peakActive = 0, recycling = null, closed = false;
  const waiters = [];
  const wake = () => { for (const w of waiters.splice(0)) w(); };

  function reserve(url) {
    const k = hostKey(url), now = Date.now(), at = Math.max(now, nextAt.get(k) ?? 0);
    nextAt.set(k, at + minDelay + Math.random() * Math.max(0, maxDelay - minDelay));
    return at - now;
  }
  async function acquire() {
    while (active >= maxConcurrency || recycling || (session && pages >= maxPagesPerSession)) {
      if (session && pages >= maxPagesPerSession && active === 0 && !recycling) recycle();
      await new Promise((r) => waiters.push(r));
    }
    active++;
    peakActive = Math.max(peakActive, active);
  }
  function recycle() {
    const s = session;
    session = null; sessionPromise = null; pages = 0;
    recycling = (async () => { try { await s?.cleanup(); } catch {} })().finally(() => { recycling = null; wake(); });
  }
  function release() {
    active--;
    if (session && pages >= maxPagesPerSession && active === 0 && !recycling) recycle();
    wake();
  }
  async function ensureSession() {
    if (session) return session;
    if (!sessionPromise) {
      launches++;
      sessionPromise = createSession({ visible: false, ...base })
        .then((s) => { session = s; pages = 0; return s; })
        .catch((e) => { sessionPromise = null; throw e; });
    }
    return sessionPromise;
  }

  async function read(url, opts = {}) {
    if (closed) throw new Error('stealth reader is closed');
    const o = { ...base, ...opts };
    const wait = reserve(url);
    if (wait > 0) await sleep(wait);
    await acquire();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const used = await ensureSession();
        const result = await stealthFetch(used.context, url, fetchOpts(o));
        if (result?.error && DEAD_RE.test(result.error) && attempt === 0) {
          if (session === used) { session = null; sessionPromise = null; try { await used.cleanup(); } catch {} }
          continue;
        }
        pages++;
        let formatted = toPipelineFormat(result);
        if (!formatted.ok && o.allowHeaded === true) {
          const headed = await stealthReadHeaded(url, o);
          if (headed.ok) formatted = headed;
        }
        return formatted;
      }
    } finally {
      release();
    }
  }

  /** A PDF or menu image with the browser's session (stealthFetchBinary); same pacing and tab limit as read. */
  async function fetchBinary(url, opts = {}) {
    if (closed) throw new Error('stealth reader is closed');
    const wait = reserve(url);
    if (wait > 0) await sleep(wait);
    await acquire();
    try {
      const used = await ensureSession();
      const r = await stealthFetchBinary(used.context, url, { ...base, ...opts });
      pages++;
      return r;
    } catch (e) {
      return { ok: false, status: 0, error: String(e.message || e), bytes: null, via: 'stealth-binary' };
    } finally {
      release();
    }
  }

  async function close() {
    closed = true;
    if (recycling) await recycling;
    const s = session || (sessionPromise ? await sessionPromise.catch(() => null) : null);
    session = null; sessionPromise = null;
    if (s) { try { await s.cleanup(); } catch {} }
  }

  return { read, fetchBinary, close, stats: () => ({ launches, active, peakActive, pages }) };
}

/**
 * Read multiple URLs through stealth-fetch with jitter.
 * Reuses one browser session for the whole batch.
 * Returns Map<url, pipelineResult>.
 */
export async function stealthReadBatch(urls, opts = {}) {
  const maxPerBatch = opts.maxPerBatch || 50;
  const reader = createStealthReader({ ...opts, allowHeaded: false });
  const results = new Map();
  try {
    for (const url of urls.slice(0, maxPerBatch)) {
      const formatted = await reader.read(url, { ...opts, allowHeaded: false });
      results.set(url, formatted);
      console.error(`[stealth-bridge] ${formatted.ok ? 'OK' : 'FAIL'} ${url} (${formatted.text.length} chars, via:${formatted.meta.via})`);
    }
  } finally {
    await reader.close();
  }
  // Escalation: retry failures in headed mode if allowed, one at a time, after the headless browser closed
  if (opts.allowHeaded === true) {
    const failed = [...results.entries()].filter(([, r]) => !r.ok).map(([u]) => u);
    if (failed.length) console.error(`[stealth-bridge] ${failed.length} pages failed headless, retrying headed...`);
    for (let i = 0; i < failed.length; i++) {
      const headed = await stealthReadHeaded(failed[i], opts);
      if (headed.ok) { results.set(failed[i], headed); console.error(`[stealth-bridge] Headed recovered ${failed[i]} (${headed.text.length} chars)`); }
    }
  }
  return results;
}

// ── CLI mode ────────────────────────────────────────────────────────

if (process.argv[1]?.endsWith('stealth-fetch-bridge.mjs')) {
  const urls = process.argv.slice(2).filter(a => !a.startsWith('--'));
  const headed = process.argv.includes('--headed');

  if (urls.length === 0) {
    console.error('Usage: node stealth-fetch-bridge.mjs [--headed] <url> [url2] ...');
    console.error('  --headed  Allow escalation to headed Ego Lite mode');
    process.exit(1);
  }

  if (urls.length === 1) {
    const result = await stealthRead(urls[0], { allowHeaded: headed });
    console.log(JSON.stringify({
      url: urls[0],
      ok: result.ok,
      status: result.http,
      title: result.title,
      textLength: result.text.length,
      linkCount: result.links.length,
      via: result.meta.via,
      captcha: result.meta.captcha || null,
      obstacles: result.meta.obstacles || null,
      error: result.error,
      textPreview: result.text.substring(0, 500) || null,
    }, null, 2));
  } else {
    const results = await stealthReadBatch(urls, { allowHeaded: headed });
    for (const [url, r] of results) {
      console.log(JSON.stringify({
        url,
        ok: r.ok,
        status: r.http,
        title: r.title,
        textLength: r.text.length,
        via: r.meta.via,
        error: r.error,
      }, null, 2));
    }
  }
}
