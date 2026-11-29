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
    accept: '.truste-consent-button, #truste-consent-button, .call, a.call',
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

  for (const [key, config] of Object.entries(COOKIE_CONSENT_SELECTORS)) {
    const hasBanner = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el && el.offsetHeight > 0;
    }, config.banner);

    if (!hasBanner) continue;

    result.detected = true;
    result.vendor = config.name;

    // Try vendor-specific accept button first
    if (config.accept) {
      try {
        const btn = page.locator(config.accept).first();
        if (await btn.isVisible({ timeout: 1000 })) {
          await btn.click();
          await page.waitForTimeout(500);
          result.resolved = true;
          return result;
        }
      } catch {}
    }

    // Fall through to generic text-matching accept button
    break;
  }

  // Generic text-match: find any visible button with accept/agree/consent text
  if (result.detected || !(result.detected)) {
    const clicked = await page.evaluate(() => {
      const acceptPatterns = [
        /accept\s*(all|cookies)?/i,
        /agree/i,
        /allow\s*(all|cookies)?/i,
        /consent/i,
        /got\s*it/i,
        /i\s*understand/i,
        /ok(ay)?/i,
        /continue/i,
        /dismiss/i,
        /close/i,
      ];

      const candidates = [
        ...document.querySelectorAll('button'),
        ...document.querySelectorAll('a[role="button"]'),
        ...document.querySelectorAll('[class*="cookie"] a'),
        ...document.querySelectorAll('[class*="consent"] a'),
        ...document.querySelectorAll('[class*="gdpr"] a'),
      ];

      for (const el of candidates) {
        if (el.offsetHeight === 0) continue;
        const text = (el.innerText || el.textContent || '').trim();
        if (text.length > 50) continue; // skip paragraph-length elements
        for (const pat of acceptPatterns) {
          if (pat.test(text)) {
            el.click();
            return text;
          }
        }
      }
      return null;
    });

    if (clicked) {
      result.detected = true;
      result.resolved = true;
      result.vendor = result.vendor || 'generic';
      await page.waitForTimeout(500);
    }
  }

  return result;
}

// ─── Age Verification Gates ─────────────────────────────────────────

async function resolveAgeGate(page) {
  const result = { type: 'age-gate', detected: false, resolved: false, method: null };

  const detected = await page.evaluate(() => {
    const body = document.body?.innerText || '';
    const html = document.documentElement?.innerHTML || '';

    const agePatterns = [
      /are\s*you\s*(21|18)\s*(\+|or\s*older|years)/i,
      /verify\s*(your\s*)?age/i,
      /age\s*verification/i,
      /must\s*be\s*(21|18)\s*(\+|or\s*older)/i,
      /legal\s*drinking\s*age/i,
      /enter\s*your\s*(birth|date\s*of\s*birth|birthday|dob)/i,
      /confirm\s*(you\s*are|your\s*age)/i,
    ];

    for (const pat of agePatterns) {
      if (pat.test(body) || pat.test(html)) return true;
    }

    // Check for age-gate specific elements
    if (document.querySelector('[class*="age-gate"], [class*="agegate"], [id*="age-gate"], [id*="agegate"], [class*="age-verification"], [id*="age-verification"]')) {
      return true;
    }

    return false;
  });

  if (!detected) return result;
  result.detected = true;

  // Strategy 1: Click "Yes" / "I am 21+" / "Enter" button
  const clickedYes = await page.evaluate(() => {
    const yesPatterns = [
      /^yes$/i,
      /^yes[,!.\s]/i,
      /i\s*am\s*(21|18)/i,
      /i('m|\s*am)\s*(of\s*)?legal/i,
      /enter\s*(site)?$/i,
      /^enter$/i,
      /^confirm$/i,
      /^submit$/i,
      /^continue$/i,
      /^proceed$/i,
    ];

    const candidates = [
      ...document.querySelectorAll('button'),
      ...document.querySelectorAll('a[role="button"]'),
      ...document.querySelectorAll('input[type="submit"]'),
      ...document.querySelectorAll('input[type="button"]'),
      ...document.querySelectorAll('[class*="age"] a'),
      ...document.querySelectorAll('[class*="age"] button'),
    ];

    for (const el of candidates) {
      if (el.offsetHeight === 0) continue;
      const text = (el.innerText || el.value || el.textContent || '').trim();
      for (const pat of yesPatterns) {
        if (pat.test(text)) {
          el.click();
          return { method: 'click-yes', text };
        }
      }
    }
    return null;
  });

  if (clickedYes) {
    result.resolved = true;
    result.method = clickedYes.method;
    await page.waitForTimeout(1500);
    return result;
  }

  // Strategy 2: Fill in a birthdate (set to 1990-01-15 — safely over 21)
  const filledDate = await page.evaluate(() => {
    // Look for date inputs
    const monthInput = document.querySelector('select[name*="month"], input[name*="month"], [id*="month"]');
    const dayInput = document.querySelector('select[name*="day"], input[name*="day"], [id*="day"]');
    const yearInput = document.querySelector('select[name*="year"], input[name*="year"], [id*="year"]');

    if (yearInput) {
      // Set year to 1990
      if (yearInput.tagName === 'SELECT') {
        const opt = [...yearInput.options].find(o => o.value === '1990' || o.text === '1990');
        if (opt) { yearInput.value = opt.value; yearInput.dispatchEvent(new Event('change', { bubbles: true })); }
      } else {
        yearInput.value = '1990';
        yearInput.dispatchEvent(new Event('input', { bubbles: true }));
      }

      if (monthInput) {
        if (monthInput.tagName === 'SELECT') {
          const opt = [...monthInput.options].find(o => o.value === '1' || o.value === '01' || o.text === 'January' || o.text === 'Jan');
          if (opt) { monthInput.value = opt.value; monthInput.dispatchEvent(new Event('change', { bubbles: true })); }
        } else {
          monthInput.value = '01';
          monthInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }

      if (dayInput) {
        if (dayInput.tagName === 'SELECT') {
          const opt = [...dayInput.options].find(o => o.value === '15' || o.text === '15');
          if (opt) { dayInput.value = opt.value; dayInput.dispatchEvent(new Event('change', { bubbles: true })); }
        } else {
          dayInput.value = '15';
          dayInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }

      return true;
    }

    // Single date input (HTML5 date picker)
    const dateInput = document.querySelector('input[type="date"]');
    if (dateInput) {
      dateInput.value = '1990-01-15';
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }

    return false;
  });

  if (filledDate) {
    // Now click submit
    await page.evaluate(() => {
      const submit = document.querySelector('[class*="age"] button[type="submit"], [class*="age"] input[type="submit"], [id*="age"] button[type="submit"], form button[type="submit"], form input[type="submit"]');
      if (submit) submit.click();
    });
    result.resolved = true;
    result.method = 'fill-birthdate';
    await page.waitForTimeout(1500);
  }

  return result;
}

// ─── Newsletter / Email Popups ──────────────────────────────────────

async function resolveNewsletterPopup(page) {
  const result = { type: 'newsletter-popup', detected: false, resolved: false };

  const resolved = await page.evaluate(() => {
    // Detect modal/overlay patterns with email signup
    const overlays = document.querySelectorAll(
      '[class*="modal"], [class*="popup"], [class*="overlay"], [class*="lightbox"], [role="dialog"], [aria-modal="true"]'
    );

    for (const overlay of overlays) {
      if (overlay.offsetHeight === 0) continue;

      const text = overlay.innerText || '';
      const hasEmailAsk = /newsletter|subscribe|sign\s*up|email|inbox|updates|join\s*(our|the)\s*(list|community|club)/i.test(text);
      const hasEmailInput = overlay.querySelector('input[type="email"], input[name*="email"]');

      if (!hasEmailAsk && !hasEmailInput) continue;

      // Found a newsletter popup — try to close it
      const closeSelectors = [
        // Close button patterns
        'button[class*="close"]',
        '[class*="close"] button',
        'button[aria-label*="close" i]',
        'button[aria-label*="dismiss" i]',
        '[class*="close-btn"]',
        '[class*="dismiss"]',
        '.modal-close',
        'button.close',
        // X button (icon-based)
        'button svg', // often an X icon
        '[class*="icon-close"]',
      ];

      for (const sel of closeSelectors) {
        const btn = overlay.querySelector(sel);
        if (btn && btn.offsetHeight > 0) {
          btn.click();
          return 'close-button';
        }
      }

      // Try clicking "No thanks" type buttons
      const buttons = overlay.querySelectorAll('button, a');
      for (const btn of buttons) {
        const btnText = (btn.innerText || '').trim().toLowerCase();
        if (/no\s*thanks|not\s*now|maybe\s*later|skip|dismiss|close|no,?\s*i/i.test(btnText)) {
          btn.click();
          return 'no-thanks';
        }
      }

      // Last resort: click the overlay backdrop
      const backdrop = document.querySelector('.modal-backdrop, [class*="overlay-bg"], [class*="backdrop"]');
      if (backdrop) {
        backdrop.click();
        return 'backdrop-click';
      }

      return 'detected-but-unresolved';
    }

    return null;
  });

  if (resolved) {
    result.detected = true;
    result.resolved = resolved !== 'detected-but-unresolved';
    await page.waitForTimeout(500);
  }

  return result;
}

// ─── Generic Overlay / Interstitial Dismisser ───────────────────────
// Catches: app download banners, "continue to site" interstitials,
// survey prompts, chat widgets blocking content, etc.

async function resolveGenericOverlay(page) {
  const result = { type: 'overlay', detected: false, resolved: false, what: null };

  const resolved = await page.evaluate(() => {
    // Find elements covering the viewport
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    // Check for fixed/sticky overlays covering significant screen area
    const allElements = document.querySelectorAll('*');
    const overlays = [];

    for (const el of allElements) {
      const style = getComputedStyle(el);
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;
      if (style.display === 'none' || style.visibility === 'hidden') continue;

      const rect = el.getBoundingClientRect();
      const area = rect.width * rect.height;
      const viewportArea = viewportW * viewportH;

      // Overlay covers >30% of viewport
      if (area > viewportArea * 0.3) {
        overlays.push(el);
      }
    }

    if (overlays.length === 0) return null;

    for (const overlay of overlays) {
      const text = (overlay.innerText || '').toLowerCase();

      // Skip if it looks like actual site content (nav, header, footer)
      if (overlay.tagName === 'NAV' || overlay.tagName === 'HEADER') continue;
      if (overlay.classList.contains('nav') || overlay.classList.contains('header')) continue;

      // Look for dismiss patterns
      const dismissPatterns = [
        /continue\s*(to\s*(site|reading|browsing))?/i,
        /no\s*thanks/i,
        /not\s*now/i,
        /maybe\s*later/i,
        /skip/i,
        /dismiss/i,
        /close/i,
        /got\s*it/i,
        /×|✕|✖/,  // × symbols
      ];

      const buttons = overlay.querySelectorAll('button, a, [role="button"]');
      for (const btn of buttons) {
        const btnText = (btn.innerText || btn.textContent || '').trim();
        if (btnText.length > 50) continue;

        for (const pat of dismissPatterns) {
          if (pat.test(btnText)) {
            btn.click();
            return btnText;
          }
        }
      }

      // Try close buttons by aria-label
      const closeBtn = overlay.querySelector('[aria-label*="close" i], [aria-label*="dismiss" i]');
      if (closeBtn) {
        closeBtn.click();
        return 'aria-close';
      }
    }

    return null;
  });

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

  const detected = await page.evaluate(() => {
    const body = document.body?.innerText || '';
    const title = document.title || '';

    // Cloudflare Waiting Room
    if (/waiting\s*room/i.test(title) || /you\s*are\s*(now\s*)?in\s*(a\s*)?queue/i.test(body)) return 'cloudflare';

    // Queue-it
    if (document.querySelector('[class*="queue-it"], [id*="queue-it"]') || /your\s*estimated\s*wait/i.test(body)) return 'queue-it';

    // Generic queue/waiting page
    if (/please\s*wait/i.test(title) && /queue|position|line/i.test(body)) return 'generic';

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

async function blockGeolocationPrompt(context) {
  // Grant geolocation permission with a Dallas, TX coordinate
  // so the page doesn't show a blocking prompt
  try {
    await context.grantPermissions(['geolocation'], { origin: undefined });
    await context.setGeolocation({ latitude: 32.7767, longitude: -96.7970 });
    return { type: 'geolocation', preempted: true };
  } catch {
    return { type: 'geolocation', preempted: false };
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

  // 5. Waiting rooms (Cloudflare, Queue-it)
  const waitingRoom = await resolveWaitingRoom(page);
  if (waitingRoom.detected) obstacles.push(waitingRoom);

  // 6. Generic overlays (catch-all, run last)
  const overlay = await resolveGenericOverlay(page);
  if (overlay.detected) obstacles.push(overlay);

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
export async function preflightContext(context) {
  const results = [];

  const geo = await blockGeolocationPrompt(context);
  results.push(geo);

  // Dismiss browser permission dialogs automatically
  try {
    context.on('dialog', async dialog => {
      const type = dialog.type();
      if (type === 'alert' || type === 'confirm') {
        await dialog.accept();
      }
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
