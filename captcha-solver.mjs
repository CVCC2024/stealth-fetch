/**
 * Captcha detection and solving for the stealth-fetch pipeline.
 *
 * Escalation chain:
 * 1. Detect captcha type (Turnstile, reCAPTCHA, hCaptcha, Cloudflare challenge)
 * 2. Auto-solve: wait for managed challenges, click checkboxes
 * 3. API solve: external solver for hard blocks (pluggable backend)
 *
 * Designed to slot into stealth-fetch.mjs's page lifecycle.
 */

const CAPTCHA_TYPES = {
  CLOUDFLARE_CHALLENGE: 'cloudflare-challenge',
  TURNSTILE: 'turnstile',
  RECAPTCHA_V2: 'recaptcha-v2',
  RECAPTCHA_V3: 'recaptcha-v3',
  HCAPTCHA: 'hcaptcha',
  NONE: null,
};

/**
 * Detect what captcha (if any) is on the page.
 * Returns { type, siteKey, pageUrl, details }.
 */
// A Cloudflare challenge on screen, by any of its markers. One predicate for detection and for "is it gone yet"
// (Neon plan 1.3: the solver checked three of the markers detection used, so a page found by cType or
// challenge-stage counted as solved after one second). The challenge-platform iframe alone is NOT a marker: an
// ordinary page with a Turnstile widget carries it too.
const CF_CHALLENGE_JS = () => {
  const title = document.title || '';
  if (title.includes('Just a moment')) return true;
  if (document.querySelector('#cf-challenge-running, .cf-browser-verification, #challenge-running, [id*="challenge-stage"]')) return true;
  return /cType:\s*'(?:non-interactive|managed|interactive)'/.test((document.documentElement?.innerHTML || '').slice(0, 300000));
};
// Cloudflare's "you have been blocked" page: nothing to solve, stop at once.
const CF_HARD_BLOCK_JS = () => {
  if (document.querySelector('#cf-error-details')) return true;
  const title = document.title || '';
  if (/Attention Required! \| Cloudflare/i.test(title)) return true;
  const t = document.body?.innerText || '';
  return t.length < 3000 && /Sorry, you have been blocked|Error 1020|You are unable to access/i.test(t);
};

export async function detectCaptcha(page, { status = null } = {}) {
  const found0 = await detectCaptchaType(page);
  if (!found0.type) return { ...found0, blocking: false };
  // Blocking or embedded (Neon plan 1.2). A Cloudflare challenge always blocks; an invisible reCAPTCHA v3 never
  // does. A Turnstile / reCAPTCHA v2 / hCaptcha widget blocks unless the page is readable around it: it sits in
  // an ordinary form (email, name, message) with 300+ characters outside the form, or the page has 600+
  // characters and 80+ words with no "verify you are human" wording. Any HTTP status of 400 or more blocks.
  let blocking = true;
  if (found0.type === 'recaptcha-v3') blocking = false;
  else if (found0.type !== 'cloudflare-challenge' && !((status || 0) >= 400)) {
    const ctx = await page.evaluate((type) => {
      const sel = type === 'turnstile' ? '.cf-turnstile, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]'
        : type === 'recaptcha-v2' ? '.g-recaptcha, iframe[src*="recaptcha/api2"]' : '.h-captcha, iframe[src*="hcaptcha.com"]';
      const w = document.querySelector(sel);
      const form = w ? w.closest('form') : null;
      const fields = form ? form.querySelectorAll('input[type="email"], textarea, input[name*="name" i], input[name*="email" i], input[name*="phone" i], input[name*="message" i], input[name*="subscribe" i]').length : 0;
      const body = document.body?.innerText || '';
      const outside = form ? body.replace(form.innerText || '', '') : body;
      const words = (body.match(/[A-Za-z]{2,}/g) || []).length;
      const gate = /just a moment|verify (?:you are|you're) (?:a )?human|security check|access denied|checking your browser|complete the (?:security )?check|security verification/i.test(`${document.title}\n${body.slice(0, 2000)}`);
      return { inForm: !!form && fields > 0, outsideLen: outside.trim().length, len: body.trim().length, words, gate };
    }, found0.type).catch(() => null);
    if (ctx && !ctx.gate && ((ctx.inForm && ctx.outsideLen >= 300) || (ctx.len >= 600 && ctx.words >= 80))) blocking = false;
  }
  return { ...found0, blocking };
}

async function detectCaptchaType(page) {
  const result = await page.evaluate(() => {
    const found = { type: null, siteKey: null, details: {} };

    // Cloudflare challenge page ("Just a moment...")
    const title = document.title || '';
    const cfChallenge =
      title.includes('Just a moment') ||
      document.querySelector('#cf-challenge-running') ||
      document.querySelector('.cf-browser-verification') ||
      document.querySelector('#challenge-running') ||
      document.querySelector('[id*="challenge-stage"]');
    if (cfChallenge) {
      found.type = 'cloudflare-challenge';
      found.details.title = title;
      return found;
    }
    // A Cloudflare interstitial names its kind in the page script (cType: 'managed' / 'interactive' /
    // 'non-interactive'), whatever its title or markup (Scrapling's _detect_cloudflare). A Turnstile widget
    // embedded in an ordinary page (a contact form) is not this: the page itself is readable.
    const cType = (document.documentElement?.innerHTML || '').match(/cType:\s*'(non-interactive|managed|interactive)'/);
    if (cType) {
      found.type = 'cloudflare-challenge';
      found.details.title = title;
      found.details.cType = cType[1];
      return found;
    }

    // Cloudflare Turnstile
    const turnstileFrame = document.querySelector(
      'iframe[src*="challenges.cloudflare.com/turnstile"]'
    );
    const turnstileDiv = document.querySelector(
      '[data-sitekey].cf-turnstile, .cf-turnstile[data-sitekey]'
    );
    const turnstileInput = document.querySelector(
      'input[name="cf-turnstile-response"]'
    );
    if (turnstileFrame || turnstileDiv || turnstileInput) {
      found.type = 'turnstile';
      if (turnstileDiv) {
        found.siteKey = turnstileDiv.getAttribute('data-sitekey');
      }
      return found;
    }

    // reCAPTCHA v2 (visible checkbox)
    const recaptchaV2 =
      document.querySelector('.g-recaptcha[data-sitekey]') ||
      document.querySelector('iframe[src*="google.com/recaptcha/api2"]') ||
      document.querySelector('iframe[src*="recaptcha/api2/anchor"]');
    if (recaptchaV2) {
      found.type = 'recaptcha-v2';
      const el = document.querySelector('.g-recaptcha[data-sitekey]');
      if (el) found.siteKey = el.getAttribute('data-sitekey');
      return found;
    }

    // reCAPTCHA v3 (invisible, score-based)
    const recaptchaV3Script = document.querySelector(
      'script[src*="google.com/recaptcha/api.js?render="]'
    );
    const recaptchaV3Badge = document.querySelector('.grecaptcha-badge');
    if (recaptchaV3Script || recaptchaV3Badge) {
      found.type = 'recaptcha-v3';
      if (recaptchaV3Script) {
        const src = recaptchaV3Script.getAttribute('src') || '';
        const match = src.match(/render=([^&]+)/);
        if (match) found.siteKey = match[1];
      }
      return found;
    }

    // hCaptcha
    const hcaptcha =
      document.querySelector('.h-captcha[data-sitekey]') ||
      document.querySelector('iframe[src*="hcaptcha.com"]');
    if (hcaptcha) {
      found.type = 'hcaptcha';
      const el = document.querySelector('.h-captcha[data-sitekey]');
      if (el) found.siteKey = el.getAttribute('data-sitekey');
      return found;
    }

    return found;
  });

  return {
    type: result.type,
    siteKey: result.siteKey,
    pageUrl: page.url(),
    details: result.details || {},
  };
}

/**
 * A firewall page that no click will pass (Neon plan 1.7): Cloudflare's block page, PerimeterX, DataDome,
 * Akamai, Imperva, AWS WAF, Wordfence, Sucuri, ModSecurity. Returns { vendor, solvable: false, reason } or null.
 * Text templates count only on a short page (under 3,000 characters), so a real menu page whose footer says
 * "protected by Wordfence" is never a wall; a vendor's own block element or header counts at any length, the
 * headers only with a refusing status.
 */
export async function detectWall(page, response, pg = {}) {
  let status = null, h = {};
  try { status = response ? response.status() : null; h = response ? response.headers() : {}; } catch {}
  const text = String(pg.text || ''), t = `${pg.title || ''}\n${text}`, short = text.length < 3000, refused = (status || 0) >= 400;
  const dom = await page.evaluate(() => {
    const html = (document.documentElement?.innerHTML || '').slice(0, 300000);
    return { px: !!document.querySelector('#px-captcha'), cfErr: !!document.querySelector('#cf-error-details'),
      dd: !!document.querySelector('iframe[src*="captcha-delivery.com"], script[src*="captcha-delivery.com"]'), inc: /_Incapsula_Resource/.test(html) };
  }).catch(() => ({}));
  const wall = (vendor, reason) => ({ vendor, solvable: false, reason });
  if (dom.cfErr || (short && /sorry, you have been blocked|attention required! \| cloudflare|error 1020/i.test(t))) return wall('cloudflare-block', 'Cloudflare block page');
  if (dom.px || (refused && Object.keys(h).some((k) => k.startsWith('x-px'))) || (short && /press & hold|px-captcha|perimeterx/i.test(t))) return wall('perimeterx', 'PerimeterX / HUMAN challenge');
  if (dom.dd || (refused && h['x-datadome']) || (short && /geo\.captcha-delivery\.com|datadome/i.test(t))) return wall('datadome', 'DataDome challenge');
  if ((short || refused) && /reference\s*#\s*[0-9a-f]+\.[0-9a-f.]+/i.test(t) && /access denied|edgesuite/i.test(t)) return wall('akamai', 'Akamai Access Denied');
  if (dom.inc || (short && /incapsula incident id|request unsuccessful\. incapsula/i.test(t))) return wall('imperva', 'Imperva / Incapsula');
  if ((refused && h['x-amzn-waf-action']) || (short && /awswaf|aws-waf-token/i.test(t))) return wall('aws-waf', 'AWS WAF challenge');
  if (short && /generated by wordfence|your access to this site has been limited by the site owner/i.test(t)) return wall('wordfence', 'Wordfence block');
  if ((refused && h['x-sucuri-id']) || (short && /sucuri website firewall|sucuri cloudproxy|access denied - sucuri/i.test(t))) return wall('sucuri', 'Sucuri firewall');
  if (short && /not acceptable!/i.test(t) && /appropriate representation of the requested resource/i.test(t)) return wall('modsecurity', 'ModSecurity 406');
  return null;
}

/**
 * Attempt free auto-solve (no API needed).
 * Works for managed Cloudflare challenges and Turnstile checkboxes.
 * Returns { solved, method, waitMs }.
 */
export async function autoSolve(page, captchaInfo, opts = {}) {
  const maxWait = opts.maxWaitMs || 15000;
  const startTime = Date.now();

  if (captchaInfo.type === CAPTCHA_TYPES.CLOUDFLARE_CHALLENGE) {
    return await solveCloudflareChallenge(page, maxWait);
  }

  if (captchaInfo.type === CAPTCHA_TYPES.TURNSTILE) {
    return await solveTurnstile(page, maxWait);
  }

  if (captchaInfo.type === CAPTCHA_TYPES.RECAPTCHA_V3) {
    // v3 is invisible and score-based — just having a good fingerprint
    // (which Patchright provides) is usually enough. Wait briefly.
    await page.waitForTimeout(2000);
    return { solved: true, method: 'passive', waitMs: 2000 };
  }

  if (captchaInfo.type === CAPTCHA_TYPES.RECAPTCHA_V2) {
    return await solveRecaptchaV2Checkbox(page, maxWait);
  }

  if (captchaInfo.type === CAPTCHA_TYPES.HCAPTCHA) {
    return await solveHcaptchaCheckbox(page, maxWait);
  }

  return { solved: false, method: 'none', waitMs: 0 };
}

/**
 * Click the Cloudflare challenge box by position (Scrapling's _cloudflare_solver): the widget's checkbox sits in
 * a closed shadow root inside the challenge-platform iframe, where a locator often cannot reach it, but it is
 * always 26-28 px right and 25-27 px down from the iframe's top-left corner. Returns true when it clicked.
 */
const CF_FRAME_RE = /challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform\//;
export async function clickChallengeBox(page) {
  const frame = page.frames().find((f) => CF_FRAME_RE.test(f.url()));
  if (!frame) return false;
  let box = null;
  try { box = await (await frame.frameElement()).boundingBox(); } catch {}
  if (!box || !box.width) return false;
  const rnd = (a, b) => a + Math.floor(Math.random() * (b - a + 1));
  try { await page.mouse.click(box.x + rnd(26, 28), box.y + rnd(25, 27), { delay: rnd(100, 200) }); } catch { return false; }
  return true;
}

async function solveCloudflareChallenge(page, maxWait) {
  // Done only when neither the challenge nor a block page is on screen (Neon plan 1.3). An address change is not
  // proof (it may be a token URL or the block page); a check made mid-navigation is retried, not fatal.
  const pollInterval = 1000;
  let elapsed = 0;
  let boxClicks = 0;
  const check = async (fn) => {
    try { return await page.evaluate(fn); } catch (e) {
      if (/Execution context was destroyed|navigat|Target closed/i.test(String(e?.message || e))) return null;
      throw e;
    }
  };

  while (elapsed < maxWait) {
    await page.waitForTimeout(pollInterval);
    elapsed += pollInterval;
    try { await page.waitForLoadState('domcontentloaded', { timeout: 2000 }); } catch {}

    if (await check(CF_HARD_BLOCK_JS)) return { solved: false, method: 'cf-hard-block', waitMs: elapsed };
    const still = await check(CF_CHALLENGE_JS);
    if (still === null) continue;
    if (!still) return { solved: true, method: 'cf-auto-pass', waitMs: elapsed };

    // Try clicking the Turnstile checkbox if it appeared (Patchright's locator reaches a closed shadow root,
    // Phase 0 probe 27 Dec); else by position, at most 3 times
    let clicked = false;
    try {
      const turnstileFrame = page.frameLocator('iframe[src*="challenges.cloudflare.com"]');
      const checkbox = turnstileFrame.locator('input[type="checkbox"], .mark');
      if (await checkbox.isVisible({ timeout: 500 })) {
        await checkbox.click();
        clicked = true;
        await page.waitForTimeout(2000);
        elapsed += 2000;
      }
    } catch {}
    if (!clicked && boxClicks < 3 && await clickChallengeBox(page)) {
      boxClicks++;
      await page.waitForTimeout(2000);
      elapsed += 2000;
    }
  }

  return { solved: false, method: 'cf-timeout', waitMs: elapsed };
}

async function solveTurnstile(page, maxWait) {
  let elapsed = 0;
  let clicked = false;

  // Check if Turnstile already has a response token (auto-solved)
  const preToken = await page.evaluate(() => {
    const input = document.querySelector(
      'input[name="cf-turnstile-response"]'
    );
    return input?.value || null;
  });
  if (preToken && preToken.length > 10) {
    return { solved: true, method: 'turnstile-pre-solved', waitMs: 0 };
  }

  // Wait for the Turnstile iframe to load
  await page.waitForTimeout(2000);
  elapsed += 2000;

  // Try clicking inside the Turnstile iframe
  try {
    const turnstileFrame = page.frameLocator(
      'iframe[src*="challenges.cloudflare.com/turnstile"]'
    );
    const checkbox = turnstileFrame.locator('input[type="checkbox"], .mark, body');
    if (await checkbox.first().isVisible({ timeout: 3000 })) {
      await checkbox.first().click();
      elapsed += 3000;
      clicked = true;
    }
  } catch {}
  // else by position, which reaches a checkbox in a closed shadow root (see clickChallengeBox)
  if (!clicked && await clickChallengeBox(page)) { await page.waitForTimeout(1500); elapsed += 1500; }

  // Wait for token to appear
  while (elapsed < maxWait) {
    await page.waitForTimeout(1000);
    elapsed += 1000;

    const token = await page.evaluate(() => {
      const input = document.querySelector(
        'input[name="cf-turnstile-response"]'
      );
      return input?.value || null;
    });

    if (token && token.length > 10) {
      return { solved: true, method: 'turnstile-click', waitMs: elapsed };
    }

    // Check if the page navigated (challenge passed via form submit)
    const stillHasTurnstile = await page.evaluate(() => {
      return !!(
        document.querySelector('iframe[src*="challenges.cloudflare.com/turnstile"]') ||
        document.querySelector('.cf-turnstile')
      );
    });
    if (!stillHasTurnstile) {
      return { solved: true, method: 'turnstile-auto-pass', waitMs: elapsed };
    }
  }

  return { solved: false, method: 'turnstile-timeout', waitMs: elapsed };
}

async function solveRecaptchaV2Checkbox(page, maxWait) {
  let elapsed = 0;

  // Try clicking the reCAPTCHA checkbox
  try {
    const recaptchaFrame = page.frameLocator(
      'iframe[src*="google.com/recaptcha/api2/anchor"]'
    );
    const checkbox = recaptchaFrame.locator('#recaptcha-anchor');
    if (await checkbox.isVisible({ timeout: 3000 })) {
      await checkbox.click();
      elapsed += 3000;
    }
  } catch {}

  // Wait to see if it auto-passes (sometimes it does with good fingerprint)
  await page.waitForTimeout(3000);
  elapsed += 3000;

  // Check if we got the green checkmark
  try {
    const recaptchaFrame = page.frameLocator(
      'iframe[src*="google.com/recaptcha/api2/anchor"]'
    );
    const checked = await recaptchaFrame
      .locator('.recaptcha-checkbox-checked')
      .isVisible({ timeout: 1000 });
    if (checked) {
      return { solved: true, method: 'recaptcha-v2-click', waitMs: elapsed };
    }
  } catch {}

  // If image challenge appeared, we can't solve it without an API
  return { solved: false, method: 'recaptcha-v2-needs-api', waitMs: elapsed };
}

async function solveHcaptchaCheckbox(page, maxWait) {
  let elapsed = 0;

  // Try clicking the hCaptcha checkbox
  try {
    const hcaptchaFrame = page.frameLocator(
      'iframe[src*="hcaptcha.com/captcha"]'
    );
    const checkbox = hcaptchaFrame.locator('#checkbox');
    if (await checkbox.isVisible({ timeout: 3000 })) {
      await checkbox.click();
      elapsed += 3000;
    }
  } catch {}

  await page.waitForTimeout(3000);
  elapsed += 3000;

  // Check if it passed
  const token = await page.evaluate(() => {
    const input = document.querySelector(
      'textarea[name="h-captcha-response"], input[name="h-captcha-response"]'
    );
    return input?.value || null;
  });

  if (token && token.length > 10) {
    return { solved: true, method: 'hcaptcha-click', waitMs: elapsed };
  }

  return { solved: false, method: 'hcaptcha-needs-api', waitMs: elapsed };
}

/**
 * API-based captcha solver for hard blocks.
 * Pluggable backend — supports CapSolver and 2Captcha protocols.
 *
 * Returns { solved, token, method, cost }.
 */
export async function apiSolve(page, captchaInfo, opts = {}) {
  const apiKey = opts.apiKey;
  const provider = opts.provider || 'capsolver';

  if (!apiKey) {
    return {
      solved: false,
      token: null,
      method: 'no-api-key',
      cost: 0,
    };
  }

  if (captchaInfo.type === CAPTCHA_TYPES.TURNSTILE) {
    return await apiSolveTurnstile(page, captchaInfo, apiKey, provider);
  }

  if (captchaInfo.type === CAPTCHA_TYPES.RECAPTCHA_V2) {
    return await apiSolveRecaptchaV2(page, captchaInfo, apiKey, provider);
  }

  if (captchaInfo.type === CAPTCHA_TYPES.HCAPTCHA) {
    return await apiSolveHcaptcha(page, captchaInfo, apiKey, provider);
  }

  return { solved: false, token: null, method: 'unsupported-type', cost: 0 };
}

async function apiSolveTurnstile(page, captchaInfo, apiKey, provider) {
  const baseUrl =
    provider === 'capsolver'
      ? 'https://api.capsolver.com'
      : 'https://api.2captcha.com';

  try {
    // Create task
    const createBody =
      provider === 'capsolver'
        ? {
            clientKey: apiKey,
            task: {
              type: 'AntiTurnstileTaskProxyLess',
              websiteURL: captchaInfo.pageUrl,
              websiteKey: captchaInfo.siteKey,
            },
          }
        : {
            clientKey: apiKey,
            task: {
              type: 'TurnstileTaskProxyless',
              websiteURL: captchaInfo.pageUrl,
              websiteKey: captchaInfo.siteKey,
            },
          };

    const createResp = await fetch(`${baseUrl}/createTask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    const createResult = await createResp.json();

    if (createResult.errorId && createResult.errorId !== 0) {
      return {
        solved: false,
        token: null,
        method: `${provider}-error: ${createResult.errorDescription || createResult.errorCode}`,
        cost: 0,
      };
    }

    const taskId = createResult.taskId;

    // Poll for result (max 120s)
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));

      const pollResp = await fetch(`${baseUrl}/getTaskResult`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: apiKey, taskId }),
      });
      const pollResult = await pollResp.json();

      if (pollResult.status === 'ready') {
        const token = pollResult.solution?.token;
        if (token) {
          // Inject the token into the page
          await page.evaluate((tk) => {
            const input = document.querySelector(
              'input[name="cf-turnstile-response"]'
            );
            if (input) {
              input.value = tk;
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
            }
            // Also try callback
            if (typeof window.turnstileCallback === 'function') {
              window.turnstileCallback(tk);
            }
          }, token);

          return {
            solved: true,
            token,
            method: `${provider}-turnstile`,
            cost: 0.001,
          };
        }
      }

      if (pollResult.errorId && pollResult.errorId !== 0) {
        return {
          solved: false,
          token: null,
          method: `${provider}-poll-error: ${pollResult.errorDescription}`,
          cost: 0,
        };
      }
    }

    return { solved: false, token: null, method: `${provider}-timeout`, cost: 0 };
  } catch (err) {
    return {
      solved: false,
      token: null,
      method: `${provider}-fetch-error: ${err.message}`,
      cost: 0,
    };
  }
}

async function apiSolveRecaptchaV2(page, captchaInfo, apiKey, provider) {
  const baseUrl =
    provider === 'capsolver'
      ? 'https://api.capsolver.com'
      : 'https://api.2captcha.com';

  try {
    const createBody = {
      clientKey: apiKey,
      task: {
        type:
          provider === 'capsolver'
            ? 'ReCaptchaV2TaskProxyLess'
            : 'RecaptchaV2TaskProxyless',
        websiteURL: captchaInfo.pageUrl,
        websiteKey: captchaInfo.siteKey,
      },
    };

    const createResp = await fetch(`${baseUrl}/createTask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    const createResult = await createResp.json();

    if (createResult.errorId && createResult.errorId !== 0) {
      return {
        solved: false,
        token: null,
        method: `${provider}-error: ${createResult.errorDescription}`,
        cost: 0,
      };
    }

    const taskId = createResult.taskId;

    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));

      const pollResp = await fetch(`${baseUrl}/getTaskResult`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: apiKey, taskId }),
      });
      const pollResult = await pollResp.json();

      if (pollResult.status === 'ready') {
        const token =
          pollResult.solution?.gRecaptchaResponse ||
          pollResult.solution?.token;
        if (token) {
          await page.evaluate((tk) => {
            const textarea = document.querySelector('#g-recaptcha-response');
            if (textarea) {
              textarea.value = tk;
              textarea.style.display = 'block';
            }
            if (typeof window.captchaCallback === 'function') {
              window.captchaCallback(tk);
            }
            // Try the global grecaptcha callback
            const widgetId = 0;
            if (window.___grecaptcha_cfg?.clients?.[widgetId]?.['L']?.['L']?.callback) {
              window.___grecaptcha_cfg.clients[widgetId]['L']['L'].callback(tk);
            }
          }, token);

          return {
            solved: true,
            token,
            method: `${provider}-recaptcha-v2`,
            cost: 0.003,
          };
        }
      }

      if (pollResult.errorId && pollResult.errorId !== 0) {
        return {
          solved: false,
          token: null,
          method: `${provider}-poll-error: ${pollResult.errorDescription}`,
          cost: 0,
        };
      }
    }

    return { solved: false, token: null, method: `${provider}-timeout`, cost: 0 };
  } catch (err) {
    return {
      solved: false,
      token: null,
      method: `${provider}-fetch-error: ${err.message}`,
      cost: 0,
    };
  }
}

async function apiSolveHcaptcha(page, captchaInfo, apiKey, provider) {
  const baseUrl =
    provider === 'capsolver'
      ? 'https://api.capsolver.com'
      : 'https://api.2captcha.com';

  try {
    const createBody = {
      clientKey: apiKey,
      task: {
        type:
          provider === 'capsolver'
            ? 'HCaptchaTaskProxyLess'
            : 'HCaptchaTaskProxyless',
        websiteURL: captchaInfo.pageUrl,
        websiteKey: captchaInfo.siteKey,
      },
    };

    const createResp = await fetch(`${baseUrl}/createTask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody),
    });
    const createResult = await createResp.json();

    if (createResult.errorId && createResult.errorId !== 0) {
      return {
        solved: false,
        token: null,
        method: `${provider}-error: ${createResult.errorDescription}`,
        cost: 0,
      };
    }

    const taskId = createResult.taskId;

    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));

      const pollResp = await fetch(`${baseUrl}/getTaskResult`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientKey: apiKey, taskId }),
      });
      const pollResult = await pollResp.json();

      if (pollResult.status === 'ready') {
        const token =
          pollResult.solution?.gRecaptchaResponse ||
          pollResult.solution?.token;
        if (token) {
          await page.evaluate((tk) => {
            const textarea = document.querySelector(
              'textarea[name="h-captcha-response"]'
            );
            if (textarea) textarea.value = tk;
            const input = document.querySelector(
              'input[name="h-captcha-response"]'
            );
            if (input) input.value = tk;
          }, token);

          return {
            solved: true,
            token,
            method: `${provider}-hcaptcha`,
            cost: 0.003,
          };
        }
      }

      if (pollResult.errorId && pollResult.errorId !== 0) {
        return {
          solved: false,
          token: null,
          method: `${provider}-poll-error: ${pollResult.errorDescription}`,
          cost: 0,
        };
      }
    }

    return { solved: false, token: null, method: `${provider}-timeout`, cost: 0 };
  } catch (err) {
    return {
      solved: false,
      token: null,
      method: `${provider}-fetch-error: ${err.message}`,
      cost: 0,
    };
  }
}

/**
 * Full captcha handling pipeline.
 * Detects → auto-solves → API-solves if needed.
 * Returns { detected, type, solved, method, cost, waitMs }.
 */
export async function handleCaptcha(page, opts = {}) {
  const captchaInfo = opts.info || await detectCaptcha(page);

  if (!captchaInfo.type) {
    return {
      detected: false,
      type: null,
      solved: false,
      method: 'none',
      cost: 0,
      waitMs: 0,
    };
  }

  console.error(
    `[captcha] Detected: ${captchaInfo.type}` +
      (captchaInfo.siteKey ? ` (key: ${captchaInfo.siteKey.substring(0, 8)}...)` : '')
  );

  // Try auto-solve first (free)
  const autoResult = await autoSolve(page, captchaInfo, opts);
  if (autoResult.solved) {
    console.error(
      `[captcha] Auto-solved via ${autoResult.method} in ${autoResult.waitMs}ms`
    );
    return {
      detected: true,
      type: captchaInfo.type,
      solved: true,
      method: autoResult.method,
      cost: 0,
      waitMs: autoResult.waitMs,
    };
  }

  // Try API solve if key is available
  if (opts.apiKey) {
    console.error(`[captcha] Auto-solve failed, trying API solver...`);
    const apiResult = await apiSolve(page, captchaInfo, opts);
    if (apiResult.solved) {
      console.error(
        `[captcha] API-solved via ${apiResult.method} (~$${apiResult.cost})`
      );
      return {
        detected: true,
        type: captchaInfo.type,
        solved: true,
        method: apiResult.method,
        cost: apiResult.cost,
        waitMs: 0,
      };
    }
    console.error(`[captcha] API solve failed: ${apiResult.method}`);
  }

  console.error(`[captcha] Could not solve ${captchaInfo.type}`);
  return {
    detected: true,
    type: captchaInfo.type,
    solved: false,
    method: autoResult.method,
    cost: 0,
    waitMs: autoResult.waitMs,
  };
}
