/**
 * Test the obstacle resolver against real sites.
 *
 * Tests cookie consent banners, age gates, and overlay detection.
 * All headless — no visible windows.
 */

import { createSession, stealthFetch } from './stealth-fetch.mjs';

const TEST_URLS = [
  // Cookie consent heavy sites
  { url: 'https://www.allrecipes.com/', expect: 'cookie-consent', name: 'AllRecipes (OneTrust)' },
  { url: 'https://www.bbc.com/', expect: 'cookie-consent', name: 'BBC (cookie banner)' },

  // Age gate sites (bars/breweries/liquor)
  { url: 'https://www.budweiser.com/', expect: 'age-gate', name: 'Budweiser (age gate)' },
  { url: 'https://www.jackdaniels.com/', expect: 'age-gate', name: 'Jack Daniels (age gate)' },

  // Restaurant sites we already test (should have no obstacles or just cookies)
  { url: 'https://eddievs.com/', expect: 'none-or-cookie', name: 'Eddie Vs (Popmenu, JS-heavy)' },
  { url: 'https://therustic.com/', expect: 'none-or-cookie', name: 'The Rustic' },

  // Newsletter popup heavy sites
  { url: 'https://www.epicurious.com/', expect: 'newsletter-popup', name: 'Epicurious (popup)' },
];

async function runTests() {
  console.log('=== Obstacle Resolver Test Suite ===\n');

  const { context, cleanup } = await createSession();
  const results = [];

  for (const test of TEST_URLS) {
    console.log(`\n--- Testing: ${test.name} ---`);
    console.log(`URL: ${test.url}`);
    console.log(`Expected: ${test.expect}`);

    try {
      const result = await stealthFetch(context, test.url, {
        timeout: 30000,
        waitAfterLoad: 3000,
      });

      const summary = {
        name: test.name,
        url: test.url,
        expected: test.expect,
        status: result.status,
        via: result.via,
        textLength: result.text?.length || 0,
        captcha: result.captcha ? `${result.captcha.type} (${result.captcha.solved ? 'solved' : 'unsolved'})` : 'none',
        obstacles: result.obstacles
          ? result.obstacles.obstacles.map(o => `${o.type}(${o.resolved ? '✓' : '✗'}${o.vendor ? ':' + o.vendor : ''})`).join(', ')
          : 'none',
        passed: result.text?.length > 100,
      };

      results.push(summary);
      console.log(`Status: ${summary.status}`);
      console.log(`Via: ${summary.via}`);
      console.log(`Text: ${summary.textLength} chars`);
      console.log(`Captcha: ${summary.captcha}`);
      console.log(`Obstacles: ${summary.obstacles}`);
      console.log(`Content extracted: ${summary.passed ? 'YES ✓' : 'NO ✗'}`);

    } catch (err) {
      console.log(`ERROR: ${err.message}`);
      results.push({
        name: test.name,
        url: test.url,
        expected: test.expect,
        error: err.message,
        passed: false,
      });
    }

    // Jitter between tests
    await new Promise(r => setTimeout(r, 2000 + Math.random() * 3000));
  }

  await cleanup();

  // Summary
  console.log('\n\n=== RESULTS SUMMARY ===\n');
  console.log('| Site | Status | Obstacles | Text | Pass |');
  console.log('|---|---|---|---|---|');
  for (const r of results) {
    console.log(`| ${r.name} | ${r.status || r.error || '?'} | ${r.obstacles || 'error'} | ${r.textLength || 0} | ${r.passed ? '✓' : '✗'} |`);
  }

  const passed = results.filter(r => r.passed).length;
  console.log(`\n${passed}/${results.length} sites successfully extracted content.`);
}

runTests().catch(err => {
  console.error('Fatal:', err);
  process.exit(1);
});
