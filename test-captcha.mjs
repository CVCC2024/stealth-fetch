/**
 * Test captcha detection + auto-solve against known protected pages.
 * Usage: node test-captcha.mjs [url]
 *
 * Default test targets:
 * - A Cloudflare-protected site (should trigger challenge detection)
 * - A normal site (should detect no captcha)
 */

import { createSession, stealthFetch } from './stealth-fetch.mjs';
import { detectCaptcha } from './captcha-solver.mjs';

const testUrls = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : [
      'https://www.eddiev.com/',        // Known Popmenu/JS shell
      'https://shellshackrestaurant.com/', // Popmenu
      'https://www.therusticdallas.com/', // Standard site
    ];

console.log('=== Captcha Detection + Stealth Fetch Test ===\n');

const { context, cleanup } = await createSession({ visible: false });

try {
  for (const url of testUrls) {
    console.log(`--- Testing: ${url} ---`);

    const result = await stealthFetch(context, url, {
      timeout: 30000,
      waitAfterLoad: 3000,
    });

    console.log(`  Status: ${result.status}`);
    console.log(`  Title: ${result.title}`);
    console.log(`  Text length: ${result.text?.length || 0} chars`);
    console.log(`  Via: ${result.via}`);
    if (result.captcha) {
      console.log(`  Captcha detected: ${result.captcha.type}`);
      console.log(`  Captcha solved: ${result.captcha.solved}`);
      console.log(`  Captcha method: ${result.captcha.method}`);
      console.log(`  Captcha cost: $${result.captcha.cost}`);
    } else {
      console.log(`  Captcha: none`);
    }
    if (result.error) {
      console.log(`  Error: ${result.error}`);
    }
    console.log(`  Preview: ${result.text?.substring(0, 200) || '(empty)'}...`);
    console.log('');
  }
} finally {
  await cleanup();
}

console.log('=== Done ===');
