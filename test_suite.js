import assert from 'assert';

console.log('====================================================');
console.log('       MOVIUS - COMPREHENSIVE END-TO-END TEST       ');
console.log('====================================================\n');

// 1. Mock LocalStorage for Node testing
class MockLocalStorage {
  constructor() {
    this.store = {};
  }
  getItem(key) {
    return this.store[key] || null;
  }
  setItem(key, value) {
    this.store[key] = String(value);
  }
  removeItem(key) {
    delete this.store[key];
  }
  clear() {
    this.store = {};
  }
}

globalThis.localStorage = new MockLocalStorage();
globalThis.window = {
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
};

// 2. Test Formatters & Image URL https sanitization
import { formatRating, formatDuration, formatRelativeTime, getPosterUrl } from './src/utils/formatters.ts';

console.log('[TEST 1] Testing Formatters & HTTPS Sanitization...');
assert.strictEqual(formatRating(8.4), '8.4');
assert.strictEqual(formatRating(null), 'N/A');
assert.strictEqual(formatDuration(125), '2:05');
assert.strictEqual(formatDuration(3665), '1j 01m');
assert.strictEqual(formatRelativeTime(Date.now() - 30000), 'Baru saja');
assert.strictEqual(getPosterUrl('http://img.com/p.jpg'), 'https://img.com/p.jpg');
console.log('  -> Formatters & HTTPS upgrade: ALL PASSED\n');

// 3. Test Storage Service
import { storageService } from './src/services/storageService.ts';

console.log('[TEST 2] Testing Watchlist & Watch History Storage...');
storageService.addToWatchlist({
  slug: 'avatar-seven-havens-2026',
  title: 'Avatar: Seven Havens',
  poster: 'https://img.example.com/poster.jpg',
  rating: 8.4,
  year: 2026,
  genres: ['Action', 'Fantasy'],
  status: 'Ongoing',
  addedAt: Date.now(),
});
assert.strictEqual(storageService.isInWatchlist('avatar-seven-havens-2026'), true);
storageService.removeFromWatchlist('avatar-seven-havens-2026');
assert.strictEqual(storageService.isInWatchlist('avatar-seven-havens-2026'), false);

storageService.saveHistory({
  seriesSlug: 'avatar-seven-havens-2026',
  episodeSlug: 'avatar-seven-havens-season-1-episode-1-2026',
  seriesTitle: 'Avatar: Seven Havens',
  episodeTitle: 'Episode 1',
  poster: 'https://img.example.com/poster.jpg',
  season: 1,
  episodeNumber: 1,
  currentTime: 600,
  duration: 2700,
});
assert.strictEqual(storageService.getHistory().length, 1);
assert.strictEqual(storageService.getHistory()[0].percentage, 22);
storageService.clearAllHistory();
console.log('  -> Storage Service: ALL PASSED\n');

// 4. Test API Client & Comprehensive Fallbacks
import { apiClient } from './src/api/client.ts';

console.log('[TEST 3] Testing All 14 API Endpoints with Resilient Fallback...');
async function runApiTests() {
  // Latest
  const latest = await apiClient('/api/latest');
  assert.ok(latest.items.length > 0, 'Latest items returned');

  // Popular
  const popular = await apiClient('/api/popular');
  assert.ok(popular.items.length > 0, 'Popular items returned');

  // Drakor
  const drakor = await apiClient('/api/drakor');
  assert.ok(drakor.items.length > 0, 'Drakor items returned');

  // Ongoing
  const ongoing = await apiClient('/api/ongoing');
  assert.ok(ongoing.items.length > 0, 'Ongoing items returned');

  // Completed
  const completed = await apiClient('/api/completed');
  assert.ok(completed.items.length > 0, 'Completed items returned');

  // Asian
  const asian = await apiClient('/api/asian');
  assert.ok(asian.items.length > 0, 'Asian items returned');

  // Western
  const west = await apiClient('/api/west');
  assert.ok(west.items.length > 0, 'Western items returned');

  // Genre filter
  const romance = await apiClient('/api/genre/romance');
  assert.ok(romance.items.length > 0, 'Genre romance items returned');

  // Country filter
  const korea = await apiClient('/api/country/south-korea');
  assert.ok(korea.items.length > 0, 'Country south-korea items returned');

  // Year filter
  const year2026 = await apiClient('/api/year/2026');
  assert.ok(year2026.items.length > 0, 'Year 2026 items returned');

  // Search keyword
  const searchDoctor = await apiClient('/api/search', { params: { keyword: 'doctor' } });
  assert.ok(searchDoctor.items.length > 0, 'Search for doctor returned');
  assert.ok(searchDoctor.items.some((i) => i.title.toLowerCase().includes('doctor')), 'Search filtered correctly');

  // Series Detail (Cached)
  const seriesDetailCached = await apiClient('/api/series/avatar-seven-havens-2026');
  assert.strictEqual(seriesDetailCached.results.slug, 'avatar-seven-havens-2026');
  assert.ok(seriesDetailCached.results.seasons.length > 0);

  // Series Detail (Dynamic from catalog)
  const seriesDetailDynamic = await apiClient('/api/series/deadly-tag-2026');
  assert.strictEqual(seriesDetailDynamic.results.slug, 'deadly-tag-2026');
  assert.ok(
    seriesDetailDynamic.results.title === 'Deadly Tag' || seriesDetailDynamic.results.title === 'Deadly Tag 2026',
    'Dynamic series detail title matches'
  );
  assert.ok(seriesDetailDynamic.results.seasons[0].episodes.length > 0);

  // Episode Stream (Dynamic from catalog)
  const episodeStream = await apiClient('/api/episode/deadly-tag-season-1-episode-2-2026');
  assert.strictEqual(episodeStream.results.episode, 2);
  assert.strictEqual(episodeStream.results.series.title, 'Deadly Tag');
  assert.ok(episodeStream.results.streaming.servers.length >= 3);
  assert.ok(
    episodeStream.results.streaming.servers.some((s) => s.url.includes('deadly-tag') || s.url.includes('videonode.de')),
    'Streaming servers are valid and scoped'
  );
  assert.strictEqual(episodeStream.results.navigation.previous.slug, 'deadly-tag-season-1-episode-1-2026');

  console.log('  -> All 14 API Endpoints & Dynamic Details: ALL PASSED\n');

  // 4. Test Video Streaming Proxy Handler (embed.js)
  console.log('[TEST 4] Testing Video Streaming Proxy & HLS Resolution...');
  const { default: embedHandler } = await import('./api/embed.js');
  
  function createMockRes() {
    return {
      headers: {},
      statusCode: 200,
      setHeader(k, v) { this.headers[k] = v; },
      status(s) { this.statusCode = s; return this; },
      send(b) { this.body = b; return this; }
    };
  }

  // 4a. P2P host resolution into Custom Player with proxied m3u8
  const resP2P = createMockRes();
  await embedHandler({ method: 'GET', query: { url: 'https://videonode.de/iframe3/p2p/lV7EXXPf_LGYWGakpzMQVA' } }, resP2P);
  assert.strictEqual(resP2P.statusCode, 200);
  assert.ok(resP2P.body.includes('action=m3u8'), 'P2P player contains proxied m3u8 action');
  assert.ok(resP2P.body.includes('Hls.isSupported()'), 'P2P player contains Hls.js initialization');

  // 4b. Hyphenated base64url hash (Fast X) resolves to PlayCDN HLS player instead of dropping hash
  const resFastXP2P = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'fast-x-2023', server: 'p2p' } }, resFastXP2P);
  assert.strictEqual(resFastXP2P.statusCode, 200);
  assert.ok(resFastXP2P.body.includes('action=m3u8'), 'Fast X P2P resolves hyphenated hash to PlayCDN HLS');
  assert.ok(resFastXP2P.body.includes('Fast X'), 'Fast X title loaded from PlayCDN');

  // 4c. Server 2 (backup/cast) resolves to VidSrc HD with Indonesian subtitle (ds_lang=id + sub_url)
  const resBackup = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'fast-x-2023', server: 'backup' } }, resBackup);
  assert.strictEqual(resBackup.statusCode, 200);
  assert.ok(resBackup.body.includes('vidsrc.me/embed/movie?imdb=tt5433140'), 'Server 2 resolves Fast X to VidSrc HD');
  assert.ok(resBackup.body.includes('ds_lang=id'), 'Server 2 sets default Indonesian subtitle language');
  assert.ok(resBackup.body.includes('sub_url='), 'Server 2 injects clean Indonesian WebVTT track');
  assert.ok(resBackup.body.includes('fullscreen *') && resBackup.headers['Permissions-Policy'] === 'fullscreen=*', 'Server 2 delegates fullscreen across nested cross-origin iframes');
  assert.ok(!resBackup.body.includes('nontongo.win') && !resBackup.body.includes('mfw09.org'), 'Server 2 never serves no-sub NontonGo or blocked mfw09');

  // 4d. Server 3 (mirror/hydrax) auto-recovers from DMCA on AbyssPlayer to VidFast HD with Indonesian subtitle
  const resMirrorFastX = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'fast-x-2023', server: 'mirror' } }, resMirrorFastX);
  assert.strictEqual(resMirrorFastX.statusCode, 200);
  assert.ok(resMirrorFastX.body.includes('vidfast.vc/movie/tt5433140?sub=id'), 'Server 3 falls back to VidFast HD (direct IMDb ID) when Abyss is DMCA');
  assert.ok(!resMirrorFastX.body.includes('abyssplayer.com/ROwEutPaXk'), 'Server 3 does not render DMCA Abyss link');
  assert.ok(!resMirrorFastX.body.includes('vidlink.pro'), 'Server 3 does not render broken VidLink frame');

  // 4d-global. Global IMDb slugs (A Minecraft Movie, Dark S2E5) & Multi-Season Local Series (Breaking Bad S5E16 vs S1E1)
  const resMinecraft = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'a-minecraft-movie-2025-tt3566834', server: 'backup' } }, resMinecraft);
  assert.strictEqual(resMinecraft.statusCode, 200);
  assert.ok(resMinecraft.body.includes('vidsrc.me/embed/movie?imdb=tt3566834'), 'Minecraft Movie resolves directly from tt3566834');
  assert.ok(resMinecraft.body.includes('ds_lang=id'), 'Minecraft Movie enables Indonesian subtitle');

  const resMinecraftMirror = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'a-minecraft-movie-2025-tt3566834', server: 'mirror' } }, resMinecraftMirror);
  assert.strictEqual(resMinecraftMirror.statusCode, 200);
  assert.ok(resMinecraftMirror.body.includes('vidfast.vc/movie/tt3566834?sub=id'), 'Minecraft Movie Server 2/3 uses VidFast with IMDb ID');

  const resDarkS2E5 = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'dark-2017-tt5753856-season-2-episode-5', server: 'backup' } }, resDarkS2E5);
  assert.strictEqual(resDarkS2E5.statusCode, 200);
  assert.ok(resDarkS2E5.body.includes('vidsrc.me/embed/tv?imdb=tt5753856&amp;season=2&amp;episode=5'), 'Dark S2E5 resolves exact season & episode');

  const resBbS5E16 = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'breaking-bad-season-5-episode-16-2008', server: 'p2p' } }, resBbS5E16);
  assert.strictEqual(resBbS5E16.statusCode, 200);
  assert.ok(resBbS5E16.body.includes('vidsrc.me/embed/tv?imdb=tt0903747&amp;season=5&amp;episode=16'), 'Breaking Bad S5E16 does NOT fall back to S1 PlayCDN hash and plays exact S5E16');

  const resBbS1E1 = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'breaking-bad-season-1-episode-1-2008', server: 'p2p' } }, resBbS1E1);
  assert.strictEqual(resBbS1E1.statusCode, 200);
  assert.ok(resBbS1E1.body.includes('action=m3u8'), 'Breaking Bad S1E1 preserves harvested PlayCDN HLS VIP stream');

  // 4d-sub. Indonesian WebVTT subtitle proxy returns clean VTT without gambling spam
  const resSub = createMockRes();
  await embedHandler({ method: 'GET', query: { action: 'sub', imdb: 'tt5433140', type: 'movie' } }, resSub);
  assert.strictEqual(resSub.statusCode, 200);
  assert.ok(resSub.headers['Content-Type'].includes('text/vtt'), 'Subtitle proxy returns WebVTT content-type');
  assert.ok(resSub.body.startsWith('WEBVTT') && resSub.body.includes('10 TAHUN LALU'), 'Valid Indonesian WebVTT cues returned');
  assert.ok(!/min\s*depo|bonus\s*new\s*member/i.test(resSub.body), 'Gambling spam cues stripped from Indonesian subtitle');

  // 4e. Server 3 (mirror/hydrax) keeps live AbyssPlayer when not DMCA (Doctor X)
  const resMirrorDoc = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'doctor-x-age-white-mafia-season-1-episode-1-2026', server: 'mirror' } }, resMirrorDoc);
  assert.strictEqual(resMirrorDoc.statusCode, 200);
  assert.ok(resMirrorDoc.body.includes('abyssplayer.com/'), 'Server 3 serves live AbyssPlayer when healthy');

  // 4f. M3U8 proxy & HMAC-signed segment URL rewriter + SSRF/open-proxy protection
  const resM3u8 = createMockRes();
  await embedHandler({ method: 'GET', query: { action: 'm3u8', url: 'https://stream.playcdn.de/playlist/897ca92d9f320b964ab3c52faa85d442/1/0.m3u8?x=1' } }, resM3u8);
  assert.strictEqual(resM3u8.statusCode, 200);
  assert.ok(resM3u8.body.includes('/api/embed?action=segment') && resM3u8.body.includes('&sig='), 'M3u8 playlist lines rewritten with HMAC signatures');

  const resSsrf = createMockRes();
  await embedHandler({ method: 'GET', query: { action: 'segment', url: 'https://example.com/arbitrary-file' } }, resSsrf);
  assert.strictEqual(resSsrf.statusCode, 403, 'Unsigned non-PlayCDN segment URL is rejected (403)');

  const resLocalhost = createMockRes();
  await embedHandler({ method: 'GET', query: { action: 'm3u8', url: 'http://127.0.0.1:8080/internal' } }, resLocalhost);
  assert.strictEqual(resLocalhost.statusCode, 403, 'Private/loopback URL is rejected (403)');

  // 4g. Fallback on invalid stream URL
  const resFallback = createMockRes();
  await embedHandler({ method: 'GET', query: { url: 'https://videonode.de/invalid' } }, resFallback);
  assert.strictEqual(resFallback.statusCode, 200);
  assert.ok(resFallback.body.includes('Menghubungkan Server Video') || resFallback.body.includes('Server'), 'Fallback player renders gracefully');

  // 4h. Dynamic distinct episode resolution (Doctor X must not be Seven Havens)
  const resDoctorX = createMockRes();
  await embedHandler({ method: 'GET', query: { episode: 'doctor-x-age-white-mafia-season-1-episode-1-2026' } }, resDoctorX);
  assert.strictEqual(resDoctorX.statusCode, 200);
  assert.ok(resDoctorX.body.includes('Doctor X'), 'Resolves Doctor X specifically');
  assert.ok(!resDoctorX.body.includes('Seven Havens'), 'Doctor X does not load Seven Havens');

  console.log('  -> Video Streaming Proxy & HLS Resolution: ALL PASSED\n');

  console.log('====================================================');
  console.log('   ALL MOVIUS SUITE TESTS PASSED SUCCESSFULLY! (100%)');
  console.log('====================================================');
}

runApiTests();
