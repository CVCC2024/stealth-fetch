// Local-only tests (no internet): a Node http server plays Cloudflare, firewalls, form captchas, popups and PDFs.
// Run: node test-local.mjs   (Neon plan, Phase 1 Step 1; every case names the plan item it proves)
import http from 'node:http';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execSync } from 'node:child_process';
import { createSession, stealthFetch } from './stealth-fetch.mjs';
import { createStealthReader } from './stealth-fetch-bridge.mjs';

const MENU = '<h1>Bar X</h1>' + '<p>Happy Hour Monday to Friday 4pm-7pm. $5 house wine, $6 well cocktails, $4 domestic drafts, half off oysters at the bar. Our kitchen serves the full menu until 10pm and the patio is open nightly.</p>'.repeat(5);
const CHALLENGE = (after) => `<html><head><title>Just a moment...</title></head><body><div id="challenge-running">Checking your browser</div><script>${after}</script></body></html>`;
const cookie = (req, k) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(`${k}=`))?.split('=')[1];
const hits = {}; const arrivals = [];
const seenHeaders = [];

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  hits[p] = (hits[p] || 0) + 1;
  arrivals.push({ host: req.headers.host.split(':')[0], p, t: Date.now() });
  const send = (code, body, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html', ...headers }); res.end(body); };
  // each case has its own clearance cookie, so one case's solve cannot let the next skip its challenge
  if (p === '/cf-403' || p === '/cf-503') {
    const k = `clr${p.slice(-3)}`;
    if (cookie(req, k) === 'ok') return send(200, `<html><title>Bar X</title><body>${MENU}</body></html>`);
    return send(p === '/cf-403' ? 403 : 503, CHALLENGE(`document.cookie='${k}=ok; path=/'; setTimeout(()=>location.reload(),1500)`), { 'cf-mitigated': 'challenge' });
  }
  if (p === '/429-then-cf') {
    if (cookie(req, 'clr429') === 'ok') return send(200, `<html><title>Bar X</title><body>${MENU}</body></html>`);
    if (cookie(req, 'stage') === '1') return send(403, CHALLENGE("document.cookie='clr429=ok; path=/'; setTimeout(()=>location.reload(),1200)"));
    return send(429, '<html><body>Too many requests</body></html>', { 'retry-after': '1', 'set-cookie': 'stage=1; Path=/' });
  }
  if (p === '/form-v2') return send(200, `<html><title>Bar X</title><body>${MENU}<footer><form><input type="email" name="email"><div class="g-recaptcha" data-sitekey="abc"></div><button>Join</button></form></footer></body></html>`);
  if (p === '/v3') return send(200, `<html><title>Bar X</title><body>${MENU}<script src="https://www.google.com/recaptcha/api.js?render=xyz" async></script><div class="grecaptcha-badge"></div></body></html>`);
  if (p === '/turnstile-403') return send(403, '<html><title>Verify</title><body><p>Verify you are human to continue.</p><div class="cf-turnstile" data-sitekey="0x4AAA"></div></body></html>');
  if (p === '/ctype') {
    if (cookie(req, 'ct') === 'ok') return send(200, `<html><title>Bar X</title><body>${MENU}</body></html>`);
    return send(403, `<html><head><title>Loading</title></head><body><div id="challenge-stage"></div><script>window._cf_chl_opt={cType: 'managed'}; setTimeout(()=>{document.cookie='ct=ok; path=/'; location.reload()},3500)</script></body></html>`);
  }
  if (p === '/cf-block-redirect') return send(403, CHALLENGE("setTimeout(()=>{location.href='/blocked?__cf_chl_rt_tk=abc'},1000)"));
  if (p === '/blocked') return send(403, '<html><head><title>Attention Required! | Cloudflare</title></head><body><div id="cf-error-details"><h1>Sorry, you have been blocked</h1></div></body></html>');
  if (p === '/geo') {
    seenHeaders.push({ ua: req.headers['user-agent'] || '', ch: req.headers['sec-ch-ua'] || '' });
    return send(200, `<html><title>Geo</title><body><pre id=o>waiting</pre><script>
      const o=document.getElementById('o'); const tz=Intl.DateTimeFormat().resolvedOptions().timeZone;
      const brands=navigator.userAgentData?navigator.userAgentData.brands.map(b=>b.brand).join('|'):'';
      navigator.geolocation.getCurrentPosition(p=>{o.textContent='GEO '+p.coords.latitude.toFixed(2)+','+p.coords.longitude.toFixed(2)+' TZ '+tz+' UA '+navigator.userAgent+' BRANDS '+brands},
        e=>{o.textContent='DENIED '+e.code+' TZ '+tz+' UA '+navigator.userAgent+' BRANDS '+brands},{timeout:3000});
    </script>${MENU}</body></html>`);
  }
  if (p === '/waitlist') return send(200, `<html><title>Bar X</title><body>${MENU}<p>Join our waitlist — Your estimated wait is 20 minutes.</p></body></html>`);
  if (p === '/prompt') return send(200, `<html><title>Bar X</title><body>${MENU}<script>
      setTimeout(()=>{ try { prompt('Enter promo code') } catch(e){} }, 200);
      setTimeout(()=>{ document.body.insertAdjacentHTML('beforeend','<div role="dialog" class="newsletter-popup" style="position:fixed;inset:0;background:#fff;z-index:99">Join our newsletter for deals <input type="email"><button aria-label="Close" onclick="this.parentNode.remove()">×</button></div>') }, 2500);
    </script></body></html>`);
  if (p === '/waf-px') return send(403, '<html><title>Access to this page has been denied</title><body><div id="px-captcha"></div><p>Press & Hold to confirm you are a human</p></body></html>');
  if (p === '/waf-dd') return send(403, '<html><title>example.com</title><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x"></iframe></body></html>', { 'x-datadome': 'protected' });
  if (p === '/waf-akamai') return send(403, '<html><title>Access Denied</title><body><h1>Access Denied</h1><p>You don\'t have permission to access this server.</p><p>Reference #18.8f2d1702.1766000000.1a2b3c4d</p><p>https://errors.edgesuite.net/18.8f2d1702</p></body></html>');
  if (p === '/waf-wordfence') return send(503, '<html><title>Your access to this site has been limited</title><body><h1>Your access to this site has been limited by the site owner</h1><p>Generated by Wordfence at Sat, 27 Dec 2026.</p></body></html>');
  if (p === '/waf-sucuri') return send(403, '<html><title>Sucuri WebSite Firewall - Access Denied</title><body><h2>Access Denied - Sucuri Website Firewall</h2></body></html>', { 'x-sucuri-id': '12345' });
  if (p === '/waf-aws') return send(405, '<html><title>Human Verification</title><body><div id="captcha-container"></div><script src="/awswaf/challenge.js"></script><p>Confirm you are human</p></body></html>', { 'x-amzn-waf-action': 'captcha' });
  if (p === '/real-long') return send(200, `<html><title>Bar X</title><body>${MENU.repeat(4)}<footer>Site protected by Cloudflare and Wordfence. Access denied to nobody.</footer></body></html>`);
  if (p === '/menu-img') return send(200, `<html><title>Bar X</title><body>${MENU}<img src="/assets/logo.png" alt="Bar X"><img src="/menus/hh-menu.jpg" alt="Happy hour menu"><img data-src="/menus/brunch.jpg" src="data:image/gif;base64,R0lGOD" alt="Brunch"></body></html>`);
  if (p === '/menus/hh-menu.jpg' || p === '/assets/logo.png' || p === '/menus/brunch.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10])); }
  if (p === '/site/') {
    if (cookie(req, 'cf_clearance') === 'ok') return send(200, `<html><title>Bar X</title><body>${MENU}<a href="/site/menu.pdf">Menu</a></body></html>`);
    return send(403, CHALLENGE("document.cookie='cf_clearance=ok; path=/'; setTimeout(()=>location.reload(),1200)"));
  }
  if (p === '/site/menu.pdf') {
    if (cookie(req, 'cf_clearance') !== 'ok') return send(403, CHALLENGE(''));
    res.writeHead(200, { 'content-type': 'application/pdf' }); return res.end(Buffer.from('%PDF-1.4\n% happy hour menu\n%%EOF\n'));
  }
  if (p.startsWith('/page')) return send(200, `<html><title>P</title><body>${MENU}<p>${p}</p></body></html>`);
  send(404, 'not found');
}).listen(0);
const port = srv.address().port;
const A = `http://127.0.0.1:${port}`, B = `http://localhost:${port}`;

const kids = () => { try { const rows = execSync('ps -A -o pid=,ppid=', { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)); const m = new Map(); for (const [c, pp] of rows) (m.get(pp) ?? m.set(pp, []).get(pp)).push(c); const out = []; const st = [...(m.get(process.pid) || [])]; while (st.length) { const c = st.pop(); out.push(c); st.push(...(m.get(c) || [])); } return out.filter((c) => { try { return !/\bps\b/.test(execSync(`ps -o comm= -p ${c}`, { encoding: 'utf8' })); } catch { return false; } }); } catch { return []; } };
const tmpLeft = () => readdirSync(tmpdir()).filter((d) => /^avere-(stealth|h1|headed)-/.test(d));
const tmpBefore = new Set(tmpLeft());
const newTmp = () => tmpLeft().filter((d) => !tmpBefore.has(d));

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => { if (cond) pass++; else fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : `  ${detail}`}`); };
const FAST = { waitAfterLoad: 300, settleMs: 1500, captchaMaxWaitMs: 8000 };
const timed = async (fn) => { const t = Date.now(); const r = await fn(); return [r, (Date.now() - t) / 1000]; };

// ── single-session cases ──
const s = await createSession({ timezone: 'America/New_York' });
const f = (p, o = {}) => timed(() => stealthFetch(s.context, `${A}${p}`, { ...FAST, ...o }));

let [r, secs] = await f('/cf-403');
ok('1.1 solved 403 challenge returns the real page as 200', r.status === 200 && r.initialStatus === 403 && /stealth\+autosolve/.test(r.via) && /Happy Hour/.test(r.text), JSON.stringify({ status: r.status, initial: r.initialStatus, via: r.via, len: r.text?.length }));
[r, secs] = await f('/cf-503');
ok('1.1 solved 503 challenge: 200, no 30 s rate-limit sleep', r.status === 200 && r.initialStatus === 503 && secs < 12, `status ${r.status} ${secs}s`);
[r, secs] = await f('/429-then-cf');
ok('1.1 real 429 then a challenge: waits, reloads, solves, 200', r.status === 200 && /Happy Hour/.test(r.text) && /autosolve/.test(r.via), JSON.stringify({ status: r.status, via: r.via, secs }));
[r, secs] = await f('/form-v2');
ok('1.2 reCAPTCHA v2 in a footer form: readable page, not blocked', r.via.startsWith('stealth') && !/blocked/.test(r.via) && r.captcha?.blocking === false && secs < 8, JSON.stringify({ via: r.via, captcha: r.captcha, secs }));
[r, secs] = await f('/v3');
ok('1.2 invisible reCAPTCHA v3: no stall (< 8 s), not blocked', !/blocked/.test(r.via) && secs < 8, JSON.stringify({ via: r.via, secs }));
[r, secs] = await f('/turnstile-403', { captchaMaxWaitMs: 3000 });
ok('1.2 Turnstile on a 403 gate: blocking, unsolved -> stealth-blocked', r.captcha?.blocking === true && /stealth-blocked/.test(r.via), JSON.stringify({ via: r.via, captcha: r.captcha }));
[r, secs] = await f('/ctype');
ok('1.3 challenge known only by cType / challenge-stage: waits until it clears', r.status === 200 && /Happy Hour/.test(r.text) && secs > 3, JSON.stringify({ status: r.status, via: r.via, secs }));
[r, secs] = await f('/cf-block-redirect');
ok('1.3 challenge that redirects to the block page: cf-hard-block, blocked', r.captcha?.method === 'cf-hard-block' && /blocked/.test(r.via) && r.blockClass === 'cf_hard_block', JSON.stringify({ via: r.via, captcha: r.captcha, blockClass: r.blockClass }));
[r, secs] = await f('/geo', { waitAfterLoad: 3500 });
const geoLine = (r.text.match(/(DENIED|GEO)[^\n]*/) || [''])[0];
ok('1.4 no location shared by default; time zone from opts', /^DENIED/.test(geoLine) && /TZ America\/New_York/.test(geoLine), geoLine.slice(0, 160));
ok('D4 user agent: Chrome 156 on 10_15_7, no HeadlessChrome (page and brands)', /Chrome\/1\d\d\.0\.0\.0/.test(geoLine) && /10_15_7/.test(geoLine) && !/HeadlessChrome/.test(geoLine), geoLine.slice(0, 220));
const hdr = seenHeaders.at(-1) || {};
ok('D4 request headers: no HeadlessChrome in user-agent or sec-ch-ua', !/HeadlessChrome/.test(hdr.ua) && !/HeadlessChrome/.test(hdr.ch), JSON.stringify(hdr));
[r, secs] = await f('/waitlist');
ok('1.5 restaurant waitlist widget is not a waiting room (no 60 s stall)', secs < 8 && !/blocked/.test(r.via), `${secs}s ${r.via}`);
[r, secs] = await f('/prompt', { waitAfterLoad: 3000 });
const nl = (r.obstacles?.obstacles || []).filter((o) => o.resolved).map((o) => o.type);
ok('1.5 prompt() does not hang; popup opened after 2.5 s is dismissed', secs < 15 && nl.length > 0 && !/Join our newsletter/.test(r.text), JSON.stringify({ secs, nl, has: /Join our newsletter/.test(r.text) }));
for (const [p, vendor] of [['/waf-px', 'perimeterx'], ['/waf-dd', 'datadome'], ['/waf-akamai', 'akamai'], ['/waf-wordfence', 'wordfence'], ['/waf-sucuri', 'sucuri'], ['/waf-aws', 'aws-waf']]) {
  [r] = await f(p);
  ok(`1.7 firewall page ${vendor}: wall named, blocked`, r.wall?.vendor === vendor && /blocked/.test(r.via), JSON.stringify({ wall: r.wall, via: r.via }));
}
[r] = await f('/real-long');
ok('1.7 long real page mentioning Cloudflare / Wordfence: no wall', !r.wall && !/blocked/.test(r.via), JSON.stringify({ wall: r.wall, via: r.via }));
[r] = await f('/menu-img');
const imgs = (r.images || []).map((i) => i.src);
ok('1.6 menu images found (lazy data-src too), logo skipped', imgs.some((x) => x.endsWith('/menus/hh-menu.jpg')) && imgs.some((x) => x.endsWith('/menus/brunch.jpg')) && !imgs.some((x) => /logo/.test(x)), JSON.stringify(imgs));
await s.cleanup();
const s2 = await createSession({ timezone: 'America/Chicago', geolocation: { latitude: 29.76, longitude: -95.37 } });
r = await stealthFetch(s2.context, `${A}/geo`, { ...FAST, waitAfterLoad: 3500 });
ok('1.4 location given explicitly is used', /GEO 29\.76,-95\.37/.test(r.text), (r.text.match(/(DENIED|GEO)[^\n]*/) || [''])[0].slice(0, 80));
await s2.cleanup();
const s3 = await createSession({ channel: 'headless-shell' });
r = await stealthFetch(s3.context, `${A}/page-shell`, FAST);
ok('D4 rollback: headless-shell launches and reads', r.status === 200 && /Happy Hour/.test(r.text), JSON.stringify({ status: r.status, err: r.error }));
await s3.cleanup();

// ── reader: one browser, tab limit, pacing, recycle, crash recovery, binary fetch ──
const reader = createStealthReader({ minDelayMs: 1000, maxDelayMs: 1200, maxConcurrency: 2, ...FAST });
arrivals.length = 0;
const urls = [1, 2, 3].map((i) => `${A}/page-a${i}`).concat([1, 2, 3].map((i) => `${B}/page-b${i}`));
const results = await Promise.all(urls.map((u) => reader.read(u, FAST)));
let st = reader.stats();
const gaps = (host) => { const t = arrivals.filter((x) => x.host === host && x.p.startsWith('/page')).map((x) => x.t).sort((a, b) => a - b); return t.slice(1).map((x, i) => x - t[i]); };
ok('1.6 six concurrent reads: one browser, at most 2 tabs, all ok', st.launches === 1 && st.peakActive <= 2 && results.every((x) => x.ok), JSON.stringify(st));
ok('1.6 same-site reads at least 1 s apart', [...gaps('127.0.0.1'), ...gaps('localhost')].every((g) => g >= 950), JSON.stringify({ a: gaps('127.0.0.1'), b: gaps('localhost') }));
const statusR = await reader.read(`${A}/waf-akamai`, FAST);
ok('1.6 pipeline format: a 403 firewall page is ok: false', statusR.ok === false && statusR.meta.wall?.vendor === 'akamai', JSON.stringify({ ok: statusR.ok, wall: statusR.meta.wall }));
const bin = await reader.fetchBinary(`${A}/site/menu.pdf`, { referer: `${A}/site/` });
ok('1.8 walled PDF fetched with the browser session after warming the site', bin.ok && bin.kind === 'pdf' && bin.bytes?.subarray(0, 4).toString() === '%PDF' && /warmed/.test(bin.via), JSON.stringify({ ok: bin.ok, kind: bin.kind, via: bin.via, err: bin.error }));
// crash recovery: kill the browser under the reader
for (const pid of kids()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
await new Promise((res) => setTimeout(res, 800));
const afterCrash = await reader.read(`${A}/page-after-crash`, FAST);
st = reader.stats();
ok('1.6 browser killed mid-run: the next read reopens it and succeeds', afterCrash.ok && st.launches === 2, JSON.stringify({ ok: afterCrash.ok, st, err: afterCrash.error }));
await reader.close();
const recy = createStealthReader({ minDelayMs: 0, maxDelayMs: 0, maxPagesPerSession: 2, ...FAST });
for (let i = 0; i < 5; i++) await recy.read(`${A}/page-r${i}`, FAST);
ok('D4 recycle every 2 pages over 5 reads: 3 browsers', recy.stats().launches === 3, JSON.stringify(recy.stats()));
await recy.close();

await new Promise((res) => setTimeout(res, 1500));
srv.close();
const left = kids(), tmp = newTmp();
ok('no browser processes and no temp folders left', left.length === 0 && tmp.length === 0, JSON.stringify({ processes: left.length, tmp }));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
