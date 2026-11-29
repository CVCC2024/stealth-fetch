// Local pages only (no network): what the popup clicker must press, and must never press.
import { chromium } from 'patchright';
import { resolveObstacles } from './obstacle-resolver.mjs';
const hit = (t) => `onclick="document.body.setAttribute('data-hit',(document.body.getAttribute('data-hit')||'')+'[${t}]');this.closest('[style]')&&(this.closest('[style]').style.display='none')"`;
const fixed = 'style="position:fixed;left:0;right:0;bottom:0;background:#eee;padding:20px"';
const full = 'style="position:fixed;inset:0;background:#fff"';
const b = (t, x = '') => `<button ${x} ${hit(t)}>${t}</button>`;
const HH = '<p>Happy hour Mon-Fri 3-6pm</p>';
const CASES = [ // [name, html, expected hit or null]
  ['book button', HH + b('Book a table'), null],
  ['booking in fixed bar', HH + `<div ${fixed}>Visit us ${b('Book now')}${b('Order online')}</div>`, null],
  ['closed hours', b('Closed Monday - see hours') + HH, null],
  ['closed hours in fixed layer', `<div ${full}>${b('Closed Monday')}${HH}</div>`, null],
  ['continue to order', b('Continue to order') + HH, null],
  ['continue to order in full layer', `<div ${full}>${b('Continue to order')}${b('Continue')}</div>`, null],
  ['21+ note + email form', `<p>Guests must be 21 or older after 9pm.</p><form onsubmit="document.body.setAttribute('data-hit','FORM');return false"><input name=email><button>Submit</button></form>`, null],
  ['21+ note + Enter link to contest', `<p>You must be 21 or older.</p><button ${hit('Enter')}>Enter</button>`, null],
  ['plain OK button', HH + b('OK'), null],
  ['cookie form with email field', `<div ${fixed}>We use cookies. <form onsubmit="document.body.setAttribute('data-hit','FORM');return false"><input type=email><button>Accept</button></form></div>`, null],
  ['cookie layer with booking', `<div ${fixed}>We use cookies. ${b('Book a table')}</div>`, null],
  ['newsletter submit', `<div role="dialog" ${full}>Join our list<form onsubmit="document.body.setAttribute('data-hit','FORM');return false"><input type=email><button><svg width=9 height=9></svg></button></form></div>`, null],
  ['age gate with email form', `<div class="age-gate" ${full}>Are you 21? <form onsubmit="document.body.setAttribute('data-hit','FORM');return false"><input name=birthyear id=year><input type=email><button>Enter</button></form></div>`, null],
  ['age gate booking link', `<div class="age-gate" ${full}>Are you 21? <a href="/reserve">Enter</a></div>`, null],
  ['age gate off-site link', `<div class="age-gate" ${full}>Are you 21? <a href="https://other.test/">Yes</a></div>`, null],
  ['cookie layer, offsite link', `<div ${fixed}>We use cookies. <a href="https://other.test/">Accept</a></div>`, null],
  ['fixed header menu', `<header ${full}>${b('Close')}</header>`, null],
  ['phone link named call', HH + `<div class="truste_box_overlay" ${fixed}><a class="call" href="tel:1" ${hit('call')}>Call</a></div>`, null],
  ['cookie accept', `<div class="cookie-banner" ${fixed}>We use cookies ${b('Accept All')}</div>`, '[Accept All]'],
  ['cookie ok, no class', `<div ${fixed}>This site uses cookies. ${b('OK')}</div>`, '[OK]'],
  ['onetrust', `<div id="onetrust-banner-sdk" ${fixed}>Cookies <button id="onetrust-accept-btn-handler" ${hit('OT')}>Accept All Cookies</button></div>`, '[OT]'],
  ['age yes', `<div class="age-gate" ${full}>Are you 21 or older? ${b('Yes')}${b('No')}</div>`, '[Yes]'],
  ['age I am 21+', `<div role="dialog" ${full}>You must be 21 to enter. ${b('I am 21+')}</div>`, '[I am 21+]'],
  ['age birth date', `<div class="age-gate" ${full}>Enter your date of birth <form onsubmit="document.body.setAttribute('data-hit','AGE');return false"><input name=month><input name=day><input name=year><button>Enter</button></form></div>`, 'AGE'],
  ['newsletter no thanks', `<div role="dialog" ${full}>Subscribe to our newsletter <input type=email>${b('No thanks')}</div>`, '[No thanks]'],
  ['newsletter aria x', `<div class="popup" ${full}>Join our list <input type=email><button type=button aria-label="Close" ${hit('X')}>x</button></div>`, '[X]'],
  ['overlay got it', `<div ${full}>Welcome! ${b('Got it')}</div>`, '[Got it]'],
];
const br = await chromium.launch({ headless: true }); let bad = 0;
for (const [name, html, want] of CASES) {
  const p = await br.newPage(); let left = null;
  await p.route('**/*', (r) => { const u = r.request().url(); if (u !== 'https://bar.test/') left = u; return r.fulfill({ contentType: 'text/html', body: `<body>${u === 'https://bar.test/' ? html : 'OTHER'}</body>` }); });
  await p.goto('https://bar.test/'); await resolveObstacles(p);
  const got = await p.evaluate(() => document.body.getAttribute('data-hit'));
  const nav = left && !/favicon/.test(left) ? left : null;
  const ok = got === want && !nav; if (!ok) bad++;
  console.log(ok ? 'PASS' : 'FAIL', name, '| pressed:', got, nav ? `| left to ${nav}` : '');
  await p.close();
}
await br.close(); console.log(`${CASES.length - bad}/${CASES.length} passed`); process.exit(bad ? 1 : 0);
