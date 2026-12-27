#!/usr/bin/env node
/**
 * stealth-fetch-bridge.mjs — Adapts stealth-fetch output to the format
 * expected by the Avēre enrichment pipeline (research-firecrawl.mjs).
 *
 * Drop-in replacement for the Firecrawl call path: returns
 * { ok, http, markdown, links, meta, text, title, images }
 * matching what readPage() expects.
 *
 * Usage:
 *   import { stealthRead, stealthReadBatch } from './stealth-fetch-bridge.mjs';
 *
 *   // Single page (creates+destroys a browser session)
 *   const result = await stealthRead('https://example.com');
 *   if (result.ok) console.log(result.text, result.links);
 *
 *   // Batch (reuses one session for all pages)
 *   const results = await stealthReadBatch(['url1', 'url2'], { maxPerBatch: 50 });
 *
 * Escalation chain:
 *   1. Patchright headless (default)
 *   2. Patchright headless + HTTP/1.1 fallback (if HTTP/2 error)
 *   3. Patchright headed via Ego Lite (if headless is blocked/captcha unsolved)
 *      → Only when opts.allowHeaded is true
 */

import { createSession, stealthFetch } from './stealth-fetch.mjs';
import { chromium } from 'patchright';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { preflightContext } from './obstacle-resolver.mjs';

const EGO_LITE_PATH = '/Applications/Ego Lite.app/Contents/MacOS/Chromium';

/**
 * Convert stealth-fetch result to pipeline-compatible format.
 */
function toPipelineFormat(result) {
  if (!result || result.error) {
    return {
      ok: false,
      http: result?.status || 0,
      error: result?.error || 'stealth-fetch failed',
      text: '',
      title: '',
      markdown: '',
      links: (result?.links || []).map(l => ({ url: l.href, text: l.text })),
      images: [],
      meta: { statusCode: result?.status || null, via: result?.via || 'stealth-error' },
    };
  }

  return {
    ok: (result.text?.length || 0) > 80,
    http: result.status || 200,
    error: null,
    text: result.text || '',
    title: result.title || '',
    markdown: result.text || '', // stealth-fetch returns plaintext; pipeline uses mdText() on markdown
    links: (result.links || []).map(l => ({ url: l.href, text: l.text })),
    images: [],
    finalUrl: result.finalUrl || result.url || null,
    ...(result.html ? { html: result.html } : {}),
    meta: {
      statusCode: result.status,
      via: result.via,
      finalUrl: result.finalUrl || result.url || null,
      fullLength: result.fullLength ?? (result.text?.length || 0),
      truncated: !!result.truncated,
      linksTotal: result.linksTotal ?? (result.links?.length || 0),
      linksTruncated: !!result.linksTruncated,
      shadowChars: result.shadowChars || 0,
      captcha: result.captcha,
      obstacles: result.obstacles,
      creditsUsed: 0,
    },
  };
}

/**
 * Read a single URL through the stealth-fetch pipeline.
 * Returns pipeline-compatible { ok, http, text, title, links, meta }.
 */
export async function stealthRead(url, opts = {}) {
  const { context, cleanup } = await createSession({
    visible: false,
    ...opts,
  });

  try {
    const result = await stealthFetch(context, url, {
      timeout: opts.timeout || 30000,
      waitAfterLoad: opts.waitAfterLoad || 5000,
      captchaApiKey: opts.captchaApiKey || null,
      maxChars: opts.maxChars, maxLinks: opts.maxLinks, includeHtml: !!opts.includeHtml, blockResources: opts.blockResources, settleMs: opts.settleMs,
    });

    const formatted = toPipelineFormat(result);

    // Escalation: if headless failed and headed is allowed, try Ego Lite
    if (!formatted.ok && opts.allowHeaded) {
      console.error(`[stealth-bridge] Headless failed for ${url}, trying headed via Ego Lite...`);
      await cleanup();
      return await stealthReadHeaded(url, opts);
    }

    return formatted;
  } finally {
    await cleanup();
  }
}

/**
 * Read a URL in headed mode via Ego Lite.
 * This is the escalation path when headless fails.
 */
async function stealthReadHeaded(url, opts = {}) {
  const profileDir = await mkdtemp(path.join(tmpdir(), 'avere-headed-'));

  // Check if Ego Lite is available
  let execPath = EGO_LITE_PATH;
  try {
    const { statSync } = await import('node:fs');
    statSync(execPath);
  } catch {
    console.error('[stealth-bridge] Ego Lite not found, falling back to system Chrome');
    execPath = undefined; // let Patchright use its bundled Chromium in headed mode
  }

  const launchOpts = {
    headless: false,
    viewport: { width: 1440, height: 900 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-translate',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  };

  if (execPath) {
    launchOpts.executablePath = execPath;
  }

  const context = await chromium.launchPersistentContext(profileDir, launchOpts);
  await preflightContext(context);

  try {
    const result = await stealthFetch(context, url, {
      timeout: opts.timeout || 45000,
      waitAfterLoad: opts.waitAfterLoad || 7000,
      captchaApiKey: opts.captchaApiKey || null,
      maxChars: opts.maxChars, maxLinks: opts.maxLinks, includeHtml: !!opts.includeHtml, blockResources: opts.blockResources, settleMs: opts.settleMs,
    });

    const formatted = toPipelineFormat(result);
    formatted.meta.via = (formatted.meta.via || 'stealth') + '+headed';
    return formatted;
  } catch (err) {
    return {
      ok: false,
      http: 0,
      error: `headed fetch failed: ${err.message}`,
      text: '',
      title: '',
      markdown: '',
      links: [],
      images: [],
      meta: { via: 'stealth+headed-error' },
    };
  } finally {
    try { await context.close(); } catch {}
    try { await rm(profileDir, { recursive: true, force: true }); } catch {}
  }
}

const hostKey = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return String(u); } };
async function hostPause(lastByHost, url, minDelay, maxDelay) {
  const last = lastByHost.get(hostKey(url));
  if (last) {
    const gap = minDelay + Math.random() * (maxDelay - minDelay) - (Date.now() - last);
    if (gap > 0) await new Promise(r => setTimeout(r, gap));
  }
  lastByHost.set(hostKey(url), Date.now());
}

/**
 * One browser for many reads: { read(url, opts) → pipeline result, close() }. stealthRead() launches and
 * deletes a whole Chromium per URL; a run that reads dozens of pages should open one with this and close it
 * at the end. Same pipeline format as stealthRead; the pause between two reads of the same site is 2-8 s
 * (minDelayMs / maxDelayMs), none between different sites. A browser that died is reopened once.
 */
export function createStealthReader(base = {}) {
  const minDelay = base.minDelayMs || 2000;
  const maxDelay = base.maxDelayMs || 8000;
  const lastByHost = new Map();
  let session = null;
  const fetchOpts = (o) => ({
    timeout: o.timeout || 30000,
    waitAfterLoad: o.waitAfterLoad || 5000,
    captchaApiKey: o.captchaApiKey || null,
    maxChars: o.maxChars, maxLinks: o.maxLinks, includeHtml: !!o.includeHtml, blockResources: o.blockResources, settleMs: o.settleMs,
  });
  async function read(url, opts = {}) {
    const o = { ...base, ...opts };
    await hostPause(lastByHost, url, minDelay, maxDelay);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!session) session = await createSession({ visible: false, ...base });
      const result = await stealthFetch(session.context, url, fetchOpts(o));
      if (result?.error && /has been closed|Target closed|browser has disconnected/i.test(result.error) && attempt === 0) {
        try { await session.cleanup(); } catch {}
        session = null;
        continue;
      }
      return toPipelineFormat(result);
    }
  }
  async function close() {
    if (session) { try { await session.cleanup(); } catch {} session = null; }
  }
  return { read, close };
}

/**
 * Read multiple URLs through stealth-fetch with jitter.
 * Reuses one browser session for the whole batch.
 * Returns Map<url, pipelineResult>.
 */
export async function stealthReadBatch(urls, opts = {}) {
  const maxPerBatch = opts.maxPerBatch || 50;
  const minDelay = opts.minDelayMs || 2000;
  const maxDelay = opts.maxDelayMs || 8000;

  const { context, cleanup } = await createSession({ visible: false });
  const results = new Map();

  // the pause is per site (2-8 s before the same site again); different restaurants need none
  const lastByHost = new Map();
  try {
    for (const url of urls.slice(0, maxPerBatch)) {
      await hostPause(lastByHost, url, minDelay, maxDelay);
      const result = await stealthFetch(context, url, {
        timeout: opts.timeout || 30000,
        waitAfterLoad: opts.waitAfterLoad || 5000,
        captchaApiKey: opts.captchaApiKey || null,
      maxChars: opts.maxChars, maxLinks: opts.maxLinks, includeHtml: !!opts.includeHtml, blockResources: opts.blockResources, settleMs: opts.settleMs,
      });

      const formatted = toPipelineFormat(result);
      results.set(url, formatted);

      console.error(`[stealth-bridge] ${formatted.ok ? 'OK' : 'FAIL'} ${url} (${formatted.text.length} chars, via:${formatted.meta.via})`);

    }

    // Escalation: retry failures in headed mode if allowed
    if (opts.allowHeaded) {
      const failed = [...results.entries()].filter(([, r]) => !r.ok);
      if (failed.length > 0) {
        console.error(`[stealth-bridge] ${failed.length} pages failed headless, retrying headed...`);
        for (const [url] of failed) {
          const headed = await stealthReadHeaded(url, opts);
          if (headed.ok) {
            results.set(url, headed);
            console.error(`[stealth-bridge] Headed recovered ${url} (${headed.text.length} chars)`);
          }
          if (failed.indexOf([url]) < failed.length - 1) {
            await new Promise(r => setTimeout(r, minDelay + Math.random() * (maxDelay - minDelay)));
          }
        }
      }
    }
  } finally {
    await cleanup();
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
