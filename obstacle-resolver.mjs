/**
 * Obstacle Resolver — handles captcha-adjacent content blockers.
 *
 * Companion to captcha-solver.mjs. Runs after page load and clears
 * overlays, consent banners, age gates, popups, and other obstacles
 * that block content extraction.
 *
 * Each resolver: detect → resolve → verify.
 * All resolvers run in sequence; each logs what it found and did.
 */


// ─── Safe click rules ────────────────────────────────────────────────
// Every click below must pass these. A click is allowed only
//  - inside a real blocker (a vendor banner, a dialog/modal, or a fixed/sticky layer), never anywhere on the page;
//  - on a whole-text match ("Accept all"), never a fragment ("ok" is inside "Book");
//  - on a control that cannot send a form with fields to fill in, and cannot leave the page
//    (age gates may follow a same-site link that is not a booking/order/cart page).
const SAFE = String.raw`
  const vis = (e) => { const r = e.getBoundingClientRect(), c = getComputedStyle(e); return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && c.display !== 'none' && Number(c.opacity) !== 0; };
  const layered = (e) => { for (let n = e; n && n !== document.body; n = n.parentElement) { const p = getComputedStyle(n).position; if (p === 'fixed' || p === 'sticky') return true; } return false; };
  const siteChrome = (e) => !!e.closest('nav, header, footer, main') || e.matches('body, html') || /(^|[\s_-])(nav|navbar|header|menu)([\s_-]|$)/i.test((e.className && e.className.baseVal === undefined ? e.className : '') + ' ' + e.id);
  const DIALOG = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
  const blocker = (e) => vis(e) && !e.matches('body, html') && (e.matches(DIALOG) || (layered(e) && !siteChrome(e)));
  const label = (e) => (e.innerText || e.value || '').replace(/\s+/g, ' ').trim();
  const fillable = (f) => !!f && [...f.querySelectorAll('input, textarea, select')].some((i) => i.tagName === 'TEXTAREA' || /^(text|email|tel|password|number|search|url)$/.test(i.type));
  const DANGER = /book|reserv|order|cart|checkout|buy|pay|delivery|pickup|gift|subscribe|sign\s*-?up|login|log\s*in|contact|submit|send|confirm/i;
  const safe = (e, { sameSite = false } = {}) => {
    if (!vis(e) || e.disabled || DANGER.test(label(e))) return false;
    const form = e.form || e.closest('form');
    if (fillable(form)) { if (!(e.tagName === 'BUTTON' && e.getAttribute('type') === 'button')) return false; }
    const a = e.closest('a[href]');
    if (a) {
      const h = a.getAttribute('href').trim();
      if (h && !h.startsWith('#') && !/^javascript:/i.test(h)) {
        if (!sameSite || a.target === '_blank') return false;
        let u; try { u = new URL(h, location.href); } catch { return false; }
        if (u.origin !== location.origin || DANGER.test(u.pathname)) return false;
      }
    }
    return true;
  };
  const CONTROLS = 'button, a, [role="button"], input[type="button"], input[type="submit"]';
  const pick = (box, re, o) => [...box.querySelectorAll(CONTROLS)].find((e) => re.test(label(e)) && safe(e, o));
`;

// ─── Cookie Consent / GDPR Banners ──────────────────────────────────

const COOKIE_CONSENT_SELECTORS = {
  // OneTrust (most common enterprise consent platform)
  oneTrust: {
    banner: '#onetrust-banner-sdk, .onetrust-pc-dark-filter',
    accept: '#onetrust-accept-btn-handler, .onetrust-close-btn-handler',
    name: 'OneTrust',
  },
  // CookieBot
  cookieBot: {
    banner: '#CybotCookiebotDialog, #CybotCookiebotDialogBody',
    accept: '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll, #CybotCookiebotDialogBodyButtonAccept, a#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
    name: 'CookieBot',
  },
  // TrustArc / TrustE
  trustArc: {
    banner: '.truste_box_overlay, #truste-consent-track, .truste_overlay',
    accept: '.truste-consent-button, #truste-consent-button',
    name: 'TrustArc',
  },
  // Quantcast Choice
  quantcast: {
    banner: '.qc-cmp2-container, #qcCmpUi',
    accept: 'button[mode="primary"].qc-cmp2-summary-buttons, .qc-cmp2-summary-buttons button:first-child',
    name: 'Quantcast',
  },
  // Civic Cookie Control
  civic: {
    banner: '#ccc, .ccc-notify, #civic-cookie-control',
    accept: '.ccc-notify-button, .ccc-accept, #ccc-notify-accept',
    name: 'Civic',
  },
  // Osano
  osano: {
    banner: '.osano-cm-window',
    accept: '.osano-cm-accept-all, .osano-cm-button--type_accept',
    name: 'Osano',
  },
  // Complianz
  complianz: {
    banner: '.cmplz-cookiebanner, #cmplz-cookiebanner-container',
    accept: '.cmplz-btn.cmplz-accept, .cmplz-accept-marketing',
    name: 'Complianz',
  },
  // Generic patterns (catch-all for custom implementations)
  generic: {
    banner: '[class*="cookie-banner"], [class*="cookie-consent"], [class*="cookie-notice"], [id*="cookie-banner"], [id*="cookie-consent"], [id*="cookie-notice"], [class*="gdpr"], [id*="gdpr"], [class*="consent-banner"], [id*="consent-banner"], [class*="cc-banner"], .cc-window',
    accept: null, // resolved by text matching below
    name: 'Generic cookie banner',
  },
};

async function resolveCookieConsent(page) {
  const result = { type: 'cookie-consent', detected: false, resolved: false, vendor: null };

  const clicked = await page.evaluate(`(() => { ${SAFE}
    const vendors = ${JSON.stringify(Object.values(COOKIE_CONSENT_SELECTORS))};
    const ACCEPT = /^(accept|accept all|accept( all)? cookies|accept (and|&) (close|continue)|allow|allow all|allow( all)? cookies|i accept|i agree|agree|agree (and|&) (close|continue)|got it!?|i understand|ok|okay|ok,? got it)[.!]?$/i;
    for (const v of vendors) {
      for (const box of document.querySelectorAll(v.banner)) {
        if (!vis(box) || box.matches('body, html')) continue;
        if (v.accept) { const b = [...box.querySelectorAll(v.accept)].find((e) => safe(e)); if (b) { b.click(); return { vendor: v.name, text: label(b) }; } }
        if (/cookie|privacy|consent|tracking/i.test(box.innerText || '')) { const b = pick(box, ACCEPT); if (b) { b.click(); return { vendor: v.name, text: label(b) }; } }
      }
    }
    // Any other layer that itself talks about cookies.
    for (const box of document.querySelectorAll('div, section, aside, ' + DIALOG)) {
      const t = box.innerText || '';
      if (t.length > 2500 || !/cookie/i.test(t) || !blocker(box)) continue;
      const b = pick(box, ACCEPT);
      if (b) { b.click(); return { vendor: 'generic', text: label(b) }; }
    }
    return null;
  })()`);

  if (clicked) {
    result.detected = true; result.resolved = true; result.vendor = clicked.vendor; result.text = clicked.text;
    await page.waitForTimeout(500);
  }

  return result;
}

// ─── Age Verification Gates ─────────────────────────────────────────

async function resolveAgeGate(page) {
  const result = { type: 'age-gate', detected: false, resolved: false, method: null };

  const r = await page.evaluate(`(() => { ${SAFE}
    const AGE = /are\\s*you\\s*(at\\s*least\\s*|over\\s*)?(21|18)|verify\\s*(your\\s*)?age|age\\s*verification|(must|have\\s*to)\\s*be\\s*(at\\s*least\\s*)?(21|18)|legal\\s*drinking\\s*age|(date\\s*of\\s*birth|birth\\s*date|birthday)|confirm\\s*your\\s*age/i;
    const YES = /^(yes|yes,? (i am|i'm)( (over|at least))?( (18|21))?( ?\\+| or older| or over)?|i am (over |at least )?(18|21)( ?\\+| or older| or over| years old)?|i'm (over |at least )?(18|21)( ?\\+| or older| or over)?|(i am|i'm) of legal (drinking )?age|yes,? enter|enter|enter site|enter the site|(18|21)\\+)[.!]?$/i;
    // The gate is a blocking layer, or a named age-gate element; a bar's "21 or older" note in the page is not one.
    const boxes = [...document.querySelectorAll('[class*="age-gate"], [class*="agegate"], [class*="age-verification"], [id*="age-gate"], [id*="agegate"], [id*="age-verification"], div, section, aside, ' + DIALOG)]
      .filter((e) => { const t = e.innerText || ''; return t.length < 1500 && AGE.test(t) && !e.matches('body, html') && (blocker(e) || (vis(e) && /age-?(gate|verification)/i.test(e.className + ' ' + e.id))); });
    for (const box of boxes) {
      const b = pick(box, YES, { sameSite: true });
      if (b) { b.click(); return { method: 'click-yes', text: label(b) }; }
      const q = (n) => box.querySelector('select[name*="' + n + '"], input[name*="' + n + '"], select[id*="' + n + '"], input[id*="' + n + '"]');
      const set = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      const opt = (el, vals) => { if (el.tagName !== 'SELECT') return set(el, vals[0]); const o = [...el.options].find((x) => vals.includes(x.value) || vals.includes(x.text)); if (o) set(el, o.value); };
      const y = q('year'), m = q('month'), d = q('day'), dt = box.querySelector('input[type="date"]');
      if (!y && !dt) continue;
      // Never a form that also asks for anything but the birth date.
      const form = (y || dt).form;
      const extra = form && [...form.querySelectorAll('input, textarea')].some((i) => i !== y && i !== m && i !== d && i !== dt && (i.tagName === 'TEXTAREA' || /^(text|email|tel|password|number|search|url)$/.test(i.type)));
      if (extra) continue;
      if (y) { opt(y, ['1990']); if (m) opt(m, ['01', '1', 'January', 'Jan']); if (d) opt(d, ['15']); } else set(dt, '1990-01-15');
      const go = [...box.querySelectorAll(CONTROLS)].find((e) => vis(e) && /^(enter|enter site|submit|verify|continue|confirm|go)$/i.test(label(e)) && !e.closest('a[href]:not([href^="#"])'));
      if (go) { go.click(); return { method: 'fill-birthdate', text: label(go) }; }
    }
    return boxes.length ? { method: null } : null;
  })()`);

  if (!r) return result;
  result.detected = true;
  if (r.method) { result.resolved = true; result.method = r.method; result.text = r.text; await page.waitForTimeout(1500); }
  return result;
}

// ─── Newsletter / Email Popups ──────────────────────────────────────

async function resolveNewsletterPopup(page) {
  const result = { type: 'newsletter-popup', detected: false, resolved: false };

  const resolved = await page.evaluate(`(() => { ${SAFE}
    const NO = /^(no,? thanks?|no,? thank you|not now|maybe later|dismiss|close|close (this )?(popup|window|dialog)|[×✕✖x])$/i;
    const boxes = [...document.querySelectorAll('[class*="modal"], [class*="popup"], [class*="lightbox"], ' + DIALOG)].filter((e) => blocker(e));
    for (const box of boxes) {
      const t = box.innerText || '';
      if (!/newsletter|subscribe|sign\\s*up|email|inbox|join\\s*(our|the)\\s*(list|community|club)/i.test(t) && !box.querySelector('input[type="email"]')) continue;
      const x = [...box.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find((e) => /^(close|dismiss)( (this )?(popup|dialog|modal|window))?$/i.test(e.getAttribute('aria-label').trim()) && safe(e))
        || pick(box, NO);
      if (x) { x.click(); return label(x) || 'close-button'; }
      return 'detected-but-unresolved';
    }
    return null;
  })()`);

  if (resolved) {
    result.detected = true;
    result.resolved = resolved !== 'detected-but-unresolved';
    if (result.resolved) result.text = resolved;
    await page.waitForTimeout(500);
  }

  return result;
}

// ─── Generic Overlay / Interstitial Dismisser ───────────────────────
// Catches: app download banners, "continue to site" interstitials,
// survey prompts, chat widgets blocking content, etc.

async function resolveGenericOverlay(page) {
  const result = { type: 'overlay', detected: false, resolved: false, what: null };

  const resolved = await page.evaluate(`(() => { ${SAFE}
    const OUT = /^(continue to (the )?(site|website)|no,? thanks?|not now|maybe later|dismiss|close|got it!?|[×✕✖])$/i;
    const big = innerWidth * innerHeight * 0.3;
    for (const box of document.querySelectorAll('body *')) {
      if (!blocker(box)) continue;
      const p = getComputedStyle(box).position; if (p !== 'fixed' && p !== 'sticky') continue;
      const r = box.getBoundingClientRect(); if (r.width * r.height <= big) continue;
      const b = pick(box, OUT) || [...box.querySelectorAll('button[aria-label], [role="button"][aria-label]')].find((e) => /^(close|dismiss)( (this )?(popup|dialog|modal|window))?$/i.test(e.getAttribute('aria-label').trim()) && safe(e));
      if (b) { b.click(); return label(b) || 'aria-close'; }
    }
    return null;
  })()`);

  if (resolved) {
    result.detected = true;
    result.resolved = true;
    result.what = resolved;
    await page.waitForTimeout(500);
  }

  return result;
}

// ─── Anti-Adblock Walls ─────────────────────────────────────────────

async function resolveAntiAdblock(page) {
  const result = { type: 'anti-adblock', detected: false, resolved: false };

  const detected = await page.evaluate(() => {
    const body = document.body?.innerText || '';
    const html = document.documentElement?.innerHTML || '';

    return /ad\s*block(er)?/i.test(body) && (
      /disable|turn\s*off|whitelist|allow\s*ads|please/i.test(body)
    );
  });

  if (!detected) return result;
  result.detected = true;

  // Strategy: remove the overlay and un-hide content
  const resolved = await page.evaluate(() => {
    // Remove the adblock warning overlay
    const overlays = document.querySelectorAll(
      '[class*="adblock"], [id*="adblock"], [class*="ad-block"], [id*="ad-block"]'
    );
    for (const el of overlays) {
      el.remove();
    }

    // Un-freeze body scroll
    document.body.style.overflow = '';
    document.documentElement.style.overflow = '';

    // Remove blur/opacity from main content
    const main = document.querySelector('main, #main, .main, article, .content, #content');
    if (main) {
      main.style.filter = '';
      main.style.opacity = '1';
      main.style.pointerEvents = '';
    }

    return overlays.length > 0;
  });

  if (resolved) {
    result.resolved = true;
    await page.waitForTimeout(300);
  }

  return result;
}

// ─── Rate Limit / 429 Handler ───────────────────────────────────────

async function checkRateLimit(response) {
  if (!response) return { type: 'rate-limit', detected: false };

  const status = response.status();
  if (status === 429 || status === 503) {
    const retryAfter = response.headers()['retry-after'];
    let waitSec = 30; // default backoff

    if (retryAfter) {
      const parsed = parseInt(retryAfter, 10);
      if (!isNaN(parsed)) waitSec = Math.min(parsed, 120);
    }

    return {
      type: 'rate-limit',
      detected: true,
      status,
      waitSeconds: waitSec,
      retryAfter: retryAfter || null,
    };
  }

  return { type: 'rate-limit', detected: false };
}

// ─── Cloudflare Waiting Room ────────────────────────────────────────

async function resolveWaitingRoom(page) {
  const result = { type: 'waiting-room', detected: false, resolved: false, waitedMs: 0 };

  // Neon plan 1.5: "your estimated wait" matched a restaurant's waitlist widget and stalled 60 s. A waiting room
  // is Queue-it's own markup or link, or a short page (under 2,500 characters) that says it is a queue.
  const detected = await page.evaluate(() => {
    const body = document.body?.innerText || '';
    const title = document.title || '';
    if (document.querySelector('[class*="queue-it"], [id*="queue-it"], a[href*="queue-it.net"]')) return 'queue-it';
    if (body.length < 2500 && (/waiting\s*room/i.test(title) || /you\s*are\s*(now\s*)?in\s*(a\s*)?(virtual\s*)?(queue|line)|position\s*in\s*(the\s*)?queue|queue-it/i.test(body))) return 'queue';
    return null;
  });

  if (!detected) return result;
  result.detected = true;

  // Wait up to 60 seconds, checking every 5 seconds
  const maxWait = 60000;
  let waited = 0;

  while (waited < maxWait) {
    await page.waitForTimeout(5000);
    waited += 5000;

    const stillWaiting = await page.evaluate(() => {
      const body = document.body?.innerText || '';
      const title = document.title || '';
      return /waiting\s*room|queue|please\s*wait/i.test(title + ' ' + body);
    });

    if (!stillWaiting) {
      result.resolved = true;
      result.waitedMs = waited;
      return result;
    }
  }

  result.waitedMs = waited;
  return result;
}

// ─── Location / Geolocation Permission Blocker ──────────────────────

// Neon plan 1.4 / owner D1 (27 Dec): no location is shared unless the caller passes one. A Dallas coordinate was
// granted to every site, so a chain that picks the nearest branch showed Houston, DC and Florida runs the Dallas
// branch's page. A page that asks now gets "denied" (no prompt, no hang).
async function blockGeolocationPrompt(context, opts = {}) {
  try {
    if (opts.geolocation) {
      await context.grantPermissions(['geolocation']);
      await context.setGeolocation(opts.geolocation);
      return { type: 'geolocation', preempted: true, mode: 'given' };
    }
    await context.clearPermissions();
    return { type: 'geolocation', preempted: false, mode: 'denied-default' };
  } catch {
    return { type: 'geolocation', preempted: false, mode: 'error' };
  }
}

// ─── Main Resolver Pipeline ─────────────────────────────────────────

/**
 * Run all obstacle resolvers on a page after load.
 * Returns { obstacles: [...], totalResolved, totalDetected }.
 *
 * Call this AFTER captcha handling, before content extraction.
 */
export async function resolveObstacles(page, opts = {}) {
  const obstacles = [];
  const startUrl = page.url();

  // 1. Cookie consent (most common, run first)
  const cookie = await resolveCookieConsent(page);
  if (cookie.detected) obstacles.push(cookie);

  // 2. Age verification
  const age = await resolveAgeGate(page);
  if (age.detected) obstacles.push(age);

  // 3. Newsletter popups (often appear after a delay)
  const newsletter = await resolveNewsletterPopup(page);
  if (newsletter.detected) obstacles.push(newsletter);

  // 4. Anti-adblock walls
  const adblock = await resolveAntiAdblock(page);
  if (adblock.detected) obstacles.push(adblock);

  // 5. Waiting rooms (Cloudflare, Queue-it); the second, after-scroll pass skips them
  if (!opts.skipWaitingRoom) {
    const waitingRoom = await resolveWaitingRoom(page);
    if (waitingRoom.detected) obstacles.push(waitingRoom);
  }

  // 6. Generic overlays (catch-all, run last)
  const overlay = await resolveGenericOverlay(page);
  if (overlay.detected) obstacles.push(overlay);

  // Belt and braces: if a click left the page, go back to the page that was asked for.
  // An age gate may move within the same site; nothing else may.
  const path = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u; } };
  const origin = (u) => { try { return new URL(u).origin; } catch { return u; } };
  if (/^https?:/.test(startUrl) && path(page.url()) !== path(startUrl) && !(age.resolved && origin(page.url()) === origin(startUrl))) {
    console.error(`[obstacles] a click left the page (${page.url()}), returning to ${startUrl}`);
    await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }

  const totalDetected = obstacles.length;
  const totalResolved = obstacles.filter(o => o.resolved).length;

  if (totalDetected > 0) {
    console.error(`[obstacles] ${totalDetected} detected, ${totalResolved} resolved: ${obstacles.map(o => `${o.type}(${o.resolved ? '✓' : '✗'})`).join(', ')}`);
  }

  return { obstacles, totalDetected, totalResolved };
}

/**
 * Pre-flight context setup: call before any page navigations.
 * Grants permissions, sets geolocation, etc.
 */
export async function preflightContext(context, opts = {}) {
  const results = [];

  const geo = await blockGeolocationPrompt(context, opts);
  results.push(geo);

  // Every dialog is answered, or the page hangs: alert / confirm / beforeunload accepted, a prompt dismissed
  try {
    context.on('dialog', async dialog => {
      try {
        if (dialog.type() === 'prompt') await dialog.dismiss();
        else await dialog.accept();
      } catch {}
    });
    results.push({ type: 'dialog-handler', installed: true });
  } catch {
    results.push({ type: 'dialog-handler', installed: false });
  }

  return results;
}

export {
  resolveCookieConsent,
  resolveAgeGate,
  resolveNewsletterPopup,
  resolveGenericOverlay,
  resolveAntiAdblock,
  checkRateLimit,
  resolveWaitingRoom,
  blockGeolocationPrompt,
};
