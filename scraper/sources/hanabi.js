// scraper/sources/hanabi.js — parser pro hanabi.fan.
//
// HLAVNÍ CESTA — API s tokenem (HANABI_TOKEN, viz hanabi-http.js):
//   1. překlad: /projects?mal_id= → ten, jehož page_url = adresa z hiyori (sub.url);
//      když MAL ID chybí / nesedí, hledá se podle slugu z adresy. Pamatuje se 6 h.
//   2. díl: /projects/{id}/subtitles?episode=N → když je víc položek, vyhraje jazyk
//      záznamu (CZ→cs, SK→sk), verze a release z hiyori, pak nejvyšší verze a nejnovější.
//   3. ZIP přes /subtitles/{id}/download → .ass do R2, přibalené fonty do knihovny fontů.
//
// ZÁLOHA — postaru přes HANABI_COOKIE (přihlášená stránka překladu, tabulka .divTableRow:
//   .table-dil = číslo dílu, .table-down a[href] = ZIP na CDN img.hanabi.fan). Použije se,
//   když token není, API je odmítne nebo selže, nebo v něm překlad/díl není.
//   Vyčerpaný limit API (HostBusy) zálohu NEspouští — titulky počkají na další běh,
//   limity hanabi se přes web neobcházejí.
//
// download(sub)      — automatický režim (fronta i ruční ⬇).
// downloadFromUrl()  — ruční záloha: uživatel vloží přesný ZIP odkaz z CDN (ikonka 🔗 v UI).

import * as cheerio from 'cheerio';
import AdmZip from 'adm-zip';
import {
  DOMAIN, getHtml, getBinary, hasCookie, hasToken, tokenUsable, apiJson, apiZip, HanabiApiError,
} from './hanabi-http.js';
import { saveSubFile } from '../download.js';
import { AuthExpired, NotYetAvailable, HostBusy } from '../http.js';
import { CONFIG } from '../../config.js';
import { addLibraryFonts, FONT_EXT } from '../../fonts.js';

export const name = 'hanabi.fan';

// povolený host pro ruční vkládání (bezpečnost)
export function isValidHanabiUrl(url) {
  try {
    const u = new URL(url);
    return u.hostname === 'img.hanabi.fan' && /\.zip$/i.test(u.pathname);
  } catch {
    return false;
  }
}

function groupFromName(nm) {
  const m = (nm || '').match(/\[([^\]]+)\]/);
  return m ? m[1].trim() : null;
}

// ── ZIP → .ass (+ fonty do knihovny) ──────────────────────────────────────────

// fonty přibalené v ZIPu přidá do knihovny (jen ty, které tam ještě nejsou) —
// chyba fontů nikdy neshodí stažení titulku
function fontsFromZip(sub, zip) {
  try {
    const files = zip.getEntries()
      .filter((e) => !e.isDirectory && !/(^|\/)__MACOSX\//.test(e.entryName) && FONT_EXT.test(e.entryName))
      .map((e) => ({ name: e.entryName, data: e.getData() }));
    if (!files.length) return;
    const r = addLibraryFonts(files, { subdir: 'hanabi' });
    if (r.added.length) {
      console.log(`[fonty] hanabi sub ${sub.sub_id}: do knihovny přidáno ${r.added.length} — ${r.added.join(', ')}`);
    }
  } catch (e) {
    console.warn(`[fonty] hanabi sub ${sub.sub_id}: fonty ze ZIPu se nepřidaly — ${e.message}`);
  }
}

// vytáhne .ass z bufferu ZIP a uloží pod sub
async function saveFromZip(sub, zipBuf) {
  let zip;
  try {
    zip = new AdmZip(zipBuf);
  } catch (e) {
    throw new Error(`hanabi ZIP: nejde otevřít (${e.message}).`);
  }
  fontsFromZip(sub, zip);
  const entry =
    zip.getEntries().find((e) => /\.ass$/i.test(e.entryName) && !e.isDirectory) ||
    zip.getEntries().find((e) => /\.(srt|ssa)$/i.test(e.entryName) && !e.isDirectory);
  if (!entry) throw new Error('hanabi ZIP: uvnitř není .ass/.srt titulek.');
  const rawName = entry.entryName.split('/').pop();
  return saveSubFile(
    { ...sub, group_name: sub.group_name || groupFromName(rawName) },
    entry.getData(),
    rawName
  );
}

// ── API ──────────────────────────────────────────────────────────────────────

// adresa bez protokolu, www, dotazu a koncového lomítka (pro porovnání page_url s hiyori)
function normUrl(u) {
  let s = String(u || '').trim();
  try { s = decodeURI(s); } catch {}
  return s.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}
const normTxt = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const normVer = (v) => String(v ?? '').trim().toLowerCase().replace(/^v/, '');
const verNum = (v) => Number.parseFloat(normVer(v)) || 0;
// „30.11.2026" → číslo pro řazení
const dateNum = (d) => {
  const m = String(d || '').match(/(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})/);
  return m ? Number(m[3]) * 10000 + Number(m[2]) * 100 + Number(m[1]) : 0;
};
const itemsOf = (j) => (Array.isArray(j?.items) ? j.items : Array.isArray(j) ? j : []);

const PROJECT_TTL = 6 * 3600 * 1000;
const projectCache = new Map(); // normUrl(sub.url) → { id, at }

async function findProject(sub) {
  const key = normUrl(sub.url);
  const hit = projectCache.get(key);
  if (hit && Date.now() - hit.at < PROJECT_TTL) return hit.id;

  let found = null;
  let byMal = [];
  if (sub.mal_id) {
    byMal = itemsOf(await apiJson(`/projects?mal_id=${encodeURIComponent(sub.mal_id)}&per_page=50`));
    found = byMal.find((p) => normUrl(p.page_url) === key) || null;
    // jediný překlad k tomu MAL ID → bereme ho, i když se adresa mezitím změnila
    if (!found && byMal.length === 1) found = byMal[0];
  }
  if (!found && key.includes('/')) {
    // podle slugu z adresy (MAL ID chybí, nebo k němu existuje víc překladů)
    const slug = key.split('/').filter(Boolean).pop() || '';
    const q = slug.replace(/-+/g, ' ').trim().slice(0, 100);
    if (q) {
      const byQuery = itemsOf(await apiJson(`/projects?query=${encodeURIComponent(q)}&per_page=50`));
      found = byQuery.find((p) => normUrl(p.page_url) === key) || null;
    }
  }
  if (!found?.id) {
    const cand = byMal.map((p) => `${p.id} ${p.page_url}`).join(' | ');
    throw new HanabiApiError(
      `překlad pro ${sub.url} v API není (MAL ${sub.mal_id ?? '—'}${cand ? `; k MAL ID jsou: ${cand}` : ''})`,
      404
    );
  }
  projectCache.set(key, { id: found.id, at: Date.now() });
  return found.id;
}

// z položek dílu vybere tu pravou
function pickItem(items, sub) {
  let list = items;
  const narrow = (pred) => {
    const f = list.filter(pred);
    if (f.length) list = f;
  };
  const lang = String(sub.lang || '').toUpperCase();
  if (lang) narrow((i) => String(i.language || '').toLowerCase() === (lang === 'SK' ? 'sk' : 'cs'));
  if (sub.version) narrow((i) => normVer(i.version) === normVer(sub.version));
  const rel = normTxt(sub.release);
  if (rel) narrow((i) => normTxt(i.release) && rel.includes(normTxt(i.release)));
  return [...list].sort(
    (a, b) =>
      verNum(b.version) - verNum(a.version) ||
      dateNum(b.published_date) - dateNum(a.published_date) ||
      String(b.id).localeCompare(String(a.id), undefined, { numeric: true })
  )[0];
}

// null = díl v API (zatím) není
async function viaApi(sub) {
  if (sub.episode == null) throw new HanabiApiError('záznam nemá číslo dílu', 404);
  const pid = await findProject(sub);
  const j = await apiJson(`/projects/${pid}/subtitles?episode=${encodeURIComponent(sub.episode)}&per_page=50`);
  const items = itemsOf(j).filter((i) => Number(i.episode) === Number(sub.episode));
  if (!items.length) return null;
  const it = pickItem(items, sub);
  const base = CONFIG.hanabi.apiUrl;
  const url =
    typeof it.download_url === 'string' && it.download_url.startsWith(base + '/')
      ? it.download_url
      : `${base}/subtitles/${encodeURIComponent(it.id)}/download`;
  const { buf } = await apiZip(url);
  return saveFromZip(sub, buf);
}

// ── cookie (záloha) ──────────────────────────────────────────────────────────

// z přihlášené stránky překladu udělá mapu { episode: zipUrl }
function parseEpisodeMap($) {
  const map = {};
  $('.divTableRow').each((_, row) => {
    const $row = $(row);
    const epTxt = $row.find('.table-dil').first().text().trim();
    const ep = Number(epTxt);
    if (!ep || Number.isNaN(ep)) return;
    const href = ($row.find('.table-down a[href]').first().attr('href') || '').trim();
    if (href && /\.zip$/i.test(href) && map[ep] == null) map[ep] = href;
  });
  return map;
}

async function viaCookie(sub) {
  const html = await getHtml(sub.url);
  if (/Tady nic nenajdeš/i.test(html)) {
    throw new AuthExpired('hanabi: nepřihlášeno (cookies vypršely?) — obnov HANABI_COOKIE.', DOMAIN);
  }
  const map = parseEpisodeMap(cheerio.load(html));
  const zipUrl = map[sub.episode];
  if (!zipUrl) throw new NotYetAvailable(`hanabi: na stránce není ZIP pro díl ${sub.episode} (${sub.url}).`);
  return saveFromZip(sub, await getBinary(zipUrl));
}

// ── rozhodování ──────────────────────────────────────────────────────────────

// druh chyby: busy (zkusit v dalším běhu) | auth | notyet | other
function kind(e) {
  if (e instanceof HostBusy) return 'busy';
  if (e instanceof AuthExpired) return 'auth';
  if (e instanceof NotYetAvailable) return 'notyet';
  if (e instanceof HanabiApiError) {
    if (e.status === 0 || e.status >= 500) return 'busy';
    if (e.status === 401 || e.status === 403) return 'auth';
  }
  return 'other';
}

// chyba API, když záloha není → převod na chybu, které rozumí fronta
function apiOnly(e) {
  switch (kind(e)) {
    case 'busy':
      return e instanceof HostBusy ? e : new HostBusy(`hanabi API je nedostupné (${e.message})`, DOMAIN);
    case 'auth':
      return new AuthExpired(`hanabi: ${e.message} — obnov HANABI_TOKEN.`, DOMAIN);
    case 'notyet':
      return e;
    default:
      return new Error(`hanabi API: ${e.message}`);
  }
}

// selhalo API i záloha
function bothFailed(a, c) {
  const ka = kind(a);
  const kc = kind(c);
  const msg = `API — ${a.message} | záloha přes cookie — ${c.message}`;
  if (ka === 'busy') return new HostBusy(`hanabi: ${msg}`, DOMAIN);
  if (ka === 'auth' && kc === 'auth') return new AuthExpired(`hanabi: obnov HANABI_TOKEN (${msg})`, DOMAIN);
  if (kc === 'notyet' && (ka === 'notyet' || a.status === 404)) return new NotYetAvailable(`hanabi: ${msg}`);
  return new Error(`hanabi: ${msg}`);
}

// AUTOMATICKÝ režim — API, při selhání záloha přes cookie
export async function download(sub) {
  let apiErr = null;
  if (tokenUsable()) {
    try {
      const res = await viaApi(sub);
      if (res) return res;
      apiErr = new NotYetAvailable(`hanabi: díl ${sub.episode} v API (zatím) není`);
    } catch (e) {
      if (e instanceof HostBusy) throw e; // limit API → počkat, přes web ho neobcházet
      apiErr = e;
    }
  } else if (hasToken()) {
    apiErr = new HanabiApiError('token byl před chvílí odmítnut (API se 10 min nezkouší)', 401);
  }

  if (!hasCookie()) {
    if (apiErr) throw apiOnly(apiErr);
    throw new AuthExpired('hanabi: chybí HANABI_TOKEN i HANABI_COOKIE — nastav v Coolify.', DOMAIN);
  }
  if (apiErr) console.warn(`[hanabi] sub ${sub.sub_id}: API — ${apiErr.message} → zkouším zálohu přes cookie`);
  try {
    const res = await viaCookie(sub);
    if (apiErr) console.log(`[hanabi] sub ${sub.sub_id}: staženo zálohou přes cookie`);
    return res;
  } catch (e) {
    throw apiErr ? bothFailed(apiErr, e) : e;
  }
}

// RUČNÍ režim (záloha) — uživatel vloží přesný ZIP odkaz z prohlížeče
export async function downloadFromUrl(sub, url) {
  if (!isValidHanabiUrl(url)) {
    throw new Error('Neplatný odkaz — musí být https://img.hanabi.fan/…/*.zip');
  }
  const zipBuf = await getBinary(url);
  return saveFromZip(sub, zipBuf);
}
