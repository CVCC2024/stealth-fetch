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
export async function detectCaptcha(page) {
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
  // Cloudflare managed challenges often auto-pass after a few seconds
  // if the browser looks legitimate. Wait and check for redirect.
  const startUrl = page.url();
  const pollInterval = 1000;
  let elapsed = 0;
  let boxClicks = 0;

  while (elapsed < maxWait) {
    await page.waitForTimeout(pollInterval);
    elapsed += pollInterval;

    // Check if we got redirected (challenge passed)
    const currentUrl = page.url();
    if (currentUrl !== startUrl) {
      return { solved: true, method: 'cf-auto-pass', waitMs: elapsed };
    }

    // Check if the challenge page is gone
    const stillChallenge = await page.evaluate(() => {
      return !!(
        document.title.includes('Just a moment') ||
        document.querySelector('#cf-challenge-running') ||
        document.querySelector('#challenge-running')
      );
    });

    if (!stillChallenge) {
      return { solved: true, method: 'cf-auto-pass', waitMs: elapsed };
    }

    // Try clicking the Turnstile checkbox if it appeared
    let clicked = false;
    try {
      const turnstileFrame = page.frameLocator(
        'iframe[src*="challenges.cloudflare.com"]'
      );
      const checkbox = turnstileFrame.locator(
        'input[type="checkbox"], .mark'
      );
      if (await checkbox.isVisible({ timeout: 500 })) {
        await checkbox.click();
        clicked = true;
        await page.waitForTimeout(2000);
      }
    } catch {}
    // the locator cannot see into a closed shadow root: click the box by position, at most 3 times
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
  const captchaInfo = await detectCaptcha(page);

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
