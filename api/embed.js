import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { HARVESTED_HASHES } from './harvestedHashes.js';

// HMAC signer for PlayCDN playlist/segment proxy (prevents open-proxy / SSRF abuse while supporting rotating CDN hosts)
const PROXY_SECRET = process.env.EMBED_SIGN_SECRET || 'movius-playcdn-hmac-v1';

function signProxyUrl(rawUrl) {
  return crypto.createHmac('sha256', PROXY_SECRET).update(rawUrl).digest('base64url').slice(0, 24);
}

function isSafeHttpsUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    if (
      !h ||
      h === 'localhost' ||
      h === '::1' ||
      h.endsWith('.local') ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^169\.254\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isAuthorizedProxyUrl(rawUrl, sig) {
  if (!isSafeHttpsUrl(rawUrl)) return false;
  const host = new URL(rawUrl).hostname.toLowerCase();
  if (host === 'playcdn.de' || host.endsWith('.playcdn.de')) return true;
  if (!sig || typeof sig !== 'string') return false;
  const expected = signProxyUrl(rawUrl);
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

// In-memory runtime caches
const episodeCache = new Map();
const imdbCache = new Map();
const subCache = new Map();
let precomputedImdb = null;

function getPrecomputedImdbMap() {
  if (!precomputedImdb) {
    try {
      const jsonPath = path.join(process.cwd(), 'api', 'imdbMetadata.json');
      precomputedImdb = fs.existsSync(jsonPath)
        ? JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
        : {};
    } catch {
      precomputedImdb = {};
    }
  }
  return precomputedImdb;
}

// Genuine videonode hashes are base64url (20-26 chars, may contain '-' and '_', always mixed-case unlike lowercase slugs)
function isValidVideonodeHash(str) {
  if (!str || typeof str !== 'string') return false;
  const hash = str.split('/').pop().split('?')[0].trim();
  return /^[A-Za-z0-9_-]{20,26}$/.test(hash) && /[A-Z]/.test(hash);
}

// Extract clean base64url hash (including hyphens) from videonode URL or raw hash
function extractHash(urlOrHash) {
  if (!urlOrHash || typeof urlOrHash !== 'string') return '';
  const urlMatch = urlOrHash.match(/\/iframe3\/[^/]+\/([A-Za-z0-9_-]{20,26})(?:[/?#]|$)/i);
  if (urlMatch && isValidVideonodeHash(urlMatch[1])) return urlMatch[1];
  const trimmed = urlOrHash.split('?')[0].trim();
  if (isValidVideonodeHash(trimmed)) return trimmed;
  return '';
}

// Built-in verified high-speed seeds from harvested hashes
const KNOWN_EPISODE_HASHES = HARVESTED_HASHES;

export default async function handler(req, res) {
  const { action, url: queryUrl, sig, episode, server = 'p2p', t } = req.query;
  const startTime = Math.max(0, parseInt(String(t || '0'), 10) || 0);

  // Framing & CORS headers (open CORS only for WebVTT subtitles fetched by third-party players)
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (action === 'sub') {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader(
    'Content-Security-Policy',
    "frame-ancestors 'self' https://movius-nine.vercel.app http://localhost:* http://127.0.0.1:*"
  );
  res.setHeader('Permissions-Policy', 'fullscreen=*');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  // 1. ACTION: M3U8 Playlist Proxy & Segment Rewriter
  if (action === 'm3u8') {
    if (!queryUrl) return res.status(400).send('Missing url parameter');
    const targetM3u8 = decodeURIComponent(queryUrl);
    if (!isAuthorizedProxyUrl(targetM3u8, sig)) {
      return res.status(403).send('Forbidden upstream playlist');
    }

    try {
      const upstreamRes = await fetch(targetM3u8, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Referer': 'https://playcdn.de/',
          'Origin': 'https://playcdn.de',
        },
      });

      if (!upstreamRes.ok) {
        return res.status(upstreamRes.status).send('Failed to fetch upstream playlist');
      }

      const m3u8Text = await upstreamRes.text();
      // Rewrite segment URLs with HMAC signatures so only verified PlayCDN segments can be proxied
      const rewritten = m3u8Text.replace(/^(https?:\/\/[^\r\n]+)/gm, (match) => {
        const lineSig = signProxyUrl(match);
        if (match.includes('.m3u8')) {
          return `/api/embed?action=m3u8&url=${encodeURIComponent(match)}&sig=${lineSig}`;
        }
        return `/api/embed?action=segment&url=${encodeURIComponent(match)}&sig=${lineSig}`;
      });

      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return res.status(200).send(rewritten);
    } catch (err) {
      console.error('m3u8 proxy error:', err);
      return res.status(502).send('Error proxying m3u8 playlist');
    }
  }

  // 2. ACTION: Video Segment (MPEG-TS) Proxy with Edge Caching
  if (action === 'segment') {
    if (!queryUrl) return res.status(400).send('Missing url parameter');
    const targetSegment = decodeURIComponent(queryUrl);
    if (!isAuthorizedProxyUrl(targetSegment, sig)) {
      return res.status(403).send('Forbidden upstream segment');
    }

    try {
      const segRes = await fetch(targetSegment, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Referer': 'https://playcdn.de/',
          'Origin': 'https://playcdn.de',
        },
      });

      if (!segRes.ok) {
        return res.status(segRes.status).send('Failed to fetch upstream segment');
      }

      const arrayBuf = await segRes.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);

      res.setHeader('Content-Type', 'video/mp2t');
      res.setHeader('Content-Length', buffer.length);
      res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
      return res.status(200).send(buffer);
    } catch (err) {
      console.error('segment proxy error:', err);
      return res.status(502).send('Error proxying segment');
    }
  }

  // 2b. ACTION: Indonesian WebVTT Subtitle Proxy (CORS-safe, ad-stripped)
  if (action === 'sub') {
    const imdbId = String(req.query.imdb || '').trim();
    if (!/^tt\d+$/.test(imdbId)) {
      return res.status(400).send('Invalid imdb parameter');
    }
    const isSeries = String(req.query.type || 'movie').toLowerCase() === 'series';
    const season = Math.max(1, parseInt(String(req.query.season || '1'), 10) || 1);
    const epNum = Math.max(1, parseInt(String(req.query.ep || req.query.episode || '1'), 10) || 1);

    const vtt = await fetchCleanIndonesianVtt({ imdbId, isSeries, season, episode: epNum });
    if (!vtt) {
      return res.status(404).send('Indonesian subtitle not found');
    }
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=604800');
    return res.status(200).send(vtt);
  }

  // 3. ACTION: Resolve Stream and Render Player
  let targetUrl = queryUrl ? decodeURIComponent(queryUrl) : '';
  const cleanEpParam = episode ? decodeURIComponent(episode).trim() : '';

  // Infer server mode from explicit query param or upstream videonode host path
  let serverMode = req.query.server ? String(req.query.server).toLowerCase() : '';
  if (!serverMode) {
    if (targetUrl.includes('/iframe3/cast/')) serverMode = 'backup';
    else if (targetUrl.includes('/iframe3/hydrax/')) serverMode = 'mirror';
    else serverMode = 'p2p';
  }

  const slugFromUrl = targetUrl
    ? targetUrl.replace(/^https?:\/\/[^/]+\//, '').replace(/\/iframe3\/[^/]+\//, '').split('?')[0]
    : '';
  const slugTarget = cleanEpParam || (slugFromUrl && !isValidVideonodeHash(slugFromUrl) ? slugFromUrl : '');
  const directHash = extractHash(targetUrl);

  let cachedHashes;
  const getHashes = async () => {
    if (cachedHashes === undefined) {
      cachedHashes = slugTarget ? await resolveVideonodeHashesForEpisode(slugTarget) : null;
    }
    return cachedHashes;
  };
  const getP2pHash = async () => {
    const h = await getHashes();
    return h?.p2p || (targetUrl.includes('/p2p/') ? directHash : '') || (serverMode === 'p2p' ? directHash : '');
  };
  const getHydraxHash = async () => {
    const h = await getHashes();
    return h?.hydrax || (targetUrl.includes('/hydrax/') ? directHash : '');
  };

  const sendPlaycdn = async () => {
    const stream = await resolvePlaycdnStream(await getP2pHash());
    if (!stream) return false;
    const m3u8Sig = signProxyUrl(stream.fileUrl);
    const proxiedM3u8Url = `/api/embed?action=m3u8&url=${encodeURIComponent(stream.fileUrl)}&sig=${m3u8Sig}`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(renderCustomPlayer(proxiedM3u8Url, stream.title, stream.poster, serverMode, startTime));
    return true;
  };

  const sendAliveAbyss = async (badge) => {
    const abyssUrl = await resolveAliveAbyssUrl(await getHydraxHash());
    if (!abyssUrl) return false;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(renderIframePlayer(abyssUrl, badge));
    return true;
  };

  const sendImdbProvider = async (provider, badge) => {
    const imdbInfo = await resolveImdbForSlug(slugTarget);
    if (!imdbInfo) return false;
    const embedUrl = await buildSubIndoEmbedUrl(req, provider, imdbInfo);
    if (!embedUrl) return false;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.status(200).send(renderIframePlayer(embedUrl, badge));
    return true;
  };

  // Route per server with guaranteed Indonesian subtitles & automatic DMCA recovery
  if (serverMode === 'backup' || serverMode === 'cast') {
    // Server 2: VidSrc HD with Sub Indo (ds_lang=id + clean Indonesian WebVTT) -> fallback Abyss -> PlayCDN
    if (await sendImdbProvider('vidsrc', 'Server 2: VidSrc HD (Sub Indo)')) return;
    if (await sendAliveAbyss('Server 2: Abyss Mirror (Sub Indo)')) return;
    if (await sendPlaycdn()) return;
  } else if (serverMode === 'mirror' || serverMode === 'hydrax' || serverMode === 'multiembed') {
    // Server 3: AbyssPlayer (only when alive / non-DMCA) -> fallback VidFast Sub Indo -> VidSrc -> PlayCDN
    if (await sendAliveAbyss('Server 3: Hydrax (Abyss Mirror • Sub Indo)')) return;
    if (await sendImdbProvider('vidfast', 'Server 3: VidFast HD (Sub Indo)')) return;
    if (await sendImdbProvider('vidsrc', 'Server 3: VidSrc Mirror (Sub Indo)')) return;
    if (await sendPlaycdn()) return;
  } else if (serverMode === 'direct' || serverMode === 'vidsrc') {
    if (await sendImdbProvider('vidfast', 'Server 3: VidFast HD (Sub Indo)')) return;
    if (await sendImdbProvider('vidsrc', 'Server 3: VidSrc HD (Sub Indo)')) return;
    if (await sendPlaycdn()) return;
  } else {
    // Server 1: PlayCDN HLS VIP (Sub Indo) -> fallback alive Abyss -> VidSrc Sub Indo -> VidFast Sub Indo
    if (await sendPlaycdn()) return;
    if (await sendAliveAbyss('Server 1: Abyss Mirror (Sub Indo)')) return;
    if (await sendImdbProvider('vidsrc', 'Server 1: VidSrc HD (Sub Indo)')) return;
    if (await sendImdbProvider('vidfast', 'Server 1: VidFast HD (Sub Indo)')) return;
  }

  // Fallback player if resolution or stream was unavailable
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).send(renderFallbackPlayer(cleanEpParam || targetUrl, serverMode));
}

async function fetchVideonodeEmbed(host, hash) {
  if (!hash || !isValidVideonodeHash(hash)) return null;
  try {
    const apiRes = await fetch('https://videonode.de/api.php', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer': `https://videonode.de/iframe3/${host}/${hash}`,
        'Origin': 'https://videonode.de',
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      body: `host=${encodeURIComponent(host)}&id=${encodeURIComponent(hash)}`,
      signal: AbortSignal.timeout(5000),
    });
    if (!apiRes.ok) return null;
    const apiData = await apiRes.json();
    return apiData?.embedUrl || null;
  } catch (err) {
    console.warn(`videonode api.php (${host}) failed:`, err.message);
    return null;
  }
}

async function resolvePlaycdnStream(hash) {
  const embedUrl = await fetchVideonodeEmbed('p2p', hash);
  if (!embedUrl || !embedUrl.includes('playcdn.de')) return null;
  try {
    const slug = embedUrl.replace(/^https?:\/\/[^/]+\//, '').split('?')[0];
    const verifyRes = await fetch(`https://playcdn.de/verify/${slug}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': embedUrl,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!verifyRes.ok) return null;
    const verifyData = await verifyRes.json();
    if (!verifyData?.fileUrl) return null;
    return verifyData;
  } catch (err) {
    console.warn('playcdn verify failed:', err.message);
    return null;
  }
}

async function resolveAliveAbyssUrl(hash) {
  const embedUrl = await fetchVideonodeEmbed('hydrax', hash);
  if (!embedUrl) return null;
  try {
    // Reject DMCA takedowns and deleted videos before rendering iframe
    const checkRes = await fetch(embedUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!checkRes.ok) return null;
    const html = await checkRes.text();
    if (
      html.length < 2500 ||
      /take down by dmca|file not found|video not found|has been removed|404 not found/i.test(html)
    ) {
      return null;
    }
    return embedUrl;
  } catch {
    return null;
  }
}

async function resolveImdbForSlug(slug) {
  if (!slug || typeof slug !== 'string') return null;
  const cleanSlug = decodeURIComponent(slug).replace(/^\//, '').trim();
  if (!cleanSlug || isValidVideonodeHash(cleanSlug)) return null;

  const cacheKey = cleanSlug.toLowerCase();
  if (imdbCache.has(cacheKey)) return imdbCache.get(cacheKey);

  const epMatch = cleanSlug.match(/-season-(\d+)-episode-(\d+)/i) || cleanSlug.match(/-episode-(\d+)/i);
  const isSeriesSlug = Boolean(epMatch);
  const season = epMatch && epMatch[2] ? parseInt(epMatch[1], 10) : 1;
  const episode = epMatch && epMatch[2] ? parseInt(epMatch[2], 10) : (epMatch ? parseInt(epMatch[1], 10) : 1);

  // 0. Instant 0ms extraction when slug already carries a verified IMDb ID (e.g. a-minecraft-movie-2025-tt3566834)
  const directImdbMatch = cleanSlug.match(/(tt\d{7,9})/i);
  if (directImdbMatch) {
    const result = {
      imdbId: directImdbMatch[1].toLowerCase(),
      isSeries: isSeriesSlug,
      season,
      episode,
    };
    imdbCache.set(cacheKey, result);
    return result;
  }

  if (!cleanSlug.includes('-')) return null;

  const yearMatch = cleanSlug.match(/-(\d{4})$/);
  const slugYear = yearMatch ? parseInt(yearMatch[1], 10) : null;

  const seriesSlug = cleanSlug.replace(/-season-\d+-episode-\d+.*$/i, '').replace(/-episode-\d+.*$/i, '');
  const cleanTitle = seriesSlug.replace(/-\d{4}$/, '').replace(/[-_]+/g, ' ').trim();
  if (cleanTitle.length < 2) return null;

  // 1. Check precomputed IMDb metadata first (strict 'tt' + year validation)
  const metaMap = getPrecomputedImdbMap();
  const pre =
    metaMap[cleanSlug] ||
    metaMap[seriesSlug] ||
    metaMap[`${seriesSlug}-${slugYear}`] ||
    metaMap[cleanTitle.toLowerCase().replace(/\s+/g, '-')];
  if (
    pre?.imdbId &&
    /^tt\d+$/.test(pre.imdbId) &&
    (!slugYear || !pre.year || Math.abs(Number(pre.year) - slugYear) <= 1)
  ) {
    const result = { imdbId: pre.imdbId, isSeries: isSeriesSlug, season, episode };
    imdbCache.set(cacheKey, result);
    return result;
  }

  // 2. Live lookup via IMDb public suggestion endpoint
  try {
    const q = encodeURIComponent(cleanTitle.toLowerCase());
    const r = await fetch(`https://v3.sg.media-imdb.com/suggestion/x/${q}.json`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const data = await r.json();
    const candidates = (data?.d || []).filter(
      (x) =>
        x?.id &&
        /^tt\d+$/.test(x.id) &&
        ['movie', 'tvSeries', 'tvMiniSeries', 'tvMovie', 'feature', 'TV series'].includes(x.qid || x.q)
    );
    if (candidates.length === 0) return null;

    const isTv = (x) => ['tvSeries', 'tvMiniSeries', 'TV series'].includes(x.qid || x.q);
    const typeMatches = candidates.filter((x) => (isSeriesSlug ? isTv(x) : !isTv(x)));
    const pool = typeMatches.length > 0 ? typeMatches : candidates;

    const best =
      (slugYear && pool.find((x) => Number(x.y) === slugYear)) ||
      (slugYear && pool.find((x) => x.y && Math.abs(Number(x.y) - slugYear) <= 1)) ||
      pool[0];

    if (!best?.id) return null;
    const result = {
      imdbId: best.id,
      isSeries: isSeriesSlug || isTv(best),
      season,
      episode,
    };
    imdbCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

function getPublicOrigin(req) {
  const proto = String(req?.headers?.['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (!host || host.startsWith('localhost') || host.startsWith('127.0.0.1')) {
    return 'https://movius-nine.vercel.app';
  }
  return `${proto}://${host}`;
}

async function findIndonesianSubSource({ imdbId, isSeries, season, episode }) {
  const key = isSeries ? `${imdbId}:${season}:${episode}` : imdbId;
  if (subCache.has(key)) return subCache.get(key);

  const type = isSeries ? 'series' : 'movie';
  try {
    const r = await fetch(`https://opensubtitles-v3.strem.io/subtitles/${type}/${key}.json`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(3500),
    });
    if (r.ok) {
      const data = await r.json();
      const ind = (data?.subtitles || []).find(
        (s) => s?.url && ['ind', 'id', 'indonesian'].includes(String(s.lang || '').toLowerCase())
      );
      if (ind?.url) {
        subCache.set(key, ind.url);
        return ind.url;
      }
    }
  } catch {
    // Fall through
  }

  subCache.set(key, null);
  return null;
}

function srtToCleanVtt(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const normalized = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return '';
  if (normalized.startsWith('WEBVTT')) return normalized;

  const adPattern =
    /(min\s*depo|bonus\s*new\s*member|slot\s*gacor|judi\s*online|togel|daftar\s*sekarang|support\s*kami\s*agar|link\s*berikut|opensubtitles\.org|ads\s*by)/i;
  const blocks = normalized
    .split(/\n{2,}/)
    .filter((b) => b.trim() && !adPattern.test(b))
    .map((b) => b.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2'));

  return blocks.length > 0 ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : '';
}

async function fetchCleanIndonesianVtt(imdbInfo) {
  const sourceUrl = await findIndonesianSubSource(imdbInfo);
  if (!sourceUrl) return null;
  try {
    const r = await fetch(sourceUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return null;
    const raw = await r.text();
    return srtToCleanVtt(raw) || null;
  } catch {
    return null;
  }
}

async function buildSubIndoEmbedUrl(req, provider, imdbInfo) {
  const { imdbId, isSeries, season, episode } = imdbInfo;

  // VidFast natively resolves IMDb tt... IDs for both movies and TV shows (avoids stale Cinemeta TMDB IDs)
  if (provider === 'vidfast') {
    return isSeries
      ? `https://vidfast.vc/tv/${imdbId}/${season}/${episode}?sub=id`
      : `https://vidfast.vc/movie/${imdbId}?sub=id`;
  }

  const subSource = await findIndonesianSubSource(imdbInfo);
  const origin = getPublicOrigin(req);
  const subProxyUrl = subSource
    ? `${origin}/api/embed?action=sub&imdb=${encodeURIComponent(imdbId)}&type=${isSeries ? 'series' : 'movie'}${isSeries ? `&season=${season}&ep=${episode}` : ''}`
    : null;

  // Default: VidSrc HD with Indonesian subtitle default (ds_lang=id) + clean WebVTT injection
  const base = isSeries
    ? `https://vidsrc.me/embed/tv?imdb=${imdbId}&season=${season}&episode=${episode}`
    : `https://vidsrc.me/embed/movie?imdb=${imdbId}`;
  if (subProxyUrl) {
    return `${base}&ds_lang=id&sub_url=${encodeURIComponent(subProxyUrl)}&sub_label=Bahasa%20Indonesia&sub_lang=id`;
  }
  return `${base}&ds_lang=id,ms`;
}

/**
 * Resolves the genuine 22-character videonode streaming hashes (p2p, cast, hydrax) for any movie or episode
 */
async function resolveVideonodeHashesForEpisode(episodeSlug) {
  if (!episodeSlug) return null;
  const cleanEp = decodeURIComponent(episodeSlug).replace(/^\//, '').trim();
  const cacheKey = `resolved_hashes_${cleanEp}`;
  if (episodeCache.has(cacheKey)) {
    return episodeCache.get(cacheKey);
  }

  const epMatch = cleanEp.match(/-season-(\d+)-episode-(\d+)/i) || cleanEp.match(/-episode-(\d+)/i);
  const currentSeason = epMatch && epMatch[2] ? parseInt(epMatch[1], 10) : 1;
  const currentEpNum = epMatch && epMatch[2] ? epMatch[2] : (epMatch ? epMatch[1] : '1');
  const cleanBase = cleanEp.replace(/-\d{4}$/, '');
  const seriesBase = cleanBase.replace(/-season-\d+-episode-\d+.*$/i, '').replace(/-episode-\d+.*$/i, '');
  const yearMatch = cleanEp.match(/-(\d{4})$/);
  const year = yearMatch ? yearMatch[1] : '2026';

  const candidates = [
    cleanEp,
    `/${cleanEp}`,
    cleanBase,
    `/${cleanBase}`,
    `${seriesBase}-season-${currentSeason}-episode-${currentEpNum}-${year}`,
    `/${seriesBase}-season-${currentSeason}-episode-${currentEpNum}-${year}`,
    `${seriesBase}-season-${currentSeason}-episode-${currentEpNum}`,
  ];

  // Only allow Season 1 / bare series fallbacks when actually playing Season 1 (never map S2..S5 to S1 hashes)
  if (currentSeason === 1) {
    candidates.push(
      `${cleanBase}-season-1-episode-${currentEpNum}-${year}`,
      `/${cleanBase}-season-1-episode-${currentEpNum}-${year}`,
      `${cleanBase}-season-1-episode-${currentEpNum}-2026`,
      `${cleanBase}-season-1-episode-${currentEpNum}`,
      `${seriesBase}-season-1-episode-${currentEpNum}-2026`,
      `${cleanBase}-episode-${currentEpNum}`,
      `${seriesBase}-${year}`,
      `${seriesBase}-2026`,
      seriesBase
    );
  }

  // 1. Fast in-memory lookup from verified harvested hashes
  for (const cand of candidates) {
    const entry = KNOWN_EPISODE_HASHES[cand];
    if (entry) {
      const p2pHash = extractHash(entry.p2p || (typeof entry === 'string' ? entry : ''));
      const castHash = extractHash(entry.cast || '');
      const hydraxHash = extractHash(entry.hydrax || '');
      if (p2pHash || castHash || hydraxHash) {
        const result = {
          p2p: p2pHash && isValidVideonodeHash(p2pHash) ? p2pHash : null,
          cast: castHash && isValidVideonodeHash(castHash) ? castHash : null,
          hydrax: hydraxHash && isValidVideonodeHash(hydraxHash) ? hydraxHash : null,
        };
        episodeCache.set(cacheKey, result);
        return result;
      }
    }
  }

  // Skip slow 2.5s LK21/NontonDrama scrape for global IMDb slugs or multi-season episodes not in harvested hashes
  if (/(tt\d{7,9})/i.test(cleanEp) || currentSeason > 1) {
    episodeCache.set(cacheKey, null);
    return null;
  }

  // 2. Upstream live scrape fallback from LK21 and NontonDrama (parallel with 2.5s cap to stay under Vercel timeout)
  const crawlCandidates = [...new Set([
    `https://tv12.lk21official.cc/${cleanEp}`,
    `https://tv.nontondrama.vip/${cleanEp}`,
    `https://tv.nontondrama.vip/${seriesBase}-season-1-episode-${currentEpNum}-${year}`,
  ])];

  const scrapeResults = await Promise.allSettled(
    crawlCandidates.map(async (pageUrl) => {
      const res = await fetch(pageUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return null;

      const html = await res.text();
      const p2pMatch =
        html.match(/videonode\.de\/iframe3\/p2p\/([a-zA-Z0-9_\-]{22})/i) ||
        html.match(/data-url=["']https:\/\/videonode\.de\/iframe3\/p2p\/([a-zA-Z0-9_\-]{22})["']/i);
      const castMatch =
        html.match(/videonode\.de\/iframe3\/cast\/([a-zA-Z0-9_\-]{22})/i) ||
        html.match(/data-url=["']https:\/\/videonode\.de\/iframe3\/cast\/([a-zA-Z0-9_\-]{22})["']/i);
      const hydraxMatch =
        html.match(/videonode\.de\/iframe3\/hydrax\/([a-zA-Z0-9_\-]{22})/i) ||
        html.match(/data-url=["']https:\/\/videonode\.de\/iframe3\/hydrax\/([a-zA-Z0-9_\-]{22})["']/i);

      const p2p = p2pMatch && isValidVideonodeHash(p2pMatch[1]) ? p2pMatch[1] : null;
      const cast = castMatch && isValidVideonodeHash(castMatch[1]) ? castMatch[1] : null;
      const hydrax = hydraxMatch && isValidVideonodeHash(hydraxMatch[1]) ? hydraxMatch[1] : null;

      return p2p || cast || hydrax ? { p2p, cast, hydrax } : null;
    })
  );

  for (const r of scrapeResults) {
    if (r.status === 'fulfilled' && r.value) {
      episodeCache.set(cacheKey, r.value);
      return r.value;
    }
  }

  return null;
}

async function resolveVideonodeUrlForEpisode(episodeSlug) {
  const hashes = await resolveVideonodeHashesForEpisode(episodeSlug);
  return hashes?.p2p ? `https://videonode.de/iframe3/p2p/${hashes.p2p}` : null;
}

function getServerBadgeText(mode) {
  switch (mode) {
    case 'backup':
    case 'cast':
      return 'Server 2: VidSrc HD (Sub Indo)';
    case 'mirror':
    case 'hydrax':
      return 'Server 3: Abyss / VidFast (Sub Indo)';
    case 'direct':
      return 'Server 3: VidFast HD (Sub Indo)';
    case 'p2p':
    default:
      return 'Server 1: PlayCDN (HLS VIP • Sub Indo)';
  }
}

function renderIframePlayer(embedUrl, serverTitle) {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(serverTitle)}</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 100%; height: 100%; background: #000; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    #video-frame { width: 100%; height: 100%; border: 0; background: #000; display: block; }
    .status-badge { position: absolute; top: 12px; left: 12px; z-index: 5; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(16, 185, 129, 0.5); color: #a7f3d0; font-size: 11px; font-weight: 700; padding: 5px 12px; border-radius: 8px; backdrop-filter: blur(8px); display: flex; align-items: center; gap: 7px; pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.6); }
    .status-dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; box-shadow: 0 0 8px #10b981; }
  </style>
</head>
<body>
  <div class="status-badge">
    <div class="status-dot"></div>
    <span>${escapeHtml(serverTitle)}</span>
  </div>
  <iframe
    id="video-frame"
    src="${escapeHtml(embedUrl)}"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen *"
    allowfullscreen
    webkitallowfullscreen
    mozallowfullscreen
  ></iframe>
</body>
</html>`;
}

function renderCustomPlayer(proxiedM3u8Url, title = 'Video Player', poster = '', serverMode = 'p2p', startTime = 0) {
  const badgeText = getServerBadgeText(serverMode);

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.8/dist/hls.min.js"></script>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 100%; height: 100%; background: #000; overflow: hidden; display: flex; align-items: center; justify-content: center; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    #video-container { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; background: #000; }
    video { width: 100%; height: 100%; object-fit: contain; background: #000; outline: none; }
    .loading-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; background: rgba(0,0,0,0.85); color: #fff; z-index: 10; gap: 14px; transition: opacity 0.3s ease; }
    .spinner { width: 44px; height: 44px; border: 4px solid rgba(255,255,255,0.15); border-top-color: #e11d48; border-radius: 50%; animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .loading-text { font-size: 13px; font-weight: 600; color: #e2e8f0; letter-spacing: 0.3px; }
    .sub-badge { font-size: 11px; color: #34d399; background: rgba(52, 211, 153, 0.15); padding: 3px 8px; border-radius: 6px; border: 1px solid rgba(52, 211, 153, 0.3); }
    .status-badge { position: absolute; top: 12px; left: 12px; z-index: 5; background: rgba(15, 23, 42, 0.9); border: 1px solid rgba(225, 29, 72, 0.4); color: #fecdd3; font-size: 11px; font-weight: 700; padding: 5px 12px; border-radius: 8px; backdrop-filter: blur(8px); display: flex; align-items: center; gap: 7px; pointer-events: none; box-shadow: 0 4px 12px rgba(0,0,0,0.6); }
    .status-dot { width: 7px; height: 7px; border-radius: 50%; background: #e11d48; box-shadow: 0 0 8px #e11d48; }
    .play-overlay { position: absolute; inset: 0; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,0.4); z-index: 8; cursor: pointer; }
    .play-btn { width: 68px; height: 68px; border-radius: 50%; background: #e11d48; display: flex; align-items: center; justify-content: center; box-shadow: 0 8px 24px rgba(225,29,72,0.5); transition: transform 0.2s; }
    .play-btn:hover { transform: scale(1.1); }
    .play-icon { width: 0; height: 0; border-top: 14px solid transparent; border-bottom: 14px solid transparent; border-left: 22px solid #fff; margin-left: 5px; }
  </style>
</head>
<body>
  <div id="video-container">
    <div class="status-badge">
      <div class="status-dot"></div>
      <span>${escapeHtml(badgeText)}</span>
    </div>

    <video id="player" controls playsinline poster="${escapeHtml(poster)}"></video>

    <div id="play-overlay" class="play-overlay" onclick="triggerPlay()">
      <div class="play-btn">
        <div class="play-icon"></div>
      </div>
    </div>

    <div id="loading" class="loading-overlay">
      <div class="spinner"></div>
      <span class="loading-text">Menghubungkan stream video...</span>
      <span class="sub-badge">Subtitle Indonesia Otomatis</span>
    </div>
  </div>

  <script>
    const video = document.getElementById('player');
    const loading = document.getElementById('loading');
    const playOverlay = document.getElementById('play-overlay');
    const hlsUrl = "${proxiedM3u8Url}";
    const serverMode = "${serverMode}";
    const initialStartTime = ${Math.max(0, Number(startTime) || 0)};
    let isHidden = false;
    let didInitialSeek = false;
    let lastReportedAt = 0;

    function reportProgress(force) {
      const now = Date.now();
      if (!force && now - lastReportedAt < 5000) return;
      if (!video || !isFinite(video.duration) || video.duration <= 0) return;
      lastReportedAt = now;
      try {
        window.parent.postMessage(
          { type: 'movius_progress', currentTime: Math.floor(video.currentTime || 0), duration: Math.floor(video.duration) },
          '*'
        );
      } catch {}
    }

    function applyInitialSeek() {
      if (didInitialSeek || initialStartTime <= 5) return;
      if (isFinite(video.duration) && initialStartTime < video.duration - 10) {
        didInitialSeek = true;
        try { video.currentTime = initialStartTime; } catch {}
      }
    }

    window.addEventListener('message', function(e) {
      if (e.data && e.data.type === 'movius_seek' && typeof e.data.time === 'number') {
        didInitialSeek = true;
        try {
          video.currentTime = Math.max(0, e.data.time);
          reportProgress(true);
        } catch {}
      }
    });

    function hideLoading() {
      if (!isHidden && loading) {
        isHidden = true;
        loading.style.opacity = '0';
        setTimeout(() => { loading.style.display = 'none'; }, 300);
      }
    }

    function triggerPlay() {
      if (playOverlay) playOverlay.style.display = 'none';
      video.play().catch(() => {});
    }

    if (Hls.isSupported()) {
      const hlsConfig = {
        enableWorker: serverMode !== 'direct',
        lowLatencyMode: serverMode === 'backup',
        backBufferLength: serverMode === 'mirror' ? 90 : 60,
        maxBufferLength: serverMode === 'mirror' ? 60 : (serverMode === 'backup' ? 20 : 30),
        maxMaxBufferLength: serverMode === 'mirror' ? 120 : 60
      };

      const hls = new Hls(hlsConfig);
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, function() {
        hideLoading();
        const playPromise = video.play();
        if (playPromise !== undefined) {
          playPromise.catch(function() {
            // Autoplay blocked by browser policy: show play overlay
            if (playOverlay) playOverlay.style.display = 'flex';
          });
        }
      });

      hls.on(Hls.Events.ERROR, function(event, data) {
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              hls.recoverMediaError();
              break;
            default:
              hls.destroy();
              hideLoading();
              break;
          }
        }
      });

      setTimeout(() => {
        if (!isHidden) {
          hls.startLoad();
        }
      }, 4000);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', function() {
        hideLoading();
        video.play().catch(function() {
          if (playOverlay) playOverlay.style.display = 'flex';
        });
      });
    } else {
      hideLoading();
    }

    video.addEventListener('playing', () => { hideLoading(); if (playOverlay) playOverlay.style.display = 'none'; applyInitialSeek(); reportProgress(true); });
    video.addEventListener('loadedmetadata', () => { applyInitialSeek(); reportProgress(true); });
    video.addEventListener('timeupdate', () => reportProgress(false));
    video.addEventListener('pause', () => reportProgress(true));
    video.addEventListener('seeked', () => reportProgress(true));
    video.addEventListener('canplay', hideLoading);
    video.addEventListener('loadeddata', hideLoading);
  </script>
</body>
</html>`;
}

function renderFallbackPlayer(targetTitle = '', serverMode = 'p2p') {
  const cleanDisplay = String(targetTitle || 'Film / Episode')
    .replace(/^https?:\/\/[^/]+\//, '')
    .replace(/\/iframe3\/[^/]+\//, '')
    .replace(/-\d{4}$/, '')
    .replace(/[-_]/g, ' ')
    .trim();

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Sinkronisasi Jalur Streaming</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    html, body { width: 100%; height: 100%; background: #020617; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; }
    .card { background: rgba(15, 23, 42, 0.95); border: 1px solid rgba(225, 29, 72, 0.3); border-radius: 16px; padding: 28px 24px; max-width: 440px; text-align: center; color: #f8fafc; box-shadow: 0 16px 40px rgba(0,0,0,0.6); display: flex; flex-direction: column; align-items: center; gap: 14px; }
    .icon-box { width: 54px; height: 54px; border-radius: 50%; background: rgba(225, 29, 72, 0.15); border: 1px solid rgba(225, 29, 72, 0.4); display: flex; align-items: center; justify-content: center; color: #e11d48; font-size: 26px; }
    h2 { font-size: 16px; font-weight: 700; color: #fff; }
    p { font-size: 12px; color: #94a3b8; line-height: 1.5; }
    .title-pill { font-size: 11px; background: rgba(255,255,255,0.06); padding: 4px 10px; border-radius: 6px; color: #cbd5e1; font-weight: 600; }
    .btn { background: #e11d48; color: #fff; border: none; padding: 8px 18px; border-radius: 8px; font-weight: 600; font-size: 12px; cursor: pointer; transition: background 0.2s; }
    .btn:hover { background: #be123c; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon-box">▶</div>
    <h2>Menghubungkan Server Video</h2>
    <div class="title-pill">${escapeHtml(cleanDisplay)}</div>
    <p>Jalur streaming sedang disiapkan oleh sistem CDN. Silakan klik tombol di bawah untuk menyegarkan pemutar atau coba pilih server lain pada bilah pemutar.</p>
    <button class="btn" onclick="window.location.reload()">Muat Ulang Pemutar ↻</button>
  </div>
</body>
</html>`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
