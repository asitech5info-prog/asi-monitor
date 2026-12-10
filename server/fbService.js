import axios from 'axios';
import { scrapeFacebookWithPlaywright } from './playwrightScraper.js';
import {
  normalizeFacebookInputUrl,
  toMobileFacebookUrl,
  parseMetricToken,
  parseFacebookHtml,
  mergeFacebookResults,
  raceForBestFacebookResult
} from '../src/utils/facebookHtmlParser.js';

const DESKTOP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1'
};

const MOBILE_HEADERS = {
  ...DESKTOP_HEADERS,
  'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
};

/**
 * Format raw numbers into human-readable strings (e.g., 24500 -> '24.5K', 1200000 -> '1.2M')
 */
export function formatMetric(num) {
  if (num === null || num === undefined) return '0';
  const n = Number(num);
  if (isNaN(n)) return String(num);
  if (n >= 1_000_000_000) {
    return (n / 1_000_000_000).toFixed(1).replace(/\.0$/, '') + 'B';
  }
  if (n >= 1_000_000) {
    return (n / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  }
  if (n >= 1_000) {
    return (n / 1_000).toFixed(1).replace(/\.0$/, '') + 'K';
  }
  return n.toLocaleString();
}

/**
 * Parse string like "489.2K", "1.2M", "54,200" into actual integer
 */
export function parseMetricNumber(str) {
  return parseMetricToken(str);
}

/**
 * Extract clean page / username handle from Facebook URL
 */
export function extractFbHandle(url) {
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
    const pathname = parsed.pathname.replace(/^\/+|\/+$/g, '');

    if (pathname.includes('profile.php') && parsed.searchParams.has('id')) {
      return `User_${parsed.searchParams.get('id')}`;
    }

    const parts = pathname.split('/').filter(Boolean);
    if (parts.length > 0) {
      let candidate = parts[parts.length - 1];
      if (/^\d+$/.test(candidate) && parts.length > 1) {
        candidate = parts[parts.length - 2];
      }
      return decodeURIComponent(candidate).replace(/[-_.]/g, ' ');
    }
    return 'Facebook Page';
  } catch {
    return url.replace(/https?:\/\/(www\.|m\.|web\.)?facebook\.com\/?/i, '').replace(/[-_.]/g, ' ') || 'Facebook Page';
  }
}

/**
 * Deterministic avatar fallback generator based on title
 */
export function getFallbackAvatar(name, index = 0) {
  const styles = ['bottts', 'identicon', 'shapes', 'thumbs'];
  const style = styles[index % styles.length];
  const encoded = encodeURIComponent(name || 'page');
  return `https://api.dicebear.com/7.x/${style}/svg?seed=${encoded}&backgroundColor=0f172a,1e293b`;
}

async function fetchHtml(url, headers, timeoutMs = 8000) {
  const response = await axios.get(url, {
    timeout: timeoutMs,
    maxRedirects: 6,
    headers,
    validateStatus: () => true
  });
  if (response.status >= 400 || !response.data) return '';
  return typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
}

/**
 * Scrape or fetch Facebook public page/profile metadata
 */
export async function fetchFacebookPageData(targetUrl) {
  const cleanUrl = normalizeFacebookInputUrl(targetUrl);
  const handle = extractFbHandle(cleanUrl);
  const formattedTitle =
    handle
      .split(' ')
      .filter(Boolean)
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ') || 'Facebook Page';

  const startedAt = Date.now();
  const isShortOrShare = /\/share\/|fb\.me|fb\.watch/i.test(cleanUrl);
  const tasks = [];

  // 1. Race mobile + desktop HTTP endpoints concurrently for sub-3s response
  if (!isShortOrShare) {
    const mobUrl = toMobileFacebookUrl(cleanUrl);
    tasks.push(
      fetchHtml(mobUrl, MOBILE_HEADERS, 6500)
        .then(html => parseFacebookHtml(html, formattedTitle, cleanUrl))
        .catch(() => null)
    );
  }

  tasks.push(
    fetchHtml(cleanUrl, DESKTOP_HEADERS, 8000)
      .then(html => parseFacebookHtml(html, formattedTitle, cleanUrl))
      .catch(() => null)
  );

  let best = await raceForBestFacebookResult(tasks, formattedTitle, cleanUrl);
  let source = best.followers > 0 ? 'facebook_live' : 'unavailable';

  // 2. Embed plugin fallback if HTTP didn't get followers and profile wasn't marked noPublicCount/unavailable
  if (best.followers === 0 && !best.noPublicCount && !best.isUnavailable && Date.now() - startedAt < 8500) {
    try {
      const pluginUrl = `https://www.facebook.com/plugins/page.php?href=${encodeURIComponent(best.url || cleanUrl)}&show_facepile=true`;
      const pluginHtml = await fetchHtml(pluginUrl, DESKTOP_HEADERS, 4000);
      const pluginParsed = parseFacebookHtml(pluginHtml, formattedTitle, best.url || cleanUrl);
      best = mergeFacebookResults(best, pluginParsed, formattedTitle);
      if (best.followers > 0) {
        source = 'facebook_plugin_live';
      }
    } catch (err) {
      console.warn(`[Plugin Scrape] ${cleanUrl}: ${err.message}`);
    }
  }

  // 3. Headless Playwright fallback ONLY if HTTP could not access page and enough budget remains
  if (best.followers === 0 && !best.accessible && !best.noPublicCount && !best.isUnavailable && Date.now() - startedAt < 6500) {
    try {
      const pwData = await scrapeFacebookWithPlaywright(best.url || cleanUrl);
      if (pwData && !pwData.isUnavailable) {
        best = mergeFacebookResults(best, pwData, formattedTitle);
        if (best.followers > 0) {
          source = 'playwright_live';
        }
      }
    } catch (pwErr) {
      console.warn(`[Playwright Fallback] ${cleanUrl}: ${pwErr.message}`);
    }
  }

  if (best.followers === 0 && best.accessible) {
    source = 'profile_no_public_count';
  }

  return {
    url: best.url || cleanUrl,
    title: best.title || formattedTitle,
    handle,
    pfp: best.pfp || getFallbackAvatar(best.title || formattedTitle),
    followers: best.followers || 0,
    views: 0,
    growth: 0,
    verified: Boolean(best.verified),
    accessible: Boolean(best.accessible),
    isLive: best.followers > 0,
    lastUpdated: new Date().toISOString(),
    source
  };
}
