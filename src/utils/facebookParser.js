import axios from 'axios';
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import {
  normalizeFacebookInputUrl,
  toMobileFacebookUrl,
  extractGraphTarget,
  parseMetricToken,
  parseFacebookHtml,
  mergeFacebookResults,
  raceForBestFacebookResult
} from './facebookHtmlParser';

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
 * Clean and format human-readable title from Facebook URL or handle
 */
export function extractPageNameFromUrl(inputUrl) {
  if (!inputUrl) return 'Facebook Page';
  let clean = inputUrl.trim();

  try {
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      if (
        clean.includes('facebook.com') ||
        clean.includes('fb.com') ||
        clean.includes('fb.watch') ||
        clean.includes('fb.me')
      ) {
        clean = `https://${clean}`;
      } else {
        return clean.replace(/^@+/, '').split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      }
    }

    const parsed = new URL(clean);
    let pathname = parsed.pathname.replace(/^\/+|\/+$/g, '');

    if (parsed.searchParams.has('id')) {
      return `FB User ${parsed.searchParams.get('id').slice(-4)}`;
    }

    const parts = pathname.split('/').filter(Boolean);
    if (parts.length > 0) {
      let candidate = parts[parts.length - 1];
      if (/^\d+$/.test(candidate) && parts.length > 1) {
        candidate = parts[parts.length - 2];
      }
      if (/^(p|v|reel|reels|share|posts|videos|watch)$/i.test(candidate) && parts.length > 2) {
        candidate = parts[parts.length - 3] || parts[0];
      }

      candidate = decodeURIComponent(candidate)
        .replace(/[-_.]/g, ' ')
        .replace(/\b(pages|groups|profile|people|videos|reels?|share)\b/gi, '')
        .trim();

      if (candidate) {
        return candidate
          .split(' ')
          .filter(Boolean)
          .map(w => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');
      }
    }
    return 'Facebook Page';
  } catch {
    return clean.replace(/https?:\/\/(www\.|m\.|web\.)?facebook\.com\/?/i, '').replace(/[-_.]/g, ' ') || 'Facebook Page';
  }
}

/**
 * Generate fallback avatar URL
 */
export function generateAvatarUrl(title) {
  const cleanTitle = encodeURIComponent(title || 'FB');
  return `https://ui-avatars.com/api/?name=${cleanTitle}&background=1877F2&color=fff&size=256&bold=true`;
}

/**
 * Helper to parse followers string into exact integer (e.g. "2,354", "2354", "2354 followers")
 */
export function parseFollowerText(rawText) {
  return parseMetricToken(rawText);
}

function fetchWithTimeout(promise, ms = 10000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Network timeout')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function fetchNativeHtml(url, headers, timeoutMs = 8000) {
  const res = await fetchWithTimeout(
    CapacitorHttp.get({
      url,
      headers,
      connectTimeout: 6000,
      readTimeout: timeoutMs
    }),
    timeoutMs + 1000
  );
  if (!res || !res.data) return '';
  return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
}

/**
 * Fetch 100% Live Facebook Page / Profile Data
 * Uses native Android CapacitorHttp on device (bypasses CORS), or backend API in web dev.
 */
export async function fetchLiveFacebookData(inputUrl, metaToken = '') {
  const cleanUrl = normalizeFacebookInputUrl(inputUrl);
  const fallbackTitle = extractPageNameFromUrl(cleanUrl);

  // 1. If Meta Graph API Token is configured, query official Graph API
  if (metaToken && metaToken.trim().length > 10) {
    try {
      const target = extractGraphTarget(cleanUrl);
      if (target) {
        const graphUrl = `https://graph.facebook.com/v19.0/${encodeURIComponent(target)}?fields=name,followers_count,fan_count,picture.type(large)&access_token=${encodeURIComponent(metaToken.trim())}`;
        const res = await fetchWithTimeout(axios.get(graphUrl, { timeout: 7000 }), 8000);
        if (res?.data && !res.data.error) {
          const followers = res.data.followers_count || res.data.fan_count || 0;
          const title = res.data.name || fallbackTitle;
          const pfp = res.data.picture?.data?.url || generateAvatarUrl(title);
          return {
            accessible: true,
            title,
            followers,
            views: 0,
            pfp,
            verified: true,
            url: cleanUrl,
            isLive: followers > 0
          };
        }
      }
    } catch (e) {
      console.warn('[Meta Graph API]:', e.message);
    }
  }

  // 2. Native Android platform: race mobile + desktop direct endpoints concurrently (~1.5s-4s)
  if (Capacitor.isNativePlatform()) {
    const isShortOrShare = /\/share\/|fb\.me|fb\.watch/i.test(cleanUrl);
    const tasks = [];

    if (!isShortOrShare) {
      const mobUrl = toMobileFacebookUrl(cleanUrl);
      tasks.push(
        fetchNativeHtml(mobUrl, MOBILE_HEADERS, 7500).then((html) =>
          parseFacebookHtml(html, fallbackTitle, cleanUrl)
        )
      );
    }

    tasks.push(
      fetchNativeHtml(cleanUrl, DESKTOP_HEADERS, 9000).then((html) =>
        parseFacebookHtml(html, fallbackTitle, cleanUrl)
      )
    );

    let best = await raceForBestFacebookResult(tasks, fallbackTitle, cleanUrl);
    if (best.followers > 0) {
      return {
        ...best,
        views: 0,
        pfp: best.pfp || generateAvatarUrl(best.title)
      };
    }

    // 2c. Tertiary: Facebook Page Embed Plugin fallback (only if neither returned followers & wasn't noPublicCount)
    if (!best.noPublicCount && !best.isUnavailable) {
      try {
        const pluginUrl = `https://www.facebook.com/plugins/page.php?href=${encodeURIComponent(best.url || cleanUrl)}&show_facepile=true`;
        const pluginHtml = await fetchNativeHtml(pluginUrl, DESKTOP_HEADERS, 5000);
        const pluginParsed = parseFacebookHtml(pluginHtml, fallbackTitle, best.url || cleanUrl);
        best = mergeFacebookResults(best, pluginParsed, fallbackTitle);
      } catch (err) {
        console.warn('[Facebook Plugin Fetch Notice]:', err.message);
      }
    }

    return {
      ...best,
      views: 0,
      pfp: best.pfp || generateAvatarUrl(best.title),
      isLive: best.followers > 0
    };
  }

  // 3. Browser / Dev Mode: query backend API (/api/page-info)
  try {
    const apiUrl = `/api/page-info?url=${encodeURIComponent(cleanUrl)}`;
    const res = await fetchWithTimeout(axios.get(apiUrl, { timeout: 14000 }), 15000);
    if (
      res?.data &&
      typeof res.data === 'object' &&
      !Array.isArray(res.data) &&
      !res.data.error &&
      res.data.source !== 'simulated'
    ) {
      const hasFollowers = Number(res.data.followers) > 0;
      const accessible = Boolean(res.data.accessible || hasFollowers);
      if (hasFollowers || accessible) {
        const title = res.data.title || fallbackTitle;
        return {
          accessible,
          noPublicCount: Boolean(res.data.source === 'profile_no_public_count'),
          title,
          followers: Number(res.data.followers) || 0,
          views: res.data.views || 0,
          pfp: res.data.pfp || generateAvatarUrl(title),
          verified: Boolean(res.data.verified),
          url: res.data.url || cleanUrl,
          isLive: hasFollowers
        };
      }
    }
  } catch (err) {
    console.warn('[API Page Info Notice]:', err.message);
  }

  // Clean fallback (static/CORS-restricted web without backend)
  return {
    accessible: false,
    noPublicCount: false,
    title: fallbackTitle,
    followers: 0,
    views: 0,
    pfp: generateAvatarUrl(fallbackTitle),
    verified: false,
    url: cleanUrl,
    isLive: false
  };
}
