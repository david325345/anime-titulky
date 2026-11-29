// scraper/sources/subineko.js — parser pro subineko.cz (Subi-neko).
//
// Subi-neko = automatický (LLM) překlad titulků (github.com/lucianocz/subi-neko),
// proto se skupina ukládá s příponou „ AI" (např. „Subi-neko AI").
//
// Stahovat jde jen PŘIHLÁŠENÝM (env SUBINEKO_EMAIL, SUBINEKO_PASS). Ověřeno 29.11.:
//   GET  /login  → skrytý csrf_token + cookie __Host-subineko_user_csrf
//   POST /login  csrf_token, email, password + hlavičky Origin a Referer (bez Origin 401)
//                → cookie __Host-subineko_user_session. Captcha NENÍ.
//   Přihlášená stránka má <form action="/logout">.
//
// hiyori odkazuje na stránku titulu: https://subineko.cz/titles/<slug>
// Stránka titulu (přihlášený):
//   <section class="subtitle-section"> … <h3>Sezóna 1</h3><p class="season-meta">2025 · 12 epizod</p>
//     <div class="episode-row"><span class="episode-number">01</span>
//       <div class="episode-info"><h4>Název dílu</h4><p>SubsPlease · <time>…</time></p></div>
//       <a class="episode-download" href="/downloads/episodes/<uuid>">
//   Film má jednu sekci „Titulky" bez season-meta.
//   Nepřihlášenému odkazy ke stažení chybí (jen /login?next=…).
// /downloads/episodes/<uuid> vrací přímo .ass (Content-Disposition filename*=UTF-8''<název>.ass).
//
// Víc sezón na jedné stránce: sezóna se vybere podle roku a počtu dílů z AniListu.
// Nejednoznačné → CHYBA se seznamem sezón, nic se nestáhne (žádné hádání).
// Web je za Cloudflare a IP Hetzneru BLOKUJE (403 „Attention Required … you have been
// blocked", ověřeno 29.11.). Proto při nastavené AGENT_PROXY (tinyproxy na Forpsi VPS,
// filtr musí pouštět ^(www\.)?subineko\.cz$) jdou VŠECHNY dotazy přes ni — vlastní
// spojení přes undici ProxyAgent (kvůli hlavičkám Origin/Referer a souborům > 4 MB).
// Blokace se ohlásí srozumitelně (AuthExpired → zbytek domény v běhu se přeskočí a počká).

import * as cheerio from 'cheerio';
import { CONFIG } from '../../config.js';
import { saveSubFile } from '../download.js';
import { hostGate } from '../ratelimit.js';
import { AuthExpired, NotYetAvailable } from '../http.js';
import { lookupAnilist } from '../anilist.js';
import { setGroupName } from '../../db.js';
import { fetch as undiciFetch, ProxyAgent } from 'undici';

export const name = 'subineko.cz';
const DOMAIN = 'subineko.cz';
const BASE = (process.env.SUBINEKO_BASE || 'https://subineko.cz').replace(/\/+$/, ''); // override jen pro testy
const UA = CONFIG.userAgent ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ── cookies ─────────────────────────────────────────────────────────────────
const jar = new Map();
function takeCookies(res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = String(c).split(';');
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim(), v = pair.slice(i + 1).trim();
    if (!v || /max-age=0|expires=thu, 01 jan 1970/i.test(c)) jar.delete(k); else jar.set(k, v);
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
let loggedIn = false;

// AGENT_PROXY (česká IP) — Cloudflare blokuje Hetzner; bez proxy jde přímo
let proxyAgent = null;
const proxyUrl = () => (CONFIG.agent?.proxy || '').trim();
function doFetch(url, init) {
  const p = proxyUrl();
  if (!p) return fetch(url, init);
  proxyAgent ||= new ProxyAgent(p);
  return undiciFetch(url, { ...init, dispatcher: proxyAgent }).catch((e) => {
    throw new Error(`subineko: proxy ${p} nedostupná (${e.cause?.message || e.message}).`);
  });
}

async function req(url, { method = 'GET', body = null, accept = 'text/html', referer = null } = {}) {
  await hostGate(url);
  const res = await doFetch(url, {
    method,
    redirect: 'manual',
    headers: {
      'User-Agent': UA,
      Accept: accept,
      'Accept-Language': 'cs-CZ,cs;q=0.9',
      ...(jar.size ? { Cookie: cookieHeader() } : {}),
      ...(referer ? { Referer: referer } : {}),
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', Origin: BASE } : {}),
    },
    body,
    signal: AbortSignal.timeout(60000),
  });
  takeCookies(res);
  return res;
}

// GET s ručním sledováním přesměrování (Set-Cookie z 30x se jinak ztratí).
async function getFollow(url, opts = {}) {
  let cur = url;
  for (let i = 0; i < 6; i++) {
    const res = await req(cur, opts);
    const loc = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !loc) return { res, url: cur };
    await res.arrayBuffer().catch(() => {});
    cur = new URL(loc, cur).href;
  }
  throw new Error('subineko: příliš mnoho přesměrování.');
}

const isLoginUrl = (u) => { try { return new URL(u).pathname === '/login'; } catch { return false; } };
const pageLoggedIn = (html) => /<form[^>]+action="\/logout"/i.test(html);

// Cloudflare místo stránky: challenge („Just a moment…") nebo blokace IP
// („Attention Required! … Sorry, you have been blocked").
function isChallenge(res, text = '') {
  if (res.headers.get('cf-mitigated') === 'challenge') return true;
  if (![403, 429, 503].includes(res.status)) return false;
  return /just a moment|cf-chl|challenge-platform|cf_chl_|attention required|you have been blocked|cf-error-details/i.test(text);
}
function challengeError() {
  const via = proxyUrl() ? `i přes proxy ${proxyUrl()}` : 'IP serveru (nastav AGENT_PROXY s povolenou doménou subineko.cz)';
  return new AuthExpired(`subineko: Cloudflare blokuje ${via}.`, DOMAIN);
}
const pageTitle = (html) => ((String(html).match(/<title>([^<]*)/i) || [])[1] || '').trim();

async function login() {
  const { email, pass } = CONFIG.subineko || {};
  if (!email || !pass) throw new AuthExpired('subineko: chybí SUBINEKO_EMAIL / SUBINEKO_PASS (nastav v Coolify).', DOMAIN);
  jar.clear();
  loggedIn = false;

  // 1) přihlašovací stránka → csrf cookie + skrytý token
  const { res: g } = await getFollow(`${BASE}/login`);
  const html = await g.text();
  if (isChallenge(g, html)) throw challengeError();
  const token = (html.match(/name="csrf_token"\s+value="([^"]+)"/i) || html.match(/value="([^"]+)"\s+name="csrf_token"/i) || [])[1];
  if (!token) throw new Error(`subineko: na přihlašovací stránce není csrf_token (HTTP ${g.status}, „${pageTitle(html) || '?'}").`);

  // 2) přihlášení (Origin + Referer jsou povinné)
  const body = new URLSearchParams({ csrf_token: token, email, password: pass }).toString();
  const p = await req(`${BASE}/login`, { method: 'POST', body, referer: `${BASE}/login` });
  const ptxt = await p.text().catch(() => '');
  if (isChallenge(p, ptxt)) throw challengeError();
  if (p.status === 401 || p.status === 403) {
    throw new AuthExpired(`subineko: přihlášení odmítnuto (HTTP ${p.status}) — zkontroluj SUBINEKO_EMAIL / SUBINEKO_PASS.`, DOMAIN);
  }

  // 3) ověření: přihlášená stránka má formulář pro odhlášení
  const loc = p.headers.get('location');
  let okHtml = ptxt;
  if (!pageLoggedIn(okHtml)) {
    const { res: chk } = await getFollow(new URL(loc || '/', BASE).href);
    okHtml = await chk.text();
  }
  if (!pageLoggedIn(okHtml)) {
    throw new AuthExpired('subineko: přihlášení selhalo (zkontroluj SUBINEKO_EMAIL / SUBINEKO_PASS).', DOMAIN);
  }
  loggedIn = true;
  console.log('[subineko] přihlášeno');
}

// slug titulu z odkazu hiyori
export function slugFromUrl(url) {
  try {
    const m = new URL(url).pathname.match(/^\/titles\/([^/?#]+)/i);
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}

// Stránka titulu → { loggedIn, kind, seasons: [{ label, year, count, rows: [{ ep, num, release, href }] }] }
export function parseTitlePage(html) {
  const $ = cheerio.load(html);
  const kind = $('.title-metadata .metadata-badge').first().text().trim() || null; // SERIÁL / FILM
  const seasons = [];
  $('section.subtitle-section').each((_, sec) => {
    const $s = $(sec);
    const label = $s.find('.section-heading h3').first().text().replace(/\s+/g, ' ').trim() || null;
    const meta = $s.find('.season-meta').first().text().replace(/\s+/g, ' ').trim();
    const year = Number((meta.match(/\b(?:19|20)\d{2}\b/) || [])[0]) || null;
    const count = Number((meta.match(/(\d+)\s*epizod/i) || [])[1]) || null;
    const rows = [];
    $s.find('.episode-row').each((__, r) => {
      const $r = $(r);
      const num = $r.find('.episode-number').first().text().trim();
      const $p = $r.find('.episode-info p').first();
      const release = $p.contents().filter((___, n) => n.type === 'text').text().replace(/[·\s]+/g, ' ').trim() || null;
      const href = $r.find('a.episode-download[href], a[href*="/downloads/episodes/"]').first().attr('href') || null;
      rows.push({ ep: /^\d+$/.test(num) ? Number(num) : null, num, release, href });
    });
    seasons.push({ label, year, count, rows });
  });
  return { loggedIn: pageLoggedIn(html), kind, seasons };
}

const relKey = (s) => String(s || '').toLowerCase().replace(/\([^)]*\)/g, '').replace(/[^a-z0-9]+/g, '');
const seasonDesc = (s) => `${s.label || '?'} (${s.year || '?'}, ${s.count ?? '?'} ep)`;

// AniList: rok a počet dílů (pro výběr sezóny) — cache na běh procesu
const alCache = new Map();
async function anilistInfo(sub) {
  const key = sub.anilist_id ? `al${sub.anilist_id}` : sub.mal_id ? `mal${sub.mal_id}` : null;
  if (!key) return null;
  if (!alCache.has(key)) {
    alCache.set(key, await lookupAnilist({ anilistId: sub.anilist_id || null, malId: sub.anilist_id ? null : sub.mal_id }));
  }
  return alCache.get(key);
}

// Vybere sezónu pro záznam z hiyori. Hází chybu, když to nejde určit jednoznačně.
export async function pickSeason(seasons, sub, getInfo = anilistInfo) {
  if (!seasons.length) throw new NotYetAvailable('subineko: na stránce zatím nejsou žádné titulky.');
  if (seasons.length === 1) return seasons[0];
  const all = seasons.map(seasonDesc).join(', ');
  const al = await getInfo(sub);
  if (!al || !al.year) {
    throw new Error(`subineko: stránka má víc sezón (${all}) a bez AniList roku nejde určit, která patří k záznamu.`);
  }
  let cand = seasons.filter((s) => s.year === al.year);
  if (cand.length > 1 && al.episodes) cand = cand.filter((s) => s.count === al.episodes);
  if (cand.length === 1) return cand[0];
  throw new Error(`subineko: nejde jednoznačně určit sezónu (AniList ${al.year}, ${al.episodes ?? '?'} ep; na webu: ${all}).`);
}

// Vybere řádek dílu v sezóně (víc verzí releasu → podle release z hiyori).
export function pickRow(season, sub) {
  const rows = season.rows.filter((r) => r.ep === Number(sub.episode));
  const ready = rows.filter((r) => r.href);
  if (!ready.length) {
    const known = season.rows.filter((r) => r.href && r.ep != null).map((r) => r.ep).sort((a, b) => a - b).join(', ') || 'žádné';
    throw new NotYetAvailable(`subineko: díl ${sub.episode} zatím není ke stažení (${season.label || 'titulky'}: ${known}).`);
  }
  if (ready.length === 1) return ready[0];
  const want = relKey(sub.release);
  const match = want ? ready.filter((r) => relKey(r.release) === want) : [];
  if (match.length === 1) return match[0];
  throw new Error(`subineko: díl ${sub.episode} má víc verzí (${ready.map((r) => r.release || '?').join(', ')}) a release z hiyori „${sub.release || '—'}" žádnou jednoznačně neurčí.`);
}

// stránka titulu si drží 15 min (víc dílů téhož titulu v běhu = jeden dotaz)
const PAGE_TTL_MS = 15 * 60 * 1000;
const pageCache = new Map();
async function titlePage(slug, { fresh = false } = {}) {
  const hit = pageCache.get(slug);
  if (!fresh && hit && Date.now() - hit.at < PAGE_TTL_MS) return hit.page;
  const { res, url } = await getFollow(`${BASE}/titles/${encodeURIComponent(slug)}`);
  const html = await res.text();
  if (isChallenge(res, html)) throw challengeError();
  if (isLoginUrl(url)) return { loggedIn: false, seasons: [] };
  if (res.status === 404) throw new Error(`subineko: titul „${slug}" na webu není (404).`);
  if (!res.ok) throw new Error(`subineko: HTTP ${res.status} (${url}).`);
  const page = parseTitlePage(html);
  if (page.loggedIn) pageCache.set(slug, { at: Date.now(), page });
  return page;
}

function filenameFromCD(cd) {
  const star = (cd || '').match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1]); } catch {} }
  const plain = (cd || '').match(/filename\s*=\s*"?([^";]+)"?/i);
  return plain ? plain[1].trim() : null;
}

// Najde a stáhne titulek. Vrací { buf, filename, release } (bez ukládání).
export async function fetchSub(sub) {
  const slug = slugFromUrl(sub.url);
  if (!slug) throw new Error(`subineko: z odkazu nejde poznat titul (${sub.url}).`);

  if (!loggedIn) await login();
  let page = await titlePage(slug);
  if (!page.loggedIn) {                         // relace vypršela → jednou znovu
    await login();
    page = await titlePage(slug, { fresh: true });
    if (!page.loggedIn) throw new AuthExpired('subineko: nepřihlášeno ani po novém přihlášení.', DOMAIN);
  }

  const season = await pickSeason(page.seasons, sub);
  const row = pickRow(season, sub);
  const fileUrl = new URL(row.href, BASE).href;
  const referer = `${BASE}/titles/${encodeURIComponent(slug)}`;

  let { res, url } = await getFollow(fileUrl, { accept: '*/*', referer });
  if (isLoginUrl(url) || res.status === 401 || res.status === 403) {
    const t = await res.text().catch(() => '');
    if (isChallenge(res, t)) throw challengeError();
    await login();
    ({ res, url } = await getFollow(fileUrl, { accept: '*/*', referer }));
    if (isLoginUrl(url) || res.status === 401) throw new AuthExpired('subineko: soubor chce přihlášení i po novém přihlášení.', DOMAIN);
  }
  if (res.status === 404) throw new NotYetAvailable(`subineko: soubor dílu ${sub.episode} na webu není (404).`);
  if (!res.ok) throw new Error(`subineko: HTTP ${res.status} při stahování dílu ${sub.episode}.`);

  const buf = Buffer.from(await res.arrayBuffer());
  const head = buf.subarray(0, 2000).toString('utf8').replace(/^﻿/, '');
  if (!/\[Script Info\]/i.test(head) && !/^\s*\d+\s*\r?\n\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(head)) {
    throw new Error('subineko: stažený soubor nevypadá jako titulky (.ass).');
  }
  let filename = filenameFromCD(res.headers.get('content-disposition'));
  if (!filename || /^download$/i.test(filename)) filename = `${slug}-${String(sub.episode).padStart(2, '0')}.ass`;
  return { buf, filename, release: row.release };
}

// skupina s příponou „ AI" (strojový překlad)
export function withAI(group) {
  const g = String(group || 'Subi-neko').trim();
  return /\bAI$/i.test(g) ? g : `${g} AI`;
}

export async function download(sub) {
  const r = await fetchSub(sub);
  const group = withAI(sub.group_name);
  const saved = await saveSubFile({ ...sub, group_name: group, release: sub.release || r.release }, r.buf, r.filename);
  setGroupName(sub.sub_id, group);
  return saved;
}
