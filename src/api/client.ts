import type { CatalogItem, SeriesDetail, EpisodeStream } from '../types/movie';

// Configurable API base URL, defaults to: https://movieapi-sage.vercel.app
const BASE_URL =
  (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL) ||
  'https://movieapi-sage.vercel.app';

// In-flight request deduplication map
const inFlightRequests = new Map<string, Promise<unknown>>();

// In-memory cache (TTL: 3 minutes)
interface CacheEntry<T> {
  data: T;
  timestamp: number;
}
const apiCache = new Map<string, CacheEntry<unknown>>();
const CACHE_TTL_MS = 3 * 60 * 1000;

function toTitleCase(str: string): string {
  return str
    .replace(/-\d{4}$/, '')
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

// Lazy-loaded fallback dataset + IMDb metadata (kept out of initial JS bundle!)
interface FallbackStore {
  data: any;
  imdbMap: Record<string, any>;
  allCatalogItemsMap: Map<string, CatalogItem>;
  allCatalogItems: CatalogItem[];
}
let fallbackStore: FallbackStore | null = null;
let fallbackStorePromise: Promise<FallbackStore> | null = null;

async function getFallbackStore(): Promise<FallbackStore> {
  if (fallbackStore) return fallbackStore;
  if (!fallbackStorePromise) {
    fallbackStorePromise = Promise.all([
      import('./fallbackData'),
      import('../../api/imdbMetadata.json'),
    ]).then(([fbMod, imdbMod]) => {
      const data = fbMod.FALLBACK_DATA;
      const imdbMap = (imdbMod.default || imdbMod) as Record<string, any>;
      const allCatalogItemsMap = new Map<string, CatalogItem>();
      const seenUniqueSlugs = new Set<string>();
      const allCatalogItems: CatalogItem[] = [];

      [
        ...(data.popular?.items || []),
        ...(data.latest?.items || []),
        ...(data.drakor?.items || []),
        ...(data.ongoing?.items || []),
        ...(data.completed?.items || []),
        ...(data.asian?.items || []),
        ...(data.west?.items || []),
      ].forEach((item: any) => {
        if (item && item.slug) {
          const raw = String(item.slug);
          const clean = raw.replace(/^\//, '');
          allCatalogItemsMap.set(raw, item as CatalogItem);
          allCatalogItemsMap.set(clean, item as CatalogItem);
          if (!seenUniqueSlugs.has(clean)) {
            seenUniqueSlugs.add(clean);
            allCatalogItems.push(item as CatalogItem);
          }
        }
      });

      fallbackStore = { data, imdbMap, allCatalogItemsMap, allCatalogItems };
      return fallbackStore;
    });
  }
  return fallbackStorePromise;
}

/**
 * Universal enricher that upgrades raw or scraped items with authentic IMDb data (when loaded)
 * and eliminates LK21 placeholder ratings (10 or >= 9.8).
 */
export function enrichCatalogItem(item: CatalogItem): CatalogItem {
  if (!item) return item;
  const rawSlug = String(item.slug || '');
  const cleanSlug = rawSlug.replace(/^\//, '').trim();
  const slugKey = cleanSlug.toLowerCase();
  const titleKey = (item.title || '').toLowerCase().replace(/[^a-z0-9]/g, '-');

  const imdbMap = fallbackStore?.imdbMap;
  const meta = imdbMap
    ? imdbMap[cleanSlug] || imdbMap[rawSlug] || imdbMap[slugKey] || imdbMap[titleKey]
    : null;

  const rawRating = Number(item.rating);
  const cleanItemRating = rawRating > 0 && rawRating < 9.8 ? rawRating : null;

  if (meta) {
    const metaRating = Number(meta.rating || meta.imdbRating);
    const validRating = metaRating > 0 && metaRating < 9.8 ? metaRating : cleanItemRating;

    return {
      ...item,
      slug: cleanSlug || item.slug,
      title: meta.title || item.title,
      poster:
        meta.poster && meta.poster.includes('amazon.com')
          ? meta.poster
          : item.poster || meta.poster,
      backdrop: meta.backdrop || item.backdrop || undefined,
      rating: validRating,
      imdbRating: validRating,
      imdbId: meta.imdbId || item.imdbId || undefined,
      synopsis: meta.synopsis || item.synopsis || undefined,
      director: meta.director || item.director || undefined,
      cast: meta.cast?.length ? meta.cast : item.cast || undefined,
      genres: meta.genres?.length ? meta.genres : item.genres,
    };
  }

  return {
    ...item,
    slug: cleanSlug || item.slug,
    rating: cleanItemRating,
    imdbRating: item.imdbId ? cleanItemRating : null,
  };
}

/**
 * Universal enricher for full series details to remove any mock placeholders
 */
export function enrichSeriesDetail(detail: SeriesDetail): SeriesDetail {
  if (!detail) return detail;
  const rawSlug = String(detail.slug || '');
  const cleanSlug = rawSlug.replace(/^\//, '').trim();
  const titleKey = (detail.title || '').toLowerCase().replace(/[^a-z0-9]/g, '-');

  const imdbMap = fallbackStore?.imdbMap;
  const meta = imdbMap
    ? imdbMap[cleanSlug] || imdbMap[rawSlug] || imdbMap[titleKey]
    : null;

  const metaRating = Number(meta?.rating || meta?.imdbRating);
  const rawRating = Number(detail.rating);
  const validRating =
    metaRating > 0 && metaRating < 9.8
      ? metaRating
      : rawRating > 0 && rawRating < 9.8
      ? rawRating
      : null;

  const rawDirector = meta?.director || detail.metadata?.director;
  const validDirector =
    rawDirector && !['sutradara pilihan', 'sutradara', 'pilihan', 'unknown', '-'].includes(rawDirector.toLowerCase())
      ? rawDirector
      : undefined;

  const rawCast = meta?.cast?.length ? meta.cast : detail.metadata?.cast || [];
  const validCast = (rawCast as string[]).filter(
    (c: string) => !['pemeran utama', 'bintang film', 'bintang tamu', 'unknown'].includes(c.toLowerCase())
  );

  const isDrakor =
    detail.metadata?.genres?.some((g) => ['drakor', 'drama korea'].includes(g.toLowerCase())) ||
    cleanSlug.includes('drakor');

  const rawCountry = meta?.country || detail.metadata?.country;
  const validCountry = isDrakor
    ? 'Korea Selatan'
    : rawCountry && !['korea selatan'].includes(rawCountry.toLowerCase())
    ? rawCountry
    : undefined;

  const validSynopsis =
    meta?.synopsis ||
    (detail.synopsis && !detail.synopsis.includes('menyajikan tayangan sinematik lengkap')
      ? detail.synopsis
      : 'Sinopsis resmi belum tersedia untuk judul ini. Tayangan ini dapat langsung Anda tonton secara penuh beresolusi Full HD dengan subtitle Bahasa Indonesia.');

  const validPoster =
    meta?.poster && meta.poster.includes('amazon.com')
      ? meta.poster
      : detail.poster || meta?.poster || '';

  return {
    ...detail,
    title: meta?.title || detail.title,
    poster: validPoster,
    backdrop: meta?.backdrop || detail.backdrop || validPoster,
    rating: validRating,
    imdbRating: validRating,
    imdbId: meta?.imdbId || detail.imdbId || undefined,
    synopsis: validSynopsis,
    metadata: {
      ...detail.metadata,
      director: validDirector,
      cast: validCast.length > 0 ? validCast : undefined,
      country: validCountry,
      genres: meta?.genres?.length ? meta.genres : detail.metadata?.genres,
    },
  };
}

/**
 * Clean fetch wrapper with deduplication, in-memory caching,
 * fast 3.5s timeout, and comprehensive resilient fallback.
 */
export async function apiClient<T>(
  endpoint: string,
  options?: {
    params?: Record<string, string | number | undefined>;
    signal?: AbortSignal;
    skipCache?: boolean;
    fallbackKey?: string;
  }
): Promise<T> {
  // Construct clean URL with search params
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const url = new URL(`${BASE_URL}${cleanEndpoint}`);

  if (options?.params) {
    Object.entries(options.params).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.append(k, String(v));
      }
    });
  }

  const cacheKey = url.toString();

  // Check in-memory cache
  if (!options?.skipCache) {
    const cached = apiCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return cached.data as T;
    }
  }

  // Deduplicate in-flight requests
  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey) as Promise<T>;
  }

  const fetchPromise = (async () => {
    // 5.5-second timeout controller (allows Vercel cold start + live Cinemeta hybrid enrichment)
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => {
      timeoutController.abort();
    }, 5500);

    // Merge consumer signal with timeout
    if (options?.signal) {
      options.signal.addEventListener('abort', () => timeoutController.abort(), { once: true });
    }

    try {
      const response = await fetch(url.toString(), {
        signal: timeoutController.signal,
        headers: {
          Accept: 'application/json',
        },
      });

      clearTimeout(timeoutTimer);

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const json = await response.json();

      // Check if API returned an error object like { success: false, error: ... }
      if (json && json.success === false && json.error) {
        throw new Error(json.error);
      }

      // Normalize episode payload between parentSeries and series
      if (cleanEndpoint.includes('/episode/') && json && json.results) {
        const r = json.results as Record<string, unknown>;
        if (!r.series && r.parentSeries) {
          r.series = r.parentSeries;
        }
        if (!r.slug && r.episodeSlug) {
          r.slug = r.episodeSlug;
        }
        if (r.navigation && typeof r.navigation === 'object') {
          const nav = r.navigation as Record<string, unknown>;
          if (!nav.previous && nav.prevEpisode) {
            nav.previous = nav.prevEpisode;
          }
          if (!nav.next && nav.nextEpisode) {
            nav.next = nav.nextEpisode;
          }
        }
      }

      // Automatically enrich all items and results with authentic IMDb metadata
      if (json && typeof json === 'object') {
        const obj = json as Record<string, unknown>;
        if (Array.isArray(obj.items)) {
          obj.items = (obj.items as CatalogItem[]).map(enrichCatalogItem);
        } else if (Array.isArray(obj.results)) {
          obj.results = (obj.results as CatalogItem[]).map(enrichCatalogItem);
        } else if (
          obj.results &&
          typeof obj.results === 'object' &&
          cleanEndpoint.includes('/series/')
        ) {
          obj.results = enrichSeriesDetail(obj.results as SeriesDetail);
        }
      }

      // Save to cache
      apiCache.set(cacheKey, {
        data: json,
        timestamp: Date.now(),
      });

      return json as T;
    } catch (err: unknown) {
      clearTimeout(timeoutTimer);

      // If consumer manually aborted (not timeout), re-throw
      if (
        err instanceof DOMException &&
        err.name === 'AbortError' &&
        options?.signal?.aborted
      ) {
        throw err;
      }

      console.warn(`[API] Remote call for ${cleanEndpoint} failed or timed out. Falling back to local data.`);

      // Attempt graceful fallback from lazy-loaded local verified dataset
      const fallback = await resolveFallback<T>(cleanEndpoint, options?.params, options?.fallbackKey);
      if (fallback) {
        return fallback;
      }

      throw err;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, fetchPromise);
  return fetchPromise;
}

/**
 * Helper to paginate and deduplicate catalog items cleanly
 */
function paginateCatalogList<T>(items: CatalogItem[], page: string | number = 1, perPage = 24): T {
  const parsedPage = Math.max(1, typeof page === 'number' ? page : parseInt(String(page), 10) || 1);
  const seen = new Set<string>();
  const uniqueItems = items.filter((item) => {
    const clean = String(item?.slug || '').replace(/^\//, '');
    if (!clean || seen.has(clean)) return false;
    seen.add(clean);
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(uniqueItems.length / perPage));
  const currentPage = Math.min(parsedPage, totalPages);
  const startIndex = (currentPage - 1) * perPage;
  const paged = uniqueItems.slice(startIndex, startIndex + perPage).map(enrichCatalogItem);

  return {
    success: true,
    page: currentPage,
    totalPages,
    count: paged.length,
    totalCount: uniqueItems.length,
    items: paged,
  } as unknown as T;
}

/**
 * Lightweight live Cinemeta fallback helpers (used only if backend API times out or is unavailable)
 */
const CINEMETA_ORIGIN = 'https://v3-cinemeta.strem.io';

function extractImdbIdFromSlug(str: string): string | null {
  const m = String(str || '').match(/(tt\d{7,9})/i);
  return m ? m[1].toLowerCase() : null;
}

function buildCinemetaGlobalSlug(title: string, year: number | null, imdbId: string): string {
  const kebab = String(title || 'title')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return [kebab || 'title', year && year > 1900 ? String(year) : '', imdbId.toLowerCase()]
    .filter(Boolean)
    .join('-');
}

function mapCinemetaMetaToItem(meta: any, defaultType: 'movie' | 'series'): CatalogItem | null {
  if (!meta?.id || !/^tt\d{7,9}$/i.test(meta.id) || !meta.name) return null;
  const imdbId = String(meta.id).toLowerCase();
  const isSeries = meta.type === 'series' || defaultType === 'series';
  const yearMatch = String(meta.releaseInfo || meta.year || '').match(/(19\d{2}|20\d{2})/);
  const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
  const rawRating = parseFloat(meta.imdbRating);
  const rating = !isNaN(rawRating) && rawRating > 0 && rawRating < 9.8 ? rawRating : null;
  return {
    title: meta.name,
    slug: buildCinemetaGlobalSlug(meta.name, year, imdbId),
    poster: meta.poster || `https://images.metahub.space/poster/medium/${imdbId}/img`,
    backdrop: meta.background || `https://images.metahub.space/background/medium/${imdbId}/img`,
    rating,
    imdbRating: rating,
    imdbId,
    year,
    isSeries,
    isMovie: !isSeries,
    type: isSeries ? 'series' : 'movie',
    isComplete: isSeries ? !String(meta.releaseInfo || '').trim().endsWith('–') : true,
    genres: Array.isArray(meta.genres) && meta.genres.length > 0 ? meta.genres : [isSeries ? 'Drama' : 'Movie'],
    synopsis: meta.description || undefined,
    source: 'cinemeta',
  };
}

async function fetchCinemetaDetailFallback(
  imdbId: string,
  slugOverride?: string,
  preferredType: 'movie' | 'series' = 'series'
): Promise<SeriesDetail | null> {
  const types: ('movie' | 'series')[] = preferredType === 'movie' ? ['movie', 'series'] : ['series', 'movie'];
  let meta: any = null;
  for (const t of types) {
    try {
      const r = await fetch(`${CINEMETA_ORIGIN}/meta/${t}/${imdbId}.json`);
      if (!r.ok) continue;
      const j = await r.json();
      if (j?.meta?.name) {
        meta = j.meta;
        break;
      }
    } catch {
      // Try alternate type
    }
  }
  if (!meta) return null;

  const isSeries = meta.type === 'series' || (Array.isArray(meta.videos) && meta.videos.length > 0);
  const yearMatch = String(meta.releaseInfo || meta.year || '').match(/(19\d{2}|20\d{2})/);
  const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
  const cleanSlug = (slugOverride || buildCinemetaGlobalSlug(meta.name, year, imdbId)).replace(/^\/+/, '');
  const baseSlug = cleanSlug.replace(/-\d{4}$/, '');
  const useImdbFormat = Boolean(extractImdbIdFromSlug(cleanSlug));
  const rawRating = parseFloat(meta.imdbRating);
  const rating = !isNaN(rawRating) && rawRating > 0 && rawRating < 9.8 ? rawRating : null;
  const poster = meta.poster || `https://images.metahub.space/poster/medium/${imdbId}/img`;
  const backdrop = meta.background || `https://images.metahub.space/background/medium/${imdbId}/img`;

  if (!isSeries) {
    return {
      title: meta.name,
      fullTitle: year ? `${meta.name} (${year})` : meta.name,
      slug: cleanSlug,
      isMovie: true,
      poster,
      backdrop,
      rating,
      imdbId,
      imdbRating: rating,
      year,
      synopsis: meta.description || 'Sinopsis resmi belum tersedia untuk judul ini.',
      metadata: {
        director: Array.isArray(meta.director) ? meta.director[0] : undefined,
        cast: Array.isArray(meta.cast) ? meta.cast.slice(0, 8) : undefined,
        genres: Array.isArray(meta.genres) && meta.genres.length ? meta.genres : ['Movie'],
        country: meta.country ? String(meta.country).split(',')[0].trim() : undefined,
        totalSeasons: 1,
        totalEpisodes: 1,
        status: 'Full Movie',
      },
      seasons: [
        {
          season: 1,
          totalEpisodes: 1,
          episodes: [{ season: 1, episodeNumber: 1, title: `${meta.name} (Full Movie)`, slug: cleanSlug }],
        },
      ],
    };
  }

  const seasonMap = new Map<number, Map<number, { season: number; episodeNumber: number; title: string; slug: string }>>();
  for (const v of meta.videos || []) {
    const s = Number(v.season);
    const e = Number(v.episode ?? v.number);
    if (!Number.isInteger(s) || s <= 0 || !Number.isInteger(e) || e <= 0) continue;
    if (!seasonMap.has(s)) seasonMap.set(s, new Map());
    const epMap = seasonMap.get(s)!;
    if (epMap.has(e)) continue;
    const epName = String(v.name || v.title || '').trim();
    epMap.set(e, {
      season: s,
      episodeNumber: e,
      title: epName && !/^episode\s*\d+$/i.test(epName) ? `Ep ${e}: ${epName}` : `${meta.name} S${s} Episode ${e}`,
      slug: useImdbFormat
        ? `${cleanSlug}-season-${s}-episode-${e}`
        : `${baseSlug}-season-${s}-episode-${e}${year ? `-${year}` : ''}`,
    });
  }

  const seasons = Array.from(seasonMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([seasonNum, epMap]) => {
      const episodes = Array.from(epMap.values()).sort((a, b) => a.episodeNumber - b.episodeNumber);
      return { season: seasonNum, totalEpisodes: episodes.length, episodes };
    });

  const totalEpisodes = seasons.reduce((acc, s) => acc + s.totalEpisodes, 0) || 1;
  return {
    title: meta.name,
    fullTitle: year ? `${meta.name} (${year})` : meta.name,
    slug: cleanSlug,
    isMovie: false,
    poster,
    backdrop,
    rating,
    imdbId,
    imdbRating: rating,
    year,
    synopsis: meta.description || 'Sinopsis resmi belum tersedia untuk judul ini.',
    metadata: {
      director: Array.isArray(meta.director) ? meta.director[0] : undefined,
      cast: Array.isArray(meta.cast) ? meta.cast.slice(0, 8) : undefined,
      genres: Array.isArray(meta.genres) && meta.genres.length ? meta.genres : ['Drama'],
      country: meta.country ? String(meta.country).split(',')[0].trim() : undefined,
      totalSeasons: seasons.length || 1,
      totalEpisodes,
      status: String(meta.releaseInfo || '').trim().endsWith('–') ? 'Ongoing' : 'Completed',
    },
    seasons,
  };
}

/**
 * Resolves comprehensive static snapshot data (lazy-loaded on demand) when remote API
 * encounters Cloudflare 403 blocks, downtime, or network latency.
 */
async function resolveFallback<T>(
  endpoint: string,
  params?: Record<string, string | number | undefined>,
  fallbackKey?: string
): Promise<T | null> {
  const { data: FALLBACK_DATA, imdbMap: imdbMetadata, allCatalogItemsMap, allCatalogItems } =
    await getFallbackStore();
  const page = params?.page ? parseInt(String(params.page), 10) : 1;

  // 0. Combinable Browse (category + genre + country + year, including global-movies & global-series)
  if (endpoint.includes('/browse')) {
    const cat = String(params?.category || 'popular').toLowerCase();
    const genre = String(params?.genre || '').toLowerCase().trim();
    const country = String(params?.country || '').toLowerCase().trim();
    const yearNum = params?.year ? parseInt(String(params.year), 10) : null;

    if (cat === 'global-movies' || cat === 'global-series') {
      const cType: 'movie' | 'series' = cat === 'global-series' ? 'series' : 'movie';
      const capGenre = genre ? (genre === 'sci-fi' ? 'Sci-Fi' : genre.replace(/^\w/, (c) => c.toUpperCase())) : '';
      const genreSeg = capGenre ? `/genre=${encodeURIComponent(capGenre)}` : '';
      try {
        const r = await fetch(`${CINEMETA_ORIGIN}/catalog/${cType}/top${genreSeg}.json`);
        if (r.ok) {
          const j = await r.json();
          let list = ((j?.metas || []) as any[])
            .map((m) => mapCinemetaMetaToItem(m, cType))
            .filter(Boolean) as CatalogItem[];
          if (yearNum && !isNaN(yearNum)) {
            list = list.filter((i) => Number(i.year) === yearNum);
          }
          return paginateCatalogList<T>(list, page);
        }
      } catch {
        // Fall through to local catalog
      }
    }

    const isMov = (item: CatalogItem) =>
      item.isMovie === true ||
      (item.isSeries !== true &&
        !String(item.slug || '').includes('-season-') &&
        !String(item.slug || '').includes('-episode-') &&
        !(typeof item.episode === 'number' && item.episode > 1) &&
        (item.source === 'tv12.lk21official.cc' || Boolean(item.url?.includes('lk21')) || item.isSeries === false));

    let list: CatalogItem[];
    switch (cat) {
      case 'movies':
        list = allCatalogItems.filter(isMov);
        break;
      case 'series':
        list = allCatalogItems.filter((i) => !isMov(i));
        break;
      case 'latest':
        list = (FALLBACK_DATA.latest.items as CatalogItem[]) || allCatalogItems;
        break;
      case 'drakor':
        list = (FALLBACK_DATA.drakor.items as CatalogItem[]) || [];
        break;
      case 'ongoing':
        list = (FALLBACK_DATA.ongoing.items as CatalogItem[]) || [];
        break;
      case 'completed':
        list = (FALLBACK_DATA.completed.items as CatalogItem[]) || [];
        break;
      case 'asian':
        list = (FALLBACK_DATA.asian.items as CatalogItem[]) || [];
        break;
      case 'west':
        list = (FALLBACK_DATA.west.items as CatalogItem[]) || [];
        break;
      case 'popular':
      default:
        list = genre || country || yearNum ? allCatalogItems : ((FALLBACK_DATA.popular.items as CatalogItem[]) || allCatalogItems);
        break;
    }

    if (genre) {
      list = list.filter((i) => i.genres?.some((g) => g.toLowerCase().includes(genre)));
    }
    if (country) {
      const drakorSet = new Set((FALLBACK_DATA.drakor.items as CatalogItem[]).map((i) => String(i.slug).replace(/^\//, '')));
      const westSet = new Set((FALLBACK_DATA.west.items as CatalogItem[]).map((i) => String(i.slug).replace(/^\//, '')));
      const asianSet = new Set((FALLBACK_DATA.asian.items as CatalogItem[]).map((i) => String(i.slug).replace(/^\//, '')));
      list = list.filter((i) => {
        const s = String(i.slug || '').replace(/^\//, '');
        if (country.includes('korea')) return drakorSet.has(s);
        if (['usa', 'uk', 'canada', 'france', 'germany', 'spain'].includes(country)) return westSet.has(s);
        if (['japan', 'china', 'thailand', 'taiwan', 'india', 'hong-kong', 'malaysia', 'philippines'].includes(country)) return asianSet.has(s);
        return true;
      });
    }
    if (yearNum && !isNaN(yearNum)) {
      list = list.filter((i) => Number(i.year) === yearNum);
    }

    return paginateCatalogList<T>(list, page);
  }

  // 1. Rilis Terbaru
  if (endpoint.includes('/latest')) {
    return paginateCatalogList<T>(FALLBACK_DATA.latest.items as CatalogItem[], page);
  }

  // 2. Populer / Top
  if (endpoint.includes('/popular')) {
    return paginateCatalogList<T>(FALLBACK_DATA.popular.items as CatalogItem[], page);
  }

  // 3. Drama Korea
  if (endpoint.includes('/drakor')) {
    return paginateCatalogList<T>(FALLBACK_DATA.drakor.items as CatalogItem[], page);
  }

  // 4. Ongoing Series
  if (endpoint.includes('/ongoing')) {
    return paginateCatalogList<T>(FALLBACK_DATA.ongoing.items as CatalogItem[], page);
  }

  // 5. Completed / Tamat
  if (endpoint.includes('/completed')) {
    return paginateCatalogList<T>(FALLBACK_DATA.completed.items as CatalogItem[], page);
  }

  // 6. Asian Series
  if (endpoint.includes('/asian')) {
    return paginateCatalogList<T>(FALLBACK_DATA.asian.items as CatalogItem[], page);
  }

  // 7. Western Series
  if (endpoint.includes('/west')) {
    return paginateCatalogList<T>(FALLBACK_DATA.west.items as CatalogItem[], page);
  }

  // 8. Filter Genre
  if (endpoint.includes('/genre/')) {
    const genreSlug = decodeURIComponent(endpoint.split('/genre/')[1]?.split('?')[0] || '').toLowerCase();
    const matched = allCatalogItems.filter((item) =>
      item.genres?.some((g) => g.toLowerCase().includes(genreSlug))
    );
    const list = matched.length > 0 ? matched : allCatalogItems;
    return paginateCatalogList<T>(list, page);
  }

  // 9. Filter Negara
  if (endpoint.includes('/country/')) {
    const countrySlug = decodeURIComponent(endpoint.split('/country/')[1]?.split('?')[0] || '').toLowerCase();
    let matched: CatalogItem[] = [];
    if (countrySlug.includes('korea')) {
      matched = (FALLBACK_DATA.drakor.items as CatalogItem[]) || [];
    } else if (countrySlug.includes('usa') || countrySlug.includes('uk') || countrySlug.includes('united-states')) {
      matched = (FALLBACK_DATA.west.items as CatalogItem[]) || [];
    } else {
      matched = allCatalogItems.filter((i) => i.genres.includes('Drama'));
    }
    const list = matched.length > 0 ? matched : allCatalogItems;
    return paginateCatalogList<T>(list, page);
  }

  // 10. Filter Tahun
  if (endpoint.includes('/year/')) {
    const yearStr = endpoint.split('/year/')[1]?.split('?')[0] || '2026';
    const yearNum = parseInt(yearStr, 10);
    const matched = allCatalogItems.filter((item) => item.year === yearNum);
    const list = matched.length > 0 ? matched : allCatalogItems;
    return paginateCatalogList<T>(list, page);
  }

  // 11. Genres & Countries metadata
  if (endpoint.includes('/genres')) {
    return FALLBACK_DATA.genres as unknown as T;
  }
  if (endpoint.includes('/countries')) {
    return FALLBACK_DATA.countries as unknown as T;
  }

  // 12. Pencarian (Search — Hybrid Local + Live Cinemeta)
  if (endpoint.includes('/search')) {
    let kw = (params?.keyword as string) || '';
    if (!kw && endpoint.includes('keyword=')) {
      kw = decodeURIComponent(endpoint.split('keyword=')[1]?.split('&')[0] || '');
    }
    const cleanKw = kw.trim().toLowerCase();

    const matched = cleanKw
      ? allCatalogItems.filter(
          (i) =>
            i.title.toLowerCase().includes(cleanKw) ||
            i.slug.toLowerCase().includes(cleanKw) ||
            i.genres.some((g) => g.toLowerCase().includes(cleanKw))
        )
      : allCatalogItems;

    if (cleanKw.length >= 2) {
      const enc = encodeURIComponent(cleanKw);
      const [mRes, sRes] = await Promise.allSettled([
        fetch(`${CINEMETA_ORIGIN}/catalog/movie/top/search=${enc}.json`).then((r) => (r.ok ? r.json() : null)),
        fetch(`${CINEMETA_ORIGIN}/catalog/series/top/search=${enc}.json`).then((r) => (r.ok ? r.json() : null)),
      ]);
      const seenImdb = new Set(matched.map((i) => i.imdbId?.toLowerCase()).filter(Boolean));
      const extras: CatalogItem[] = [];
      const collect = (res: PromiseSettledResult<any>, t: 'movie' | 'series') => {
        if (res.status !== 'fulfilled' || !Array.isArray(res.value?.metas)) return;
        for (const meta of res.value.metas) {
          const item = mapCinemetaMetaToItem(meta, t);
          if (item && item.imdbId && !seenImdb.has(item.imdbId)) {
            seenImdb.add(item.imdbId);
            extras.push(item);
          }
        }
      };
      collect(mRes, 'movie');
      collect(sRes, 'series');
      return paginateCatalogList<T>([...matched, ...extras], page);
    }

    return paginateCatalogList<T>(matched, page);
  }

  // 13. Detail Series
  if (endpoint.includes('/series/')) {
    const slug = fallbackKey || endpoint.split('/series/')[1]?.split('?')[0];
    if (slug) {
      const cleanSlug = String(slug || '').replace(/^\/+/, '');
      const slugImdbId = extractImdbIdFromSlug(cleanSlug);
      if (slugImdbId) {
        const globalDetail = await fetchCinemetaDetailFallback(slugImdbId, cleanSlug);
        if (globalDetail) {
          return { success: true, results: globalDetail } as unknown as T;
        }
      }

      // Direct cached series match
      if ((FALLBACK_DATA.series as Record<string, unknown>)[slug]) {
        return {
          success: true,
          results: (FALLBACK_DATA.series as Record<string, unknown>)[slug],
        } as unknown as T;
      }

      // Find in catalog items or imdbMetadata to build dynamic, accurate SeriesDetail
      const meta =
        (imdbMetadata as Record<string, any>)[cleanSlug] ||
        (imdbMetadata as Record<string, any>)[slug] ||
        (imdbMetadata as Record<string, any>)[cleanSlug.toLowerCase()];

      const catalogItem = allCatalogItemsMap.get(slug) || allCatalogItemsMap.get(cleanSlug) || allCatalogItemsMap.get(`/${cleanSlug}`);
      const knownImdbId = meta?.imdbId || catalogItem?.imdbId;
      const isLikelySeries = Boolean(
        catalogItem?.isSeries === true ||
        (typeof catalogItem?.episode === 'number' && catalogItem.episode > 1) ||
        (typeof catalogItem?.season === 'number' && catalogItem.season > 1) ||
        catalogItem?.genres?.some((g) =>
          ['drakor', 'drama korea', 'series', 'serial', 'tv series'].includes(g.toLowerCase())
        )
      );
      if (knownImdbId && isLikelySeries) {
        const cinemetaUpgraded = await fetchCinemetaDetailFallback(knownImdbId, cleanSlug, 'series');
        if (cinemetaUpgraded && cinemetaUpgraded.seasons.length > 0) {
          return { success: true, results: cinemetaUpgraded } as unknown as T;
        }
      }
      const title = meta?.title || (catalogItem ? catalogItem.title : toTitleCase(slug));
      const year = meta?.year || catalogItem?.year || 2026;

      // Determine if this item is genuinely a series or a single full movie
      const isSeries = Boolean(
        catalogItem?.isSeries === true ||
        (typeof catalogItem?.episode === 'number' && catalogItem.episode > 1) ||
        (typeof catalogItem?.season === 'number' && catalogItem.season > 1) ||
        catalogItem?.genres?.some((g) =>
          ['drakor', 'drama korea', 'series', 'serial', 'tv series'].includes(g.toLowerCase())
        ) ||
        slug.includes('-season-') ||
        slug.includes('-episode-')
      );

      const rawRating = Number(meta?.rating || meta?.imdbRating || catalogItem?.rating);
      const cleanRating = rawRating > 0 && rawRating < 9.8 ? rawRating : null;

      const validDirector = meta?.director || catalogItem?.director || undefined;
      const validCast = meta?.cast?.length ? meta.cast : catalogItem?.cast?.length ? catalogItem.cast : undefined;
      const isDrakor =
        catalogItem?.genres?.some((g) => ['drakor', 'drama korea'].includes(g.toLowerCase())) ||
        cleanSlug.includes('drakor');
      const validCountry = isDrakor ? 'Korea Selatan' : meta?.country || catalogItem?.country || undefined;

      const validPoster =
        meta?.poster && meta.poster.includes('amazon.com')
          ? meta.poster
          : catalogItem?.poster || meta?.poster || '';
      const validBackdrop = meta?.backdrop || catalogItem?.backdrop || validPoster;

      const validSynopsis =
        meta?.synopsis ||
        catalogItem?.synopsis ||
        'Sinopsis resmi belum tersedia untuk judul ini. Tayangan ini dapat langsung Anda tonton secara penuh beresolusi Full HD dengan subtitle Bahasa Indonesia.';

      const validGenres = meta?.genres?.length
        ? meta.genres
        : catalogItem?.genres?.length
        ? catalogItem.genres
        : isSeries
        ? ['Drama']
        : ['Movie'];

      if (!isSeries) {
        // Pure standalone Movie (Film Bioskop / Full Movie)
        const dynamicMovie: SeriesDetail = {
          title,
          fullTitle: `${title} (${year})`,
          slug,
          isMovie: true,
          poster: validPoster,
          backdrop: validBackdrop,
          rating: cleanRating,
          imdbId: meta?.imdbId || catalogItem?.imdbId,
          imdbRating: cleanRating,
          year,
          synopsis: validSynopsis,
          metadata: {
            director: validDirector,
            cast: validCast,
            genres: validGenres,
            country: validCountry,
            totalSeasons: 1,
            totalEpisodes: 1,
            status: 'Full Movie',
          },
          seasons: [
            {
              season: 1,
              totalEpisodes: 1,
              episodes: [
                {
                  season: 1,
                  episodeNumber: 1,
                  title: `${title} (Full Movie)`,
                  slug,
                  url: catalogItem?.url || `https://tv12.lk21official.cc/${slug}`,
                },
              ],
            },
          ],
          url: catalogItem?.url || `https://tv12.lk21official.cc/${slug}`,
        };

        return {
          success: true,
          results: dynamicMovie,
        } as unknown as T;
      }

      // Genuine TV Series with multiple episodes
      const totalEpisodes = catalogItem?.episode && typeof catalogItem.episode === 'number' ? catalogItem.episode : 12;

      const dynamicSeries: SeriesDetail = {
        title,
        fullTitle: `${title} (${year})`,
        slug,
        isMovie: false,
        poster: validPoster,
        backdrop: validBackdrop,
        rating: cleanRating,
        imdbId: meta?.imdbId || catalogItem?.imdbId,
        imdbRating: cleanRating,
        year,
        synopsis: validSynopsis,
        metadata: {
          director: validDirector,
          cast: validCast,
          genres: validGenres,
          country: validCountry,
          totalSeasons: 1,
          totalEpisodes,
          status: catalogItem?.isComplete ? 'Completed' : 'Ongoing',
        },
        seasons: [
          {
            season: 1,
            totalEpisodes,
            episodes: Array.from({ length: totalEpisodes }, (_, i) => ({
              season: 1,
              episodeNumber: i + 1,
              title: `${title} Episode ${i + 1}`,
              slug: `${slug}-season-1-episode-${i + 1}-2026`,
              url: `https://tv.nontondrama.vip/${slug}-season-1-episode-${i + 1}-2026`,
            })),
          },
        ],
        url: `https://tv.nontondrama.vip/${slug}`,
      };

      return {
        success: true,
        results: dynamicSeries,
      } as unknown as T;
    }
  }

  // 14. Nonton Episode & Stream
  if (endpoint.includes('/episode/')) {
    const epSlug = fallbackKey || endpoint.split('/episode/')[1]?.split('?')[0];
    if (epSlug) {
      // Direct cached episode match
      if ((FALLBACK_DATA.episodes as Record<string, unknown>)[epSlug]) {
        return {
          success: true,
          results: (FALLBACK_DATA.episodes as Record<string, unknown>)[epSlug],
        } as unknown as T;
      }

      // Parse episode number and series slug
      const cleanEpSlug = String(epSlug).replace(/^\/+/, '');
      const epMatch = cleanEpSlug.match(/-season-(\d+)-episode-(\d+)/i) || cleanEpSlug.match(/-episode-(\d+)/i);
      const currentSeason = epMatch && epMatch[2] ? parseInt(epMatch[1], 10) : 1;
      const currentEp = epMatch && epMatch[2] ? parseInt(epMatch[2], 10) : (epMatch ? parseInt(epMatch[1], 10) : 1);
      const seriesSlugClean = cleanEpSlug.replace(/-season-\d+-episode-\d+.*$/i, '').replace(/-episode-\d+.*$/i, '');
      const epImdbId = extractImdbIdFromSlug(cleanEpSlug);
      const slugYearMatch = cleanEpSlug.match(/-(\d{4})$/) || seriesSlugClean.match(/-(\d{4})(?:-tt\d{7,9})?$/i);
      const slugYear = slugYearMatch ? parseInt(slugYearMatch[1], 10) : null;
      const catalogItem =
        allCatalogItemsMap.get(seriesSlugClean) ||
        (slugYear ? allCatalogItemsMap.get(`${seriesSlugClean}-${slugYear}`) : undefined) ||
        allCatalogItemsMap.get(cleanEpSlug);
      const seriesTitle = catalogItem
        ? catalogItem.title
        : toTitleCase(seriesSlugClean.replace(/-tt\d{7,9}$/i, ''));

      const baseSlug = seriesSlugClean.replace(/-\d{4}$/, '');
      const effectiveYear = catalogItem?.year || slugYear || 2026;
      const resolvedSeriesSlug = catalogItem?.slug
        ? String(catalogItem.slug).replace(/^\/+/, '')
        : slugYear && !epImdbId && !seriesSlugClean.endsWith(`-${slugYear}`)
        ? `${seriesSlugClean}-${slugYear}`
        : seriesSlugClean;

      const isMovie = Boolean(
        !epMatch &&
        (Boolean(epImdbId) ||
         catalogItem?.isSeries === false ||
         (!catalogItem?.episode && !catalogItem?.season) ||
         catalogItem?.source === 'tv12.lk21official.cc' ||
         catalogItem?.url?.includes('lk21'))
      );

      const seriesInfo = {
        title: seriesTitle,
        slug: resolvedSeriesSlug,
        poster: catalogItem?.poster || (epImdbId ? `https://images.metahub.space/poster/medium/${epImdbId}/img` : ''),
        rating: catalogItem?.rating || null,
        imdbId: epImdbId || catalogItem?.imdbId,
        year: effectiveYear,
        isMovie,
        url: catalogItem?.url || `https://tv12.lk21official.cc/${resolvedSeriesSlug}`,
      };

      const makeNavSlug = (s: number, e: number) =>
        epImdbId ? `${seriesSlugClean}-season-${s}-episode-${e}` : `${baseSlug}-season-${s}-episode-${e}-${effectiveYear}`;

      const nav = isMovie
        ? { previous: null, next: null }
        : {
            previous: currentEp > 1 ? { slug: makeNavSlug(currentSeason, currentEp - 1) } : null,
            next: { slug: makeNavSlug(currentSeason, currentEp + 1) },
          };

      const preferGlobalServer = Boolean(epImdbId) || currentSeason > 1;
      const epEnc = encodeURIComponent(cleanEpSlug);
      const servers = preferGlobalServer
        ? [
            { server: 'Server 1: VidSrc HD (Sub Indo)', url: `/api/embed?episode=${epEnc}&server=backup`, isActive: true },
            { server: 'Server 2: VidFast HD (Sub Indo)', url: `/api/embed?episode=${epEnc}&server=mirror`, isActive: false },
            { server: 'Server 3: PlayCDN / Auto', url: `/api/embed?episode=${epEnc}&server=p2p`, isActive: false },
          ]
        : [
            { server: 'Server 1: PlayCDN (HLS VIP)', url: `/api/embed?episode=${epEnc}&server=p2p`, isActive: true },
            { server: 'Server 2: VidSrc HD (Sub Indo)', url: `/api/embed?episode=${epEnc}&server=backup`, isActive: false },
            { server: 'Server 3: Abyss / VidFast (Sub Indo)', url: `/api/embed?episode=${epEnc}&server=mirror`, isActive: false },
          ];

      const dynamicEpisode: EpisodeStream = {
        title: isMovie
          ? `${seriesTitle} (Full Movie)`
          : currentSeason > 1
          ? `${seriesTitle} S${currentSeason} Episode ${currentEp}`
          : `${seriesTitle} Episode ${currentEp}`,
        fullTitle: isMovie ? `${seriesTitle} (${effectiveYear}) Full Movie` : `${seriesTitle} Season ${currentSeason} Episode ${currentEp}`,
        slug: cleanEpSlug,
        episode: currentEp,
        season: currentSeason,
        isMovie,
        series: seriesInfo,
        streaming: {
          defaultStreamUrl: servers[0].url,
          servers,
        },
        navigation: nav,
      };

      return {
        success: true,
        results: dynamicEpisode,
      } as unknown as T;
    }
  }

  return null;
}
