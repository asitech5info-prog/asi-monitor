import { chromium } from 'playwright';
import {
  normalizeFacebookInputUrl,
  parseMetricToken,
  parseFacebookHtml
} from '../src/utils/facebookHtmlParser.js';

/**
 * Parse exact integer from raw text string
 */
function extractExactInteger(text) {
  if (!text) return 0;
  const match = text.match(/([\d,]+(?:\.\d+)?\s*[KMBkmb]?)\s*(?:followers?|likes?|people follow this|people like this)\b/i);
  if (match && match[1]) {
    const parsed = parseMetricToken(match[1]);
    if (parsed > 0) return parsed;
  }
  return 0;
}

/**
 * Scrape Facebook Page / Profile using Playwright headless browser
 */
export async function scrapeFacebookWithPlaywright(rawUrl) {
  const targetUrl = normalizeFacebookInputUrl(rawUrl);
  let browser = null;

  const hardTimeoutMs = 15000;
  let hardTimer;
  const timeoutGuard = new Promise((_, reject) => {
    hardTimer = setTimeout(() => reject(new Error('Playwright overall timeout')), hardTimeoutMs);
  });

  const runScrape = async () => {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu'
      ]
    });

    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 800 },
      locale: 'en-US',
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9'
      }
    });

    const page = await context.newPage();

    let followers = 0;
    let title = '';
    let pfp = '';
    let verified = false;
    let accessible = false;
    let resolvedUrl = targetUrl;

    // 1. Direct page/profile visit first (supports both Pages & personal/Pro-Mode Profiles)
    try {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
      await page.waitForTimeout(800);

      const content = await page.content();
      const parsed = parseFacebookHtml(content, '', page.url() || targetUrl);

      if (parsed.isUnavailable) {
        return {
          accessible: false,
          title: '',
          followers: 0,
          pfp: '',
          verified: false,
          url: targetUrl,
          isLive: false,
          source: 'playwright'
        };
      }

      title = parsed.title || '';
      followers = parsed.followers || 0;
      pfp = parsed.pfp || '';
      verified = parsed.verified;
      accessible = parsed.accessible;
      resolvedUrl = parsed.url || page.url() || targetUrl;

      if (followers === 0 && !parsed.noPublicCount) {
        const bodyText = await page.innerText('body').catch(() => '');
        followers = extractExactInteger(bodyText);
        if (followers > 0) accessible = true;
      }

      if (!verified) {
        verified = await page.$eval('[aria-label*="Verified"]', () => true).catch(() => false);
      }
    } catch (pageErr) {
      console.warn('[Playwright Page Attempt]:', pageErr.message);
    }

    // 2. Fallback to official embed plugin only if direct visit yielded 0 followers and wasn't unavailable/no-count
    if (followers === 0 && !accessible) {
      try {
        const pluginUrl = `https://www.facebook.com/plugins/page.php?href=${encodeURIComponent(targetUrl)}&show_facepile=true`;
        await page.goto(pluginUrl, { waitUntil: 'domcontentloaded', timeout: 6000 });
        const content = await page.content();
        const parsed = parseFacebookHtml(content, '', targetUrl);

        if (parsed.followers > 0) followers = parsed.followers;
        if (!title && parsed.title) title = parsed.title;
        if (!pfp && parsed.pfp) pfp = parsed.pfp;
        if (parsed.verified) verified = true;
        if (parsed.accessible) accessible = true;
      } catch (pluginErr) {
        console.warn('[Playwright Plugin Attempt]:', pluginErr.message);
      }
    }

    return {
      accessible,
      title,
      followers: followers > 0 ? followers : 0,
      pfp: pfp || '',
      verified,
      url: resolvedUrl,
      isLive: followers > 0,
      source: 'playwright'
    };
  };

  try {
    return await Promise.race([runScrape(), timeoutGuard]);
  } catch (err) {
    console.error('[Playwright Scraper Error]:', err.message);
    return null;
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}
