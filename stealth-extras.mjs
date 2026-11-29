/**
 * stealth-extras.mjs — Firecrawl-equivalent features for stealth-fetch.
 *
 * Adds:
 * 1. Crawl mode (follow links recursively with depth limit)
 * 2. Sitemap discovery (parse sitemap.xml + robots.txt)
 * 3. Clean Markdown conversion (Readability + html-to-text)
 * 4. Screenshot capture
 * 5. Link extraction with ranking
 *
 * These are add-on functions that work with the existing stealth-fetch session.
 */

import { stealthFetch, createSession } from './stealth-fetch.mjs';

// ─── Clean Text Extraction ──────────────────────────────────────────
// Mimics Firecrawl's clean markdown output by removing nav, footer,
// cookie banners, and other boilerplate.

/**
 * Extract clean, readable text from a page (like Firecrawl's markdown mode).
 * Strips nav, footer, ads, sidebars — returns main content only.
 */
export async function extractCleanText(page) {
  return await page.evaluate(() => {
    // Remove non-content elements
    const removeSelectors = [
      'nav', 'header', 'footer',
      '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]',
      '.nav', '.navbar', '.header', '.footer', '.sidebar',
      '[class*="cookie"]', '[class*="consent"]', '[class*="gdpr"]',
      '[class*="popup"]', '[class*="modal"]', '[class*="overlay"]',
      '[class*="newsletter"]', '[class*="subscribe"]',
      '[class*="social-share"]', '[class*="share-buttons"]',
      '[class*="ad-"]', '[class*="advertisement"]',
      '.breadcrumb', '.breadcrumbs',
      'script', 'style', 'noscript', 'iframe',
    ];

    // Clone the body so we don't modify the live DOM
    const clone = document.body.cloneNode(true);

    for (const sel of removeSelectors) {
      for (const el of clone.querySelectorAll(sel)) {
        el.remove();
      }
    }

    // Try to find the main content area
    const mainContent =
      clone.querySelector('main') ||
      clone.querySelector('[role="main"]') ||
      clone.querySelector('article') ||
      clone.querySelector('.content') ||
      clone.querySelector('#content') ||
      clone.querySelector('.main-content') ||
      clone;

    // Convert to clean text with structure preserved
    const text = mainContent.innerText
      .replace(/\t/g, ' ')
      .replace(/ +/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return text;
  });
}

/**
 * Convert page to Markdown-like format.
 * Preserves headings, lists, links, and basic structure.
 */
export async function extractMarkdown(page) {
  return await page.evaluate(() => {
    const clone = document.body.cloneNode(true);

    // Remove non-content
    const remove = ['nav', 'header', 'footer', 'script', 'style', 'noscript',
      '[role="navigation"]', '[class*="cookie"]', '[class*="modal"]', '[class*="popup"]'];
    for (const sel of remove) {
      for (const el of clone.querySelectorAll(sel)) el.remove();
    }

    const main = clone.querySelector('main, [role="main"], article, .content, #content') || clone;

    function nodeToMd(node, depth = 0) {
      if (node.nodeType === 3) return node.textContent;
      if (node.nodeType !== 1) return '';

      const tag = node.tagName.toLowerCase();
      const children = [...node.childNodes].map(c => nodeToMd(c, depth)).join('');

      switch (tag) {
        case 'h1': return `\n\n# ${children.trim()}\n\n`;
        case 'h2': return `\n\n## ${children.trim()}\n\n`;
        case 'h3': return `\n\n### ${children.trim()}\n\n`;
        case 'h4': return `\n\n#### ${children.trim()}\n\n`;
        case 'h5': return `\n\n##### ${children.trim()}\n\n`;
        case 'h6': return `\n\n###### ${children.trim()}\n\n`;
        case 'p': return `\n\n${children.trim()}\n\n`;
        case 'br': return '\n';
        case 'hr': return '\n\n---\n\n';
        case 'strong': case 'b': return `**${children.trim()}**`;
        case 'em': case 'i': return `*${children.trim()}*`;
        case 'a': {
          const href = node.getAttribute('href');
          const text = children.trim();
          if (!href || !text) return text;
          return `[${text}](${href})`;
        }
        case 'img': {
          const alt = node.getAttribute('alt') || '';
          const src = node.getAttribute('src') || '';
          return alt ? `![${alt}](${src})` : '';
        }
        case 'ul': return `\n${children}\n`;
        case 'ol': return `\n${children}\n`;
        case 'li': return `- ${children.trim()}\n`;
        case 'blockquote': return `\n> ${children.trim()}\n`;
        case 'code': return `\`${children}\``;
        case 'pre': return `\n\`\`\`\n${children}\n\`\`\`\n`;
        case 'table': return `\n${children}\n`;
        case 'tr': return `${children}|\n`;
        case 'th': case 'td': return `| ${children.trim()} `;
        case 'div': case 'section': case 'article': case 'main':
          return children;
        default: return children;
      }
    }

    return nodeToMd(main)
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]+/g, ' ')
      .trim();
  });
}

// ─── Screenshot ─────────────────────────────────────────────────────

/**
 * Take a screenshot of the page.
 * Returns a Buffer of the PNG image.
 */
export async function screenshot(page, opts = {}) {
  return await page.screenshot({
    fullPage: opts.fullPage ?? false,
    type: opts.type || 'png',
    quality: opts.type === 'jpeg' ? (opts.quality || 80) : undefined,
  });
}

// ─── Crawl Mode ─────────────────────────────────────────────────────

/**
 * Crawl a site starting from a URL, following links up to maxDepth.
 * Returns array of { url, text, links, title, status, depth, via }.
 *
 * Options:
 *   maxDepth: how many hops from the start URL (default 2)
 *   maxPages: total pages to fetch (default 20)
 *   sameDomain: only follow links on the same domain (default true)
 *   urlFilter: function(url) => boolean — additional filter
 *   minDelayMs / maxDelayMs: jitter between fetches
 */
export async function crawl(startUrl, opts = {}) {
  const maxDepth = opts.maxDepth ?? 2;
  const maxPages = opts.maxPages ?? 20;
  const sameDomain = opts.sameDomain ?? true;
  const urlFilter = opts.urlFilter || (() => true);
  const minDelay = opts.minDelayMs || 2000;
  const maxDelay = opts.maxDelayMs || 6000;

  const startDomain = new URL(startUrl).hostname.replace(/^www\./, '');
  const visited = new Set();
  const queue = [{ url: startUrl, depth: 0 }];
  const results = [];

  const { context, cleanup } = await createSession(opts);

  try {
    while (queue.length > 0 && results.length < maxPages) {
      const { url, depth } = queue.shift();
      const normalizedUrl = url.replace(/#.*$/, '').replace(/\/$/, '');

      if (visited.has(normalizedUrl)) continue;
      visited.add(normalizedUrl);

      // Fetch the page
      const result = await stealthFetch(context, url, {
        timeout: opts.timeout || 30000,
        waitAfterLoad: opts.waitAfterLoad || 3000,
      });

      results.push({
        ...result,
        depth,
      });

      console.error(`[crawl] depth=${depth} ${result.status || 'ERR'} ${url} (${result.text?.length || 0} chars)`);

      // Queue discovered links
      if (depth < maxDepth && result.links) {
        for (const link of result.links) {
          try {
            const linkUrl = new URL(link.href, url).href.replace(/#.*$/, '').replace(/\/$/, '');
            const linkDomain = new URL(linkUrl).hostname.replace(/^www\./, '');

            if (visited.has(linkUrl)) continue;
            if (sameDomain && linkDomain !== startDomain) continue;
            if (!urlFilter(linkUrl)) continue;
            // Skip non-HTML resources
            if (/\.(pdf|jpg|jpeg|png|gif|svg|css|js|zip|mp4|mp3|woff|ttf)(\?|$)/i.test(linkUrl)) continue;

            queue.push({ url: linkUrl, depth: depth + 1 });
          } catch {}
        }
      }

      // Jitter between fetches
      if (queue.length > 0 && results.length < maxPages) {
        await new Promise(r => setTimeout(r, minDelay + Math.random() * (maxDelay - minDelay)));
      }
    }
  } finally {
    await cleanup();
  }

  return results;
}

// ─── Sitemap Discovery ──────────────────────────────────────────────

/**
 * Discover all URLs on a site via sitemap.xml and robots.txt.
 * Returns array of URLs found.
 */
export async function discoverUrls(baseUrl, opts = {}) {
  const urls = new Set();
  const base = new URL(baseUrl);
  const maxUrls = opts.maxUrls || 500;

  // Try robots.txt first for sitemap locations
  const sitemapUrls = [`${base.origin}/sitemap.xml`, `${base.origin}/sitemap_index.xml`];
  try {
    const robotsResp = await fetch(`${base.origin}/robots.txt`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (robotsResp.ok) {
      const robotsTxt = await robotsResp.text();
      for (const line of robotsTxt.split('\n')) {
        const match = line.match(/^Sitemap:\s*(.+)/i);
        if (match) sitemapUrls.push(match[1].trim());
      }
    }
  } catch {}

  // Parse sitemaps
  for (const sitemapUrl of [...new Set(sitemapUrls)]) {
    if (urls.size >= maxUrls) break;
    try {
      const resp = await fetch(sitemapUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) continue;
      const xml = await resp.text();

      // Extract URLs from sitemap
      for (const match of xml.matchAll(/<loc>\s*(.*?)\s*<\/loc>/gi)) {
        const url = match[1].trim();
        if (url.endsWith('.xml')) {
          // Sitemap index — recursively fetch
          sitemapUrls.push(url);
        } else {
          urls.add(url);
          if (urls.size >= maxUrls) break;
        }
      }
    } catch {}
  }

  return [...urls];
}

// ─── Map Mode (Firecrawl equivalent) ────────────────────────────────

/**
 * Map a site: discover all URLs via sitemap + crawl, without fetching content.
 * Combines sitemap discovery with shallow link crawling.
 * Returns array of discovered URLs.
 */
export async function mapSite(baseUrl, opts = {}) {
  const maxUrls = opts.maxUrls || 200;

  // Phase 1: Sitemap discovery (fast, no browser needed)
  const sitemapUrls = await discoverUrls(baseUrl, { maxUrls });

  // Phase 2: Shallow crawl to find URLs not in sitemap
  const crawled = await crawl(baseUrl, {
    maxDepth: 1,
    maxPages: Math.min(10, maxUrls - sitemapUrls.length),
    sameDomain: true,
  });

  const crawledUrls = crawled.flatMap(r =>
    (r.links || []).map(l => l.href).filter(Boolean)
  );

  // Merge and deduplicate
  const allUrls = new Set([...sitemapUrls, ...crawledUrls]);

  // Filter to same domain
  const baseDomain = new URL(baseUrl).hostname.replace(/^www\./, '');
  const filtered = [...allUrls].filter(u => {
    try {
      return new URL(u).hostname.replace(/^www\./, '') === baseDomain;
    } catch { return false; }
  });

  return filtered.slice(0, maxUrls);
}
