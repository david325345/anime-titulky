// scraper/sources/hanabi-http.js — HTTP vrstva pro hanabi.fan.
//
// 1) API (hlavní cesta): https://hanabi.fan/wp-json/hanabi/v1, token z HANABI_TOKEN
//    (Nastavení profilu → Přístupový token) v hlavičce Authorization: Bearer.
//      /projects?mal_id=&query=            → překlady (id, mal_id, page_url…)
//      /projects/{id}/subtitles?episode=  → titulky dílu (id „p-d-x", verze, jazyk, download_url)
//      /subtitles/{id}/download            → ZIP
//    Limity účtu (sdílené se VŠEMI zařízeními, např. Kodi): ověření + seznamy 60/min,
//    ZIP 10/min a 60/h, nejvýš 2 stažení naráz. Držíme se pod nimi (CONFIG.hanabi):
//    seznamy s rozestupem, ZIPy po jednom v posuvném okně za minutu a za hodinu.
//    Když by se na volné místo čekalo moc dlouho → HostBusy (titulky počkají na další běh).
//
// 2) Cookie (záloha, postaru): přihlášená HTML stránka překladu + ZIP z CDN img.hanabi.fan.
//    HANABI_COOKIE = _lscache_vary + wordpress_logged_in_… (obnova přes Playwright, ~14 dní).

import { CONFIG } from '../../config.js';
import { HostBusy } from '../http.js';

export const DOMAIN = 'hanabi.fan';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── cookie (záloha) ──────────────────────────────────────────────────────────

const COOKIE = process.env.HANABI_COOKIE || '';

export function hasCookie() {
  return !!COOKIE && /wordpress_logged_in_/.test(COOKIE);
}

// načte HTML přihlášené stránky (s cache-bustem, aby LiteSpeed nedal guest verzi)
export async function getHtml(url) {
  const bust = (url.includes('?') ? '&' : '?') + 'nc=' + Date.now();
  const res = await fetch(url + bust, {
    headers: {
      'User-Agent': UA,
      Cookie: COOKIE,
      'Cache-Control': 'no-cache',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  if (!res.ok) throw new Error(`hanabi: HTTP ${res.status} (${url})`);
  return res.text();
}

// stáhne binární soubor (ZIP z CDN img.hanabi.fan — veřejné, ale UA pro jistotu)
export async function getBinary(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok) throw new Error(`hanabi CDN: HTTP ${res.status} (${url})`);
  return Buffer.from(await res.arrayBuffer());
}

// ── API ──────────────────────────────────────────────────────────────────────

// Chyba API (status 0 = síť / timeout). Rozhoduje o záloze přes cookie v hanabi.js.
export class HanabiApiError extends Error {
  constructor(msg, status) { super(msg); this.name = 'HanabiApiError'; this.status = status; }
}

export const hasToken = () => !!CONFIG.hanabi.token;

// po odmítnutém tokenu (401/403) se API chvíli nezkouší — každý titulek by jinak
// zbytečně čerpal limit a čekal na odmítnutí, než sáhne po záloze
const TOKEN_PAUSE_MS = 10 * 60 * 1000;
let tokenBadUntil = 0;
export const tokenUsable = () => hasToken() && Date.now() >= tokenBadUntil;

// seznamy: požadavky po jednom s minimálním rozestupem
let listChain = Promise.resolve(0);
function listGate() {
  const mine = listChain.then(async (lastEnd) => {
    const wait = (lastEnd || 0) - Date.now();
    if (wait > 0) await sleep(wait);
    return Date.now() + CONFIG.hanabi.listGapMs;
  });
  listChain = mine.catch(() => 0);
  return mine;
}

// ZIPy: po jednom, posuvné okno za minutu a za hodinu (časy začátků stažení)
const zipTimes = [];
let zipChain = Promise.resolve();
function zipGate() {
  const { zipPerMinute, zipPerHour, maxWaitMs } = CONFIG.hanabi;
  const mine = zipChain.then(async () => {
    for (;;) {
      const now = Date.now();
      while (zipTimes.length && now - zipTimes[0] >= 3600_000) zipTimes.shift();
      const lastMin = zipTimes.filter((t) => now - t < 60_000);
      const hourWait = zipTimes.length >= zipPerHour ? zipTimes[zipTimes.length - zipPerHour] + 3600_000 - now : 0;
      const minWait = lastMin.length >= zipPerMinute ? lastMin[lastMin.length - zipPerMinute] + 60_000 - now : 0;
      const wait = Math.max(hourWait, minWait);
      if (wait <= 0) { zipTimes.push(now); return; }
      if (wait > maxWaitMs) {
        const lim = hourWait >= minWait ? `${zipPerHour} ZIPů/h` : `${zipPerMinute} ZIPů/min`;
        const when = wait >= 60_000 ? `${Math.ceil(wait / 60000)} min` : `${Math.ceil(wait / 1000)} s`;
        throw new HostBusy(`hanabi: vlastní limit stahování (${lim}) je vyčerpaný — další volno za ${when}`, DOMAIN);
      }
      await sleep(wait + 50);
    }
  });
  zipChain = mine.catch(() => {});
  return mine;
}

// přehled pro log / dashboard
export function apiStats() {
  const now = Date.now();
  return {
    token: hasToken(),
    tokenPaused: hasToken() && now < tokenBadUntil,
    zipLastHour: zipTimes.filter((t) => now - t < 3600_000).length,
    zipLastMinute: zipTimes.filter((t) => now - t < 60_000).length,
  };
}

async function apiFetch(urlOrPath, { binary = false } = {}) {
  if (!hasToken()) throw new HanabiApiError('chybí HANABI_TOKEN', 0);
  const base = CONFIG.hanabi.apiUrl;
  const url = /^https?:\/\//i.test(urlOrPath) ? urlOrPath : base + urlOrPath;
  // token posíláme JEN na adresy API (download_url z odpovědi se kontroluje i v hanabi.js)
  if (!url.startsWith(base + '/')) throw new HanabiApiError(`adresa mimo API: ${url}`, 0);
  if (binary) await zipGate();
  else await listGate();

  let res;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${CONFIG.hanabi.token}`,
        'User-Agent': UA,
        Accept: binary ? '*/*' : 'application/json',
      },
      signal: AbortSignal.timeout(binary ? 180_000 : 30_000),
    });
  } catch (e) {
    throw new HanabiApiError(`síťová chyba (${e.name === 'TimeoutError' ? 'timeout' : e.message})`, 0);
  }
  const short = url.slice(base.length);
  if (res.status === 401 || res.status === 403) {
    tokenBadUntil = Date.now() + TOKEN_PAUSE_MS;
    let why = '';
    try { why = (await res.json())?.message || ''; } catch {}
    throw new HanabiApiError(`token odmítnut (HTTP ${res.status}${why ? `: ${why}` : ''})`, res.status);
  }
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after')) || 0;
    throw new HostBusy(`hanabi API: limit účtu je vyčerpaný (HTTP 429${ra ? `, znovu za ${ra} s` : ''})`, DOMAIN);
  }
  if (!res.ok) throw new HanabiApiError(`HTTP ${res.status} (${short})`, res.status);
  if (binary) {
    return { buf: Buffer.from(await res.arrayBuffer()), contentDisposition: res.headers.get('content-disposition') || '' };
  }
  try {
    return await res.json();
  } catch {
    throw new HanabiApiError(`odpověď není JSON (${short})`, res.status);
  }
}

export const apiJson = (pathq) => apiFetch(pathq);
export const apiZip = (url) => apiFetch(url, { binary: true });
