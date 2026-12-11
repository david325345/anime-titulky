// scraper/sources/donghuasubs.js — parser pro donghuasubs.sk (DonghuaSubs, SK/CZ titulky k donghua).
//
// Nový web (12/2026) je React aplikace nad Supabase — HTML stránky odkazy na titulky nemají,
// všechno se čte z jejich databáze přes Supabase REST API. Ověřeno 11.12. ze serveru (Hetzner, bez proxy):
//   POST {SB}/auth/v1/token?grant_type=password  {email, password} + hlavička apikey (veřejný klíč z JS webu)
//        → access_token (platí 3600 s). Captcha NENÍ. Účet: env DONGHUASUBS_EMAIL / DONGHUASUBS_PASS.
//   GET  {SB}/rest/v1/episodes?series_id=eq.<uuid>&visible=eq.true  (apikey + Authorization: Bearer <token>)
//        → díly: season (číslo), episode_number (TEXT: „178", „01", i rozsah „1 - 12" = balík sezóny),
//          subtitle_url, no_correction (= „Bez korekcie (AI)"), episode_count, subtitle_count, patreon_early …
//   Filmy: movies?id=eq.<uuid> (subtitle_url) + movie_episodes?movie_id=eq.<uuid> (části filmu).
//
// hiyori odkazuje na stránku série https://www.donghuasubs.sk/series/<uuid> (film /movies/<uuid>).
// Titulky jsou VŠECHNY na MEGA: díl = mega.nz/file/…, balík sezóny = mega.nz/folder/… (megajs dešifruje).
//
// Výběr dílu (nic se nehádá):
//   sezóna z názvu na hiyori („7th Season", „Season 7", „S7"); bez sezóny v názvu jen když má série
//   na webu jedinou sezónu. Číslo dílu přesně, jinak rozsah balíku (soubor ve složce/ZIPu podle čísla v názvu).
//   Díl na webu ještě není / je bez odkazu na titulky (Patreon dřív, jen video) → NotYetAvailable (čeká).
//   Víc kandidátů, víc sezón bez určení, nejasný soubor v balíku → CHYBA se seznamem, nic se nestáhne.
// Díl „Bez korekcie (AI)" → skupina s příponou „ AI" (jako Subi-neko).

import { File as MegaFile } from 'megajs';
import AdmZip from 'adm-zip';
import { CONFIG } from '../../config.js';
import { saveSubFile } from '../download.js';
import { hostGate } from '../ratelimit.js';
import { AuthExpired, NotYetAvailable } from '../http.js';
import { setGroupName } from '../../db.js';

export const name = 'donghuasubs.sk';
const DOMAIN = 'donghuasubs.sk';

const cfg = () => CONFIG.donghuasubs || {};
const sbUrl = () => String(cfg().supabaseUrl || '').replace(/\/+$/, '');
const sbKey = () => String(cfg().supabaseKey || '');

// ── přihlášení + REST ───────────────────────────────────────────────────────
let session = null; // { token, until }

async function login(domain) {
  const { email, pass } = cfg();
  if (!email || !pass) throw new AuthExpired('donghuasubs: chybí DONGHUASUBS_EMAIL / DONGHUASUBS_PASS (nastav v Coolify).', domain);
  session = null;
  const url = `${sbUrl()}/auth/v1/token?grant_type=password`;
  await hostGate(url);
  const res = await fetch(url, {
    method: 'POST',
    headers: { apikey: sbKey(), 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ email, password: pass }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if ([400, 401, 403].includes(res.status)) {
    const why = j.error_description || j.msg || j.message || j.error || '?';
    throw new AuthExpired(`donghuasubs: přihlášení odmítnuto (HTTP ${res.status}: ${why}) — zkontroluj DONGHUASUBS_EMAIL / DONGHUASUBS_PASS.`, domain);
  }
  if (!res.ok || !j.access_token) throw new Error(`donghuasubs: přihlášení selhalo (HTTP ${res.status}).`);
  const ttl = Math.max(60, Number(j.expires_in || 3600) - 120); // rezerva 2 min
  session = { token: j.access_token, until: Date.now() + ttl * 1000 };
  console.log('[donghuasubs] přihlášeno');
}

async function rest(path, domain) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!session || Date.now() > session.until) await login(domain);
    const url = `${sbUrl()}/rest/v1/${path}`;
    await hostGate(url);
    const res = await fetch(url, {
      headers: { apikey: sbKey(), Authorization: `Bearer ${session.token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(30000),
    });
    const txt = await res.text().catch(() => '');
    if (res.status === 401) {
      session = null;
      if (attempt === 0) continue; // token vypršel dřív → jednou znovu
      throw new AuthExpired('donghuasubs: API odmítá token i po novém přihlášení.', domain);
    }
    if (!res.ok) throw new Error(`donghuasubs: API HTTP ${res.status} (${txt.replace(/\s+/g, ' ').slice(0, 150)}).`);
    try { return JSON.parse(txt); } catch { throw new Error('donghuasubs: API nevrátilo JSON.'); }
  }
  throw new Error('donghuasubs: API nedostupné.');
}

// ── odkaz z hiyori ──────────────────────────────────────────────────────────
export function refFromUrl(url) {
  try {
    const m = new URL(url).pathname.match(/^\/(series|movies)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    return m ? { kind: m[1].toLowerCase(), id: m[2].toLowerCase() } : null;
  } catch { return null; }
}

// díly série / části filmu — drží 15 min (víc dílů téže série v běhu = jeden dotaz)
const LIST_TTL_MS = 15 * 60 * 1000;
const listCache = new Map();
async function loadList(ref, domain) {
  const key = `${ref.kind}:${ref.id}`;
  const hit = listCache.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.data;
  let data;
  const EP_COLS = 'id,season,episode_number,title,subtitle_url,no_correction,episode_count,subtitle_count';
  if (ref.kind === 'series') {
    const eps = await rest(`episodes?series_id=eq.${ref.id}&visible=eq.true&select=${EP_COLS}&order=season.asc,sort_order.asc`, domain);
    if (!eps.length) {
      const s = await rest(`series?id=eq.${ref.id}&select=id,title`, domain);
      if (!s.length) throw new Error(`donghuasubs: série ${ref.id} na webu není.`);
    }
    data = { episodes: eps };
  } else {
    const m = await rest(`movies?id=eq.${ref.id}&select=*`, domain);
    if (!m.length) throw new Error(`donghuasubs: film ${ref.id} na webu není.`);
    const parts = await rest(`movie_episodes?movie_id=eq.${ref.id}&visible=eq.true&select=*&order=sort_order.asc`, domain);
    data = { movie: m[0], parts };
  }
  listCache.set(key, { at: Date.now(), data });
  return data;
}

// ── výběr dílu ──────────────────────────────────────────────────────────────
// sezóna z názvu na hiyori; římské číslice („Douluo Dalu II") jsou součást názvu, ne sezóna
export function seasonFromTitle(title) {
  const t = String(title || '');
  const m = t.match(/(\d{1,2})\s*(?:st|nd|rd|th)\s+season\b/i)
    || t.match(/\bseason\s*(\d{1,2})\b/i)
    || t.match(/\bS(\d{1,2})\b/);
  return m ? Number(m[1]) : null;
}

// episode_number (TEXT) → [od, do]: „178" → [178,178], „1 - 12" → [1,12]; jiné → null
export function epRange(v) {
  const m = String(v ?? '').trim().match(/^(?:ep\.?\s*)?0*(\d{1,4})(?:\s*[-–—]\s*0*(\d{1,4}))?$/i);
  if (!m) return null;
  const a = Number(m[1]), b = m[2] != null ? Number(m[2]) : a;
  return a <= b ? [a, b] : [b, a];
}

const epLabel = (e) => String(e.episode_number ?? '?').replace(/\s+/g, '');
function seasonSummary(entries) {
  const by = new Map();
  for (const e of entries) {
    const s = e.season ?? 1;
    if (!by.has(s)) by.set(s, []);
    if (e.subtitle_url) by.get(s).push(epLabel(e));
  }
  return [...by].sort((a, b) => a[0] - b[0])
    .map(([s, eps]) => `S${s}: ${eps.length ? eps.join(', ') : 'bez titulků'}`).join('; ');
}

// Vybere záznam dílu. season === undefined → z názvu na hiyori (filmy posílají season 1).
export function pickEntry(entries, sub, season) {
  const all = entries.map((e) => ({ ...e, season: e.season ?? 1 }));
  if (!all.length) throw new NotYetAvailable('donghuasubs: na webu zatím nejsou žádné díly.');
  const seasons = [...new Set(all.map((e) => e.season))].sort((a, b) => a - b);
  const title = String(sub.anime_title || '').replace(/\s*-\s*Hiyori\s*$/i, '');

  if (season == null) {
    season = seasonFromTitle(title);
    if (season == null) {
      if (seasons.length !== 1) {
        throw new Error(`donghuasubs: série má na webu víc sezón (${seasonSummary(all)}) a z názvu „${title}" nejde poznat, která to je.`);
      }
      season = seasons[0];
    }
  }
  const inSeason = all.filter((e) => e.season === season);
  if (!inSeason.length) {
    throw new NotYetAvailable(`donghuasubs: sezóna ${season} na webu zatím není (${seasonSummary(all)}).`);
  }

  // bez čísla dílu (film) → jen když je jediný záznam s titulky
  if (sub.episode == null || sub.episode === '') {
    const ready = inSeason.filter((e) => e.subtitle_url);
    if (ready.length === 1) return ready[0];
    if (!ready.length) throw new NotYetAvailable('donghuasubs: na webu zatím nejsou titulky.');
    throw new Error(`donghuasubs: záznam bez čísla dílu, ale web má víc dílů s titulky (${seasonSummary(inSeason)}).`);
  }

  const ep = Number(sub.episode);
  const hits = inSeason.map((e) => ({ e, r: epRange(e.episode_number) }))
    .filter((x) => x.r && ep >= x.r[0] && ep <= x.r[1]);
  const exact = hits.filter((x) => x.r[0] === x.r[1]);
  const range = hits.filter((x) => x.r[0] !== x.r[1]);
  let ready = exact.filter((x) => x.e.subtitle_url);
  if (!ready.length) ready = range.filter((x) => x.e.subtitle_url);
  if (!ready.length) {
    if (hits.length) throw new NotYetAvailable(`donghuasubs: díl ${ep} (S${season}) je na webu zatím bez titulků.`);
    throw new NotYetAvailable(`donghuasubs: díl ${ep} (S${season}) na webu zatím není (${seasonSummary(inSeason)}).`);
  }
  if (ready.length === 1) return ready[0].e;
  const corrected = ready.filter((x) => !x.e.no_correction); // verze s korekcí má přednost před AI
  if (corrected.length === 1) return corrected[0].e;
  throw new Error(`donghuasubs: díl ${ep} (S${season}) má na webu víc záznamů s titulky (${ready.map((x) => `„${x.e.title || epLabel(x.e)}"`).join(', ')}).`);
}

function pickMovieEntry(data, sub) {
  const parts = (data.parts || []).map((p) => ({ ...p, season: 1 }));
  const m = data.movie;
  if (parts.filter((p) => p.subtitle_url).length > 1) return pickEntry(parts, sub, 1);
  if (m.subtitle_url) return { ...m, season: 1, episode_number: String(sub.episode ?? 1) };
  return pickEntry(parts, { ...sub, episode: null }, 1);
}

// ── soubor v balíku (MEGA složka / ZIP) ─────────────────────────────────────
const SUB_RE = /\.(ass|ssa|srt|vtt)$/i;
const isZip = (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b; // "PK"
const isRar = (b) => b.subarray(0, 4).toString('latin1') === 'Rar!';
const is7z = (b) => b.length > 2 && b[0] === 0x37 && b[1] === 0x7a;  // "7z"

// číslo dílu z názvu souboru („… S06E05", „… - 05", „Ep 5", „díl 5"; jinak jediné samostatné číslo)
export function epFromName(fileName) {
  const b = String(fileName || '').split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,4}$/i, '').replace(/_/g, ' ');
  const m = b.match(/S\d{1,2}\s*E(\d{1,4})/i)
    || b.match(/(?:^|[^a-z0-9])(?:ep|e)\.?\s*(\d{1,4})(?![\dp])/i)
    || b.match(/(?:díl|diel|epiz[oó]da|episode)\s*(\d{1,4})/i)
    || b.match(/\s[-–]\s*0*(\d{1,4})(?:v\d+)?(?![\dp])/);
  if (m) return Number(m[1]);
  const rest = b
    .replace(/\[[^\]]*\]|\([^)]*\)|\{[^}]*\}/g, ' ')
    .replace(/\b(?:\d{3,4}p|[248]k|[xh]\.?26[45]|10\s?bit|(?:19|20)\d{2})\b/gi, ' ')
    .replace(/\b(?:S|sez[oó]n[ay]?|season)\s*\d{1,2}\b/gi, ' ');
  const nums = [...new Set((rest.match(/\d{1,4}/g) || []).map(Number))];
  return nums.length === 1 ? nums[0] : null;
}

// files: [{ name, … }] → vybraný soubor. single = záznam je jeden díl (osamocený soubor bereme bez čísla).
export function pickFile(files, ep, where, single) {
  const subs = files.filter((f) => SUB_RE.test(f.name));
  const names = (subs.length ? subs : files).map((f) => f.name).slice(0, 15).join(', ') || 'prázdné';
  if (!subs.length) throw new Error(`donghuasubs: v ${where} nejsou titulky (.ass/.srt): ${names}.`);
  if (subs.length === 1 && (single || epFromName(subs[0].name) === ep)) return subs[0];
  let hit = subs.filter((f) => epFromName(f.name) === ep);
  if (hit.length > 1) {
    const ass = hit.filter((f) => /\.ass$/i.test(f.name));
    if (ass.length === 1) hit = ass;
  }
  if (hit.length === 1) return hit[0];
  throw new Error(`donghuasubs: v ${where} nevím, který soubor je díl ${ep} (${names}) — nahraj ručně.`);
}

// ── MEGA ────────────────────────────────────────────────────────────────────
// → { buf, name } pro soubor, { files: [{ name, get() }] } pro složku
async function megaOpen(url) {
  let f;
  try {
    f = MegaFile.fromURL(url);
    await f.loadAttributes();
  } catch (e) {
    throw new Error(`donghuasubs: MEGA odkaz nejde otevřít (${e.message}) — ${url}`);
  }
  if (!f.directory) return { buf: await f.downloadBuffer({}), name: f.name };
  const files = [];
  const walk = (dir) => {
    for (const c of dir.children || []) {
      if (c.directory) walk(c);
      else files.push({ name: c.name, get: () => c.downloadBuffer({}) });
    }
  };
  walk(f);
  return { files, name: f.name };
}

const looksLikeSub = (buf) => {
  const head = buf.subarray(0, 3000).toString('utf8').replace(/^﻿/, '');
  return /\[Script Info\]/i.test(head) || /^\s*WEBVTT/.test(head)
    || /^\s*\d+\s*\r?\n\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(head);
};

// Najde a stáhne titulek. Vrací { buf, filename, ai } (bez ukládání). mega = jen pro testy.
export async function fetchSub(sub, { mega = megaOpen } = {}) {
  const domain = sub.extern_domain || DOMAIN;
  const ref = refFromUrl(sub.url);
  if (!ref) throw new Error(`donghuasubs: z odkazu nejde poznat sérii ani film (${sub.url}).`);

  const data = await loadList(ref, domain);
  const entry = ref.kind === 'series' ? pickEntry(data.episodes, sub) : pickMovieEntry(data, sub);
  const ep = sub.episode == null || sub.episode === '' ? null : Number(sub.episode);
  const r = epRange(entry.episode_number);
  const single = !r || r[0] === r[1];
  const label = ep != null ? `díl ${ep}` : 'film';

  const got = await mega(entry.subtitle_url);
  let buf, fname;
  if (got.files) {
    const f = pickFile(got.files, ep, `MEGA složce „${got.name || '?'}"`, single);
    buf = await f.get();
    fname = f.name;
  } else {
    buf = got.buf;
    fname = got.name || '';
  }
  if (isRar(buf) || is7z(buf)) {
    throw new Error(`donghuasubs: ${label} je na MEGA jako archiv ${isRar(buf) ? 'RAR' : '7z'} (${fname}) — zatím neumím rozbalit, nahraj ručně.`);
  }
  if (isZip(buf)) {
    const entries = new AdmZip(buf).getEntries().filter((e) => !e.isDirectory)
      .map((e) => ({ name: e.entryName.replace(/\\/g, '/').split('/').pop(), entry: e }));
    const pick = pickFile(entries, ep, `ZIPu „${fname}"`, single);
    buf = pick.entry.getData();
    fname = pick.name;
  }
  if (!buf?.length || !looksLikeSub(buf)) {
    throw new Error(`donghuasubs: soubor z MEGA nevypadá jako titulky (${fname || '?'}, ${buf?.length || 0} B).`);
  }
  if (!SUB_RE.test(fname)) fname = `donghuasubs-${ref.id.slice(0, 8)}-${ep != null ? String(ep).padStart(2, '0') : 'film'}.ass`;
  return { buf, filename: fname, ai: !!entry.no_correction };
}

// skupina s příponou „ AI" (díl „Bez korekcie (AI)")
export function withAI(group) {
  const g = String(group || 'DonghuaSubs').trim();
  return /\bAI$/i.test(g) ? g : `${g} AI`;
}

export async function download(sub) {
  const r = await fetchSub(sub);
  if (!r.ai) return saveSubFile(sub, r.buf, r.filename);
  const group = withAI(sub.group_name);
  const saved = await saveSubFile({ ...sub, group_name: group }, r.buf, r.filename);
  setGroupName(sub.sub_id, group);
  return saved;
}
