/**
 * Shared Facebook URL normalizer and HTML/metadata parser.
 * Used by both frontend (CapacitorHttp / web client) and backend (Express / Vite API).
 */

const TRACKING_PARAMS = new Set([
  'mibextid',
  'rdid',
  'share_url',
  'fbclid',
  'ref',
  'refsrc',
  'hr',
  'wtsid',
  '_rdr',
  'paipv',
  'eav',
  '__tn__',
  'locale',
  'locale2'
]);

const PROFILE_TAB_SEGMENTS = new Set([
  'reels',
  'videos',
  'photos',
  'about',
  'followers',
  'following',
  'friends',
  'mentions',
  'reviews',
  'community',
  'live_videos',
  'posts'
]);

const FB_HOSTS = new Set([
  'facebook.com',
  'www.facebook.com',
  'm.facebook.com',
  'mbasic.facebook.com',
  'touch.facebook.com',
  'web.facebook.com',
  'free.facebook.com',
  'mtouch.facebook.com',
  'd.facebook.com',
  'fb.com',
  'www.fb.com'
]);

/**
 * Decode common HTML entities without requiring a DOM environment.
 */
export function decodeHtmlEntities(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#039;|&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isNaN(code) ? '' : String.fromCodePoint(code);
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isNaN(code) ? '' : String.fromCodePoint(code);
    });
}

/**
 * Normalize any Facebook page, profile, share, or mobile URL into a clean HTTPS URL.
 */
export function normalizeFacebookInputUrl(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return '';
  let clean = rawInput.trim();
  if (!clean) return '';

  // Handle bare @username or username
  if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
    if (
      clean.includes('facebook.com') ||
      clean.includes('fb.com') ||
      clean.includes('fb.me') ||
      clean.includes('fb.watch')
    ) {
      clean = `https://${clean.replace(/^\/+/, '')}`;
    } else {
      clean = `https://www.facebook.com/${clean.replace(/^@+/, '').replace(/^\/+/, '')}`;
    }
  }

  // Upgrade http -> https so Android HttpURLConnection follows redirects properly
  clean = clean.replace(/^http:\/\//i, 'https://');

  try {
    let parsed = new URL(clean);

    // Unwrap Facebook outbound redirector l.facebook.com/l.php?u=...
    if ((parsed.hostname === 'l.facebook.com' || parsed.hostname === 'lm.facebook.com') && parsed.searchParams.has('u')) {
      const inner = parsed.searchParams.get('u');
      if (inner) {
        parsed = new URL(inner.replace(/^http:\/\//i, 'https://'));
      }
    }

    const hostLower = parsed.hostname.toLowerCase();
    if (FB_HOSTS.has(hostLower)) {
      parsed.hostname = 'www.facebook.com';
    }

    // Remove tracking parameters while preserving essential IDs (e.g. profile.php?id=...)
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_PARAMS.has(key.toLowerCase()) || key.startsWith('__cft__')) {
        parsed.searchParams.delete(key);
      }
    }

    // Normalize profile sub-tabs (/NASA/reels -> /NASA) while keeping /share/... and /people/... intact
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (
      segments.length === 2 &&
      !['share', 'people', 'pages', 'groups', 'events', 'watch'].includes(segments[0].toLowerCase()) &&
      PROFILE_TAB_SEGMENTS.has(segments[1].toLowerCase())
    ) {
      parsed.pathname = `/${segments[0]}`;
    } else if (segments.length > 0 && parsed.pathname !== '/') {
      parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    }

    return parsed.toString();
  } catch {
    return clean;
  }
}

/**
 * Convert a www.facebook.com URL to m.facebook.com for mobile SSR fallback.
 */
export function toMobileFacebookUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() === 'www.facebook.com' || parsed.hostname.toLowerCase() === 'facebook.com') {
      parsed.hostname = 'm.facebook.com';
    }
    return parsed.toString();
  } catch {
    return url.replace('://www.facebook.com', '://m.facebook.com');
  }
}

/**
 * Extract Graph API target identifier (numeric ID or username) from URL.
 */
export function extractGraphTarget(url) {
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has('id')) {
      return parsed.searchParams.get('id');
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length === 0) return '';
    if (parts[0].toLowerCase() === 'people' && parts.length >= 3) {
      return parts[2];
    }
    const last = parts[parts.length - 1];
    if (/^\d+$/.test(last)) return last;
    return parts[0];
  } catch {
    return '';
  }
}

/**
 * Parse a standalone metric string (e.g. "2,354", "48.2M", "150K") into an exact integer.
 */
export function parseMetricToken(rawText) {
  if (rawText === null || rawText === undefined) return 0;
  if (typeof rawText === 'number') return Math.round(rawText);
  const clean = String(rawText).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return 0;

  // Shorthand units (English K/M/B and Urdu/South-Asian localized plugin units)
  const kmbMatch = clean.match(/([\d.,]+)\s*([KMBkmb])\b/);
  if (kmbMatch) {
    const val = parseFloat(kmbMatch[1].replace(/,/g, ''));
    const unit = kmbMatch[2].toUpperCase();
    if (!Number.isNaN(val)) {
      if (unit === 'K') return Math.round(val * 1_000);
      if (unit === 'M') return Math.round(val * 1_000_000);
      if (unit === 'B') return Math.round(val * 1_000_000_000);
    }
  }

  // Exact integer with optional commas or European dot-thousands (e.g. 12,345 or 12.345)
  const dotThousands = clean.match(/^\d{1,3}(?:\.\d{3})+$/);
  if (dotThousands) {
    const num = parseInt(dotThousands[0].replace(/\./g, ''), 10);
    if (!Number.isNaN(num) && num >= 0) return num;
  }

  const numMatch = clean.match(/([\d,]+)/);
  if (numMatch) {
    const num = parseInt(numMatch[1].replace(/,/g, ''), 10);
    if (!Number.isNaN(num) && num >= 0) return num;
  }

  return 0;
}

/**
 * Extract <meta property|name="..."> content regardless of attribute order.
 */
export function extractMetaContent(html, attrName) {
  if (!html) return '';
  const escaped = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const p1 = new RegExp(
    `<meta\\b[^>]*?(?:property|name)\\s*=\\s*["']${escaped}["'][^>]*?content\\s*=\\s*(["'])([\\s\\S]*?)\\1`,
    'i'
  );
  const m1 = html.match(p1);
  if (m1 && m1[2]) return decodeHtmlEntities(m1[2].trim());

  const p2 = new RegExp(
    `<meta\\b[^>]*?content\\s*=\\s*(["'])([\\s\\S]*?)\\1[^>]*?(?:property|name)\\s*=\\s*["']${escaped}["']`,
    'i'
  );
  const m2 = html.match(p2);
  if (m2 && m2[2]) return decodeHtmlEntities(m2[2].trim());

  return '';
}

function extractCanonicalUrl(html, currentUrl) {
  const ogUrl = extractMetaContent(html, 'og:url');
  const linkMatch = html.match(/<link\b[^>]*?rel\s*=\s*["']canonical["'][^>]*?href\s*=\s*["']([^"']+)["']/i) ||
                    html.match(/<link\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*?rel\s*=\s*["']canonical["']/i);
  const candidate = decodeHtmlEntities(ogUrl || (linkMatch ? linkMatch[1] : '') || '');
  if (
    candidate &&
    candidate.includes('facebook.com') &&
    !/\/login|unified\/login_via|checkpoint/i.test(candidate)
  ) {
    return normalizeFacebookInputUrl(candidate);
  }
  return currentUrl;
}

function isGenericFbTitle(title) {
  if (!title) return true;
  const lower = title.trim().toLowerCase();
  return (
    lower === 'facebook' ||
    lower === 'error' ||
    lower === 'log in to facebook' ||
    lower === 'log into facebook' ||
    lower.startsWith('facebook – log in') ||
    lower.startsWith('facebook - log in') ||
    lower === 'page not found' ||
    lower === 'discover popular videos | facebook' ||
    lower === "this content isn't available right now"
  );
}

function cleanPageTitle(rawTitle) {
  if (!rawTitle) return '';
  let t = decodeHtmlEntities(rawTitle).trim();
  t = t.replace(/\s*\(@[^)]+\)\s*[•|]\s*Facebook.*$/i, '');
  t = t.replace(/\s*[•|]\s*Facebook.*$/i, '');
  return t.trim();
}

function extractFollowersFromText(text) {
  if (!text) return 0;

  // 1. Prefer explicit followers count
  const followerMatch = text.match(/([\d.,]+(?:\s*[KMBkmb])?)\s*(?:followers?|people follow this)\b/i);
  if (followerMatch && followerMatch[1]) {
    const val = parseMetricToken(followerMatch[1]);
    if (val > 0) return val;
  }

  // 2. "Followed by 12,345 people"
  const followedByMatch = text.match(/followed by\s*([\d.,]+(?:\s*[KMBkmb])?)/i);
  if (followedByMatch && followedByMatch[1]) {
    const val = parseMetricToken(followedByMatch[1]);
    if (val > 0) return val;
  }

  // 3. Fallback to likes if followers isn't present
  const likesMatch = text.match(/([\d.,]+(?:\s*[KMBkmb])?)\s*(?:likes?|people like this)\b/i);
  if (likesMatch && likesMatch[1]) {
    const val = parseMetricToken(likesMatch[1]);
    if (val > 0) return val;
  }

  return 0;
}

/**
 * Parse Facebook HTML from www.facebook.com, m.facebook.com, or plugins/page.php.
 * Returns { accessible, isLoginWall, title, followers, pfp, verified, url, isLive }.
 */
export function parseFacebookHtml(html, fallbackTitle = 'Facebook Page', currentUrl = '') {
  const empty = {
    accessible: false,
    isLoginWall: false,
    isUnavailable: false,
    noPublicCount: false,
    title: fallbackTitle,
    followers: 0,
    pfp: '',
    verified: false,
    url: currentUrl,
    isLive: false
  };

  if (!html || typeof html !== 'string' || html.length < 300) {
    return empty;
  }

  // Check for mobile/desktop login wall
  const ogTitleRaw = extractMetaContent(html, 'og:title');
  const twitterTitleRaw = extractMetaContent(html, 'twitter:title');
  const htmlTitleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const htmlTitleRaw = htmlTitleMatch ? decodeHtmlEntities(htmlTitleMatch[1]) : '';
  const ogDesc = extractMetaContent(html, 'og:description');
  const metaDesc = extractMetaContent(html, 'description');

  const isLoginWall =
    (/\/unified\/login_via\/app\//i.test(html) && !ogDesc.match(/followers?|likes?/i)) ||
    (isGenericFbTitle(ogTitleRaw || htmlTitleRaw) && /log in or sign up/i.test(ogTitleRaw || htmlTitleRaw || ogDesc));

  if (isLoginWall) {
    return { ...empty, isLoginWall: true };
  }

  // Detect Facebook's desktop 360KB unavailable/deleted page shell ("This content isn't available")
  const isUnavailable =
    !ogTitleRaw &&
    !ogDesc &&
    isGenericFbTitle(htmlTitleRaw) &&
    html.length > 50000;

  if (isUnavailable) {
    return { ...empty, isUnavailable: true };
  }

  // Extract title
  const embedTitleMatch =
    html.match(/ref=embed_page["'][^>]*>([^<]+)<\/a>/i) ||
    html.match(/<a[^>]*class=["'][^"']*_3-8w[^"']*["'][^>]*>([^<]+)<\/a>/i);
  const embedTitle = embedTitleMatch ? decodeHtmlEntities(embedTitleMatch[1]) : '';

  const candidateTitles = [
    ogTitleRaw,
    twitterTitleRaw,
    embedTitle,
    cleanPageTitle(htmlTitleRaw)
  ].filter(Boolean);

  let title = '';
  for (const cand of candidateTitles) {
    const cleaned = cleanPageTitle(cand);
    if (cleaned && !isGenericFbTitle(cleaned)) {
      title = cleaned;
      break;
    }
  }

  // Extract profile picture
  const ogImage = extractMetaContent(html, 'og:image');
  const embedImgMatch = html.match(/<img[^>]+class=["'][^"']*_1drn[^"']*["'][^>]+src=["']([^"']+)["']/i);
  const embedImg = embedImgMatch ? decodeHtmlEntities(embedImgMatch[1]) : '';
  let pfp = '';
  for (const img of [ogImage, embedImg]) {
    if (img && img.startsWith('http') && !/rsrc\.php|fb_icon|static\.xx\.fbcdn\.net/i.test(img)) {
      pfp = img;
      break;
    }
  }

  // Extract follower count
  let followers = 0;

  // 1. og:description and meta description (contains exact comma-separated counts!)
  for (const desc of [ogDesc, metaDesc]) {
    if (desc) {
      followers = extractFollowersFromText(desc);
      if (followers > 0) break;
    }
  }

  // 2. JSON-LD interactionStatistic
  if (followers === 0) {
    const jsonLdMatches = html.match(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi) || [];
    for (const block of jsonLdMatches) {
      const inner = block.replace(/<script[^>]*>|<\/script>/gi, '').trim();
      try {
        const parsed = JSON.parse(inner);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (item?.interactionStatistic) {
            const stats = Array.isArray(item.interactionStatistic) ? item.interactionStatistic : [item.interactionStatistic];
            for (const s of stats) {
              const count = Number(s?.userInteractionCount);
              if (count > 0) {
                followers = count;
                break;
              }
            }
          }
          if (!title && item?.name && !isGenericFbTitle(item.name)) {
            title = cleanPageTitle(item.name);
          }
          if (!pfp && item?.image) {
            const imgUrl = typeof item.image === 'string' ? item.image : item.image.url;
            if (imgUrl) pfp = imgUrl;
          }
          if (followers > 0) break;
        }
      } catch {
        // ignore invalid JSON-LD
      }
      if (followers > 0) break;
    }
  }

  // 3. SSR profile_social_context / JSON text nodes (handles Pro-mode profiles & new pages)
  if (followers === 0) {
    const jsonFollowerRegex = /"text"\s*:\s*"([\d.,]+\s*[KMBkmb]?)\s*(?:followers?|people follow this)"/gi;
    let m;
    while ((m = jsonFollowerRegex.exec(html)) !== null) {
      const val = parseMetricToken(m[1]);
      if (val > 0) {
        followers = val;
        break;
      }
    }
  }

  // 4. Classic plugins/page.php _1drq fallback
  if (followers === 0) {
    const drqMatch = html.match(/class=["']_1drq["'][^>]*>([^<]+)<\/div>/i);
    if (drqMatch && drqMatch[1]) {
      followers = extractFollowersFromText(decodeHtmlEntities(drqMatch[1])) || parseMetricToken(drqMatch[1]);
    }
  }

  // 5. Modern plugins/page.php JSON fallback ("followerCountFormatted":"12M" or Urdu crore/lakh)
  if (followers === 0) {
    const fmtMatch = html.match(/"followerCountFormatted"\s*:\s*"([^"]+)"/);
    if (fmtMatch && fmtMatch[1]) {
      let decoded = fmtMatch[1];
      try {
        decoded = JSON.parse(`"${fmtMatch[1]}"`);
      } catch {
        // use raw
      }
      const norm = decoded.replace(/\u00a0/g, ' ').trim();
      followers = parseMetricToken(norm);
      if (followers === 0) {
        const crore = norm.match(/([\d.,]+)\s*(?:\u06a9\u0631\u0648\u0691|crore)/i);
        const lakh = norm.match(/([\d.,]+)\s*(?:\u0644\u0627\u06a9\u06be|lakh)/i);
        const hazar = norm.match(/([\d.,]+)\s*(?:\u06c1\u0632\u0627\u0631)/i);
        if (crore) followers = Math.round(parseFloat(crore[1]) * 10_000_000);
        else if (lakh) followers = Math.round(parseFloat(lakh[1]) * 100_000);
        else if (hazar) followers = Math.round(parseMetricToken(hazar[1]) * 1_000);
      }
    }
  }

  // Extract verified status accurately
  const verified =
    /"show_verified_badge_on_profile"\s*:\s*true/.test(html) ||
    /aria-label=["']Verified["']/i.test(html) ||
    /\blabel=["']Verified["']/i.test(html) ||
    /\bB:"Verified"/.test(html) ||
    /"isVerified"\s*:\s*true/.test(html) ||
    html.includes('_5dzy');

  const resolvedUrl = extractCanonicalUrl(html, currentUrl);
  const accessible = Boolean(title || pfp || followers > 0);
  const noPublicCount =
    accessible &&
    followers === 0 &&
    /is on Facebook\.\s*Join Facebook to connect with/i.test(ogDesc || metaDesc || '');

  return {
    accessible,
    isLoginWall: false,
    isUnavailable: false,
    noPublicCount,
    title: title || fallbackTitle,
    followers,
    pfp,
    verified,
    url: resolvedUrl || currentUrl,
    isLive: followers > 0
  };
}

/**
 * Merge two parsed Facebook results, keeping the richest non-fallback metadata.
 */
export function mergeFacebookResults(base, incoming, fallbackTitle = 'Facebook Page') {
  if (!incoming) return base;
  if (!base) return incoming;
  const baseTitleValid = base.title && base.title !== fallbackTitle;
  const incomingTitleValid = incoming.title && incoming.title !== fallbackTitle;
  return {
    accessible: Boolean(base.accessible || incoming.accessible),
    isLoginWall: Boolean(base.isLoginWall && incoming.isLoginWall),
    isUnavailable: Boolean(base.isUnavailable && incoming.isUnavailable),
    noPublicCount: Boolean(base.noPublicCount || incoming.noPublicCount),
    title: incomingTitleValid ? incoming.title : (baseTitleValid ? base.title : fallbackTitle),
    followers: incoming.followers > 0 ? incoming.followers : base.followers,
    pfp: incoming.pfp || base.pfp || '',
    verified: Boolean(base.verified || incoming.verified),
    url: (incoming.followers > 0 ? incoming.url : '') || base.url || incoming.url || '',
    isLive: Boolean(incoming.followers > 0 || base.followers > 0)
  };
}

/**
 * Run candidate fetch tasks concurrently and resolve immediately if any returns followers > 0;
 * otherwise wait for all to settle and return the merged best result.
 */
export function raceForBestFacebookResult(tasks, fallbackTitle = 'Facebook Page', defaultUrl = '') {
  const initial = {
    accessible: false,
    isLoginWall: false,
    isUnavailable: false,
    noPublicCount: false,
    title: fallbackTitle,
    followers: 0,
    pfp: '',
    verified: false,
    url: defaultUrl,
    isLive: false
  };

  if (!tasks || tasks.length === 0) return Promise.resolve(initial);

  return new Promise((resolve) => {
    let settled = 0;
    let resolvedEarly = false;
    let sawUnavailable = false;
    let best = { ...initial };

    tasks.forEach((task) => {
      Promise.resolve(task)
        .then((res) => {
          if (resolvedEarly) return;
          if (res?.isUnavailable) sawUnavailable = true;
          if (res && !res.isLoginWall && !res.isUnavailable) {
            best = mergeFacebookResults(best, res, fallbackTitle);
            if (best.followers > 0) {
              resolvedEarly = true;
              resolve(best);
              return;
            }
          }
        })
        .catch(() => {
          // ignore individual endpoint errors
        })
        .finally(() => {
          settled++;
          if (!resolvedEarly && settled === tasks.length) {
            if (!best.accessible && sawUnavailable) {
              best.isUnavailable = true;
            }
            resolve(best);
          }
        });
    });
  });
}
