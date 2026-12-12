// scraper/run.js — jeden běh scrapu: feed -> detaily -> uložení -> stažení přímých.
import { CONFIG, assertConfig } from '../config.js';
import { getFeed } from './feed.js';
import { getDetail } from './detail.js';
import { downloadDirect } from './download.js';
import { downloadExtern, hasSourceFor } from './sources/index.js';
import { sleep, throttle, RateLimited, AuthExpired, NotYetAvailable, HostBusy } from './http.js';
import {
  getMeta, setMeta, upsertAnime, insertSub, getSub,
  markDownloaded, markFailed, markWaiting, startRun, finishRun,
  getDownloadCandidates, pendingExternByDomain, hiyoriIdForAnime,
} from '../db.js';
import { lookupAnilist } from './anilist.js';
import { beginSubsBatch, endSubsBatch, asManualUpload, manualKeyOf } from '../notify.js';

let running = false;
export const isRunning = () => running;

// Titulek na zdroji ještě není (NotYetAvailable) → čekej ve frontě max. tolik dní
// od prvního spatření, pak už ho označ jako chybu.
const EXTERN_WAIT_DAYS = Number(process.env.EXTERN_WAIT_DAYS) || 3;
function handleNotYet(sub, e) {
  const since = Date.parse(sub.first_seen || sub.added_date || '');
  const days = Number.isFinite(since) ? (Date.now() - since) / 86400000 : Infinity;
  if (days > EXTERN_WAIT_DAYS) {
    markFailed(sub.sub_id, `${e.message} (čekáno ${EXTERN_WAIT_DAYS} dny, vzdávám)`);
    return 'failed';
  }
  markWaiting(sub.sub_id, '⏳ ' + e.message);
  return 'waiting';
}

// Blokované zdroje/skupiny (CONFIG.blocked) — takové řádky se vůbec neevidují.
// Používá se pro archivy, které už máme kompletně naimportované jinudy, aby
// zbytečně nezůstávaly viset ve frontě jako „čeká na parser".
const norm = (s) => String(s || '').trim().toLowerCase();
const BLOCKED_DOMAINS = new Set((CONFIG.blocked?.domains || []).map(norm));
const BLOCKED_GROUPS = new Set((CONFIG.blocked?.groups || []).map(norm));

function isBlockedRow(row) {
  if (row.extern_domain && BLOCKED_DOMAINS.has(norm(row.extern_domain))) return true;
  if (row.group_name && BLOCKED_GROUPS.has(norm(row.group_name))) return true;
  return false;
}

// Naparsuje jedno anime z hiyori (detail) a uloží jeho titulky do DB.
// onlyEpisodes = Set čísel epizod → uloží jen ty díly (automatický scrape z feedu).
// onlyEpisodes = null/prázdné → uloží celou tabulku (ruční přidání přes URL).
// Vrací { found, added, title, anilistId, malId }.
export async function ingestAnime(hiyoriId, card = {}, { onlyEpisodes = null, manualAdd = false } = {}) {
  const detail = await getDetail(hiyoriId);
  upsertAnime({
    hiyori_id: hiyoriId,
    anilist_id: detail.anilist_id,
    mal_id: detail.mal_id,
    title: detail.title || card.title,
    type: detail.type,
  });

  // filtr na přidané epizody (jen u automatického scrape)
  const useFilter = onlyEpisodes && onlyEpisodes.size > 0;
  const rows = useFilter
    ? detail.rows.filter((r) => r.episode != null && onlyEpisodes.has(r.episode))
    : detail.rows;

  let added = 0;
  let blocked = 0;
  // Hromadné přidání (bez filtru = celé anime z hiyori linku) → jeden společný
  // čas, aby všechny díly patřily do JEDNÉ dávky a v přehledu byly pohromadě
  // popořadě. Autofetch (useFilter, typicky 1 nový díl) → čas per řádek, ať se
  // nový díl v přehledu ukáže sám nahoře.
  const batchSeen = new Date().toISOString();
  for (const row of rows) {
    if (isBlockedRow(row)) { blocked++; continue; }
    const changed = insertSub({
      sub_id: row.sub_id,
      hiyori_id: hiyoriId,
      anilist_id: detail.anilist_id,
      mal_id: detail.mal_id,
      anime_title: detail.title || card.title,
      episode: row.episode,
      lang: row.lang || card.lang,
      group_id: row.group_id,
      group_name: row.group_name,
      release: row.release,
      version: row.version,
      kind: row.kind,
      url: row.url,
      extern_domain: row.extern_domain,
      added_date: row.added_date || card.addedDate,
      first_seen: useFilter ? new Date().toISOString() : batchSeen,
      manual_add: manualAdd ? 1 : 0,
      status:
        row.kind === 'direct'
          ? CONFIG.downloadEnabled ? 'new' : 'not_downloaded'
          : 'pending_extern',
    });
    if (changed) added++;
  }
  return {
    found: rows.length,
    added,
    blocked,
    title: detail.title,
    anilistId: detail.anilist_id,
    malId: detail.mal_id,
  };
}

// Stahovací fáze — vezme frontu z DB, per-web limit, stáhne + nahraje na R2.
// Sdílená mezi plným během (runOnce) a ručním "jen stahování" (downloadOnce).
// Ruční přidání titulků: hiyori má anime (metadata), ale ne titulky
// (skupina je hostuje jen u sebe). Vytvoří PRÁZDNÉ záznamy pro rozsah dílů,
// ke kterým se pak ručně nahraje soubor přes 📤. Žádný odkaz — univerzální.
// Fake sub_id z rozsahu 900000000+ (deterministicky: nekoliduje s hiyori
// ani s hns variantami 700M; stejný díl 2× nevytvoří duplicitu).
// PRVNÍ sada dílu = staré pásmo (MANUAL_ID_BASE + hiyoriId*1000 + ep).
// DALŠÍ sady téhož dílu (jiná skupina/release) = variantní pásmo (>=1e9,
// deterministický FNV hash z hiyori|ep|group|release|lang) → leží vedle sebe.
const MANUAL_ID_BASE = 900000000;
const MANUAL_VARIANT_BASE = 1000000000; // 1e9 — nad manual pásmem (900M–999.999M) i vším ostatním (hiyori/hns 700M/archiv <1e9)

function manualNorm(s) { return String(s || '').trim().toLowerCase(); }
function manualFnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
// ID pro variantní sadu — deterministické z (hiyori|ep|group|release|lang).
// Stejná sada 2× → stejné ID → INSERT OR IGNORE přeskočí. Jiný release → jiné ID → založí vedle.
function manualVariantId(hiyoriId, ep, group, release, lang) {
  const key = [hiyoriId, ep, manualNorm(group), manualNorm(release), manualNorm(lang)].join('|');
  return MANUAL_VARIANT_BASE + (manualFnv1a(key) % 8000000000);
}

// ── Ruční titulky BEZ hiyori (anime na hiyori není, typicky 18+) ──────────
// Stejné prázdné záznamy jako addManualEpisodes, jen hiyori_id = NULL a ID
// z vlastního pásma (klíč = AniList ID, případně MAL ID):
//   1e12   + anilist*1000 + díl   (máme AniList ID)
//   1.5e12 + mal*1000 + díl       (AniList anime nezná → jen MAL)
// Další sady téhož dílu → variantní pásmo (hash s prefixem al:/mal:, nekoliduje s hiyori klíči).
const NOHIYORI_AL_BASE = 1_000_000_000_000;
const NOHIYORI_MAL_BASE = 1_500_000_000_000;

export async function addManualNoHiyori({ anilistId, malId, title, epFrom, epTo, lang, group, release }) {
  // 1) doplň chybějící údaje z AniListu (veřejné API, bez klíče)
  let info = null;
  let warning = null;
  try {
    info = await lookupAnilist({ anilistId, malId });
  } catch (e) {
    if (!title) throw new Error(e.message + ' — vyplň název ručně a zkus to znovu.');
    warning = `AniList nešel dotázat (${e.message}), použity jen zadané údaje.`;
  }
  if (anilistId && !info && !warning) {
    return { error: `AniList nezná anime s ID ${anilistId} — zkontroluj číslo.` };
  }
  const anilist_id = anilistId || info?.anilist_id || null;
  const mal_id = malId || info?.mal_id || null;
  const animeTitle = title || info?.title || null;
  if (!animeTitle) {
    return { error: `AniList nezná anime s MAL ID ${malId} — vyplň název (a případně AniList ID).` };
  }
  if (info && malId && info.mal_id && info.mal_id !== malId) {
    warning = `Pozor: AniList u tohoto anime uvádí MAL ${info.mal_id}, zadáno ${malId} (použito zadané).`;
  }

  // 2) už ho máme přes hiyori? → nerozdělovat na dvě hromádky
  const dup = hiyoriIdForAnime({ anilist_id, mal_id });
  if (dup) {
    return {
      error: `Tohle anime už máme pod hiyori #${dup.hiyori_id} (${String(dup.anime_title || '').replace(/\s*-\s*Hiyori$/i, '')}) — přidej ho přes hiyori.`,
    };
  }

  const from = Math.max(1, Number(epFrom) || 1);
  const to = Math.max(from, Number(epTo) || from);
  if (to > 999) return { error: 'Maximální číslo dílu je 999.' };

  const key = anilist_id ? `al:${anilist_id}` : `mal:${mal_id}`;
  const base = anilist_id
    ? NOHIYORI_AL_BASE + anilist_id * 1000
    : NOHIYORI_MAL_BASE + mal_id * 1000;
  const now = new Date().toISOString();

  let added = 0;
  for (let ep = from; ep <= to; ep++) {
    // stejná logika jako u hiyori: 1. sada dílu = základní ID, další sady = varianta
    const oldId = base + ep;
    const existing = getSub(oldId);
    const sameAsOld = existing
      && manualNorm(existing.group_name) === manualNorm(group)
      && manualNorm(existing.release) === manualNorm(release)
      && manualNorm(existing.lang) === manualNorm(lang);
    const sub_id = (!existing || sameAsOld) ? oldId : manualVariantId(key, ep, group, release, lang);
    const changed = insertSub({
      sub_id,
      hiyori_id: null,
      anilist_id,
      mal_id,
      anime_title: animeTitle,
      episode: ep,
      lang: lang || 'CZ',
      group_id: null,
      group_name: group || null,
      release: release || null,
      version: null,
      kind: 'manual',
      url: null,
      extern_domain: null,
      added_date: now,
      first_seen: now,
      status: 'not_downloaded', // čeká na ruční nahrání přes 📤 / 📦
    });
    if (changed) added++;
  }

  return {
    title: animeTitle,
    anilist_id,
    mal_id,
    from, to, added,
    episodes_total: info?.episodes ?? null,
    is_adult: info?.isAdult ?? null,
    warning,
  };
}

export async function addManualEpisodes(hiyoriId, { epFrom, epTo, lang, group, release }) {
  const detail = await getDetail(hiyoriId);
  upsertAnime({
    hiyori_id: hiyoriId,
    anilist_id: detail.anilist_id,
    mal_id: detail.mal_id,
    title: detail.title,
    type: detail.type,
  });

  const from = Math.max(1, Number(epFrom) || 1);
  const to = Math.max(from, Number(epTo) || from);
  const now = new Date().toISOString();

  let added = 0;
  const episodes = [];
  for (let ep = from; ep <= to; ep++) {
    // Rozhodnutí ID pro tuto sadu (skupina/release/jazyk) na tomto dílu:
    //  - Když staré pásmo (oldId) NEEXISTUJE → použij ho (1. sada dílu, zpětná kompat).
    //  - Když oldId existuje a jeho záznam odpovídá TÉTO sadě (stejná group+release+lang)
    //    → je to táž sada, cíl je oldId (INSERT OR IGNORE ji přeskočí, žádná duplicita).
    //  - Jinak (oldId patří JINÉ sadě) → variantní ID (deterministické z group/release/lang).
    const oldId = MANUAL_ID_BASE + hiyoriId * 1000 + ep;
    const existing = getSub(oldId);
    const sameAsOld = existing
      && manualNorm(existing.group_name) === manualNorm(group)
      && manualNorm(existing.release) === manualNorm(release)
      && manualNorm(existing.lang) === manualNorm(lang);
    const sub_id = (!existing || sameAsOld)
      ? oldId
      : manualVariantId(hiyoriId, ep, group, release, lang);
    const changed = insertSub({
      sub_id,
      hiyori_id: hiyoriId,
      anilist_id: detail.anilist_id,
      mal_id: detail.mal_id,
      anime_title: detail.title,
      episode: ep,
      lang: lang || 'CZ',
      group_id: null,
      group_name: group || null,
      release: release || null,
      version: null,
      kind: 'manual',
      url: null,
      extern_domain: null,
      added_date: now,
      first_seen: now,
      status: 'not_downloaded', // čeká na ruční nahrání přes 📤
    });
    if (changed) added++;
    episodes.push(ep);
  }

  return {
    title: detail.title,
    anilistId: detail.anilist_id,
    malId: detail.mal_id,
    from, to, added, episodes,
  };
}

async function downloadQueue({ log, stats }) {
  if (!CONFIG.downloadEnabled) {
    log('Stahování vypnuté (DOWNLOAD_ENABLED != true) — jen evidence.');
    return;
  }
  // vezmi širokou frontu a rozděl per web (direct = hiyori.cz)
  const candidates = getDownloadCandidates(500);
  const perHost = new Map();
  const hostOf = (s) => (s.kind === 'direct' ? 'hiyori.cz' : s.extern_domain || '?');
  // limit per web: výjimka z CONFIG.maxDownloadsPerHostOverrides, jinak společný
  const hostLimit = (h) => CONFIG.maxDownloadsPerHostOverrides?.[h] ?? CONFIG.maxDownloadsPerHost;
  const batch = [];

  for (const s of candidates) {
    if (CONFIG.maxDownloadsPerRun > 0 && batch.length >= CONFIG.maxDownloadsPerRun) break;
    if (s.kind === 'extern' && !hasSourceFor(s.extern_domain)) continue;
    const host = hostOf(s);
    const used = perHost.get(host) || 0;
    if (used >= hostLimit(host)) continue;
    perHost.set(host, used + 1);
    batch.push(s.sub_id);
  }

  stats.extern_pending = pendingExternByDomain()
    .filter((r) => !hasSourceFor(r.extern_domain))
    .reduce((sum, r) => sum + r.c, 0);

  const perHostSummary = [...perHost.entries()].map(([h, n]) => `${h}:${n}`).join(', ');
  log(
    `Ke stažení teď: ${batch.length}` +
    (perHostSummary ? ` (max ${CONFIG.maxDownloadsPerHost}/web, výjimky: ${Object.entries(CONFIG.maxDownloadsPerHostOverrides || {}).map(([h, n]) => `${h}=${n}`).join(', ') || '—'} — ${perHostSummary})` : '')
  );

  // weby, kde v TOMTO běhu vypršel login/cookie → zbytek té domény přeskočíme
  // (nemá smysl mlátit do mrtvé cookie a plodit desítky „chyba" řádků)
  const deadDomains = new Set();
  const domainOf = (s) => (s.kind === 'direct' ? 'hiyori.cz' : s.extern_domain || '?');

  for (const subId of batch) {
    const sub = getSub(subId);
    if (!sub) continue;
    const dom = domainOf(sub);
    if (deadDomains.has(dom)) {
      // login pro tento web už padl → nech titulek čekat (neoznačuj chybou), zkusí se po obnově cookie
      continue;
    }
    try {
      let res;
      if (sub.kind === 'direct') {
        res = await downloadDirect(sub);
      } else {
        const ext = await downloadExtern(sub);
        if (!ext.supported) continue;
        res = ext;
      }
      markDownloaded({
        sub_id: subId,
        filename: res.filename,
        local_path: res.local_path,
        file_bytes: res.file_bytes,
        r2_key: res.r2_key ?? null,
        unused_variants: res.unused_variants ?? null,
      });
      stats.downloaded++;
    } catch (e) {
      if (e instanceof RateLimited) {
        log('  ⛔ ' + e.message + ' — utínám stahování.');
        throw e;
      }
      if (e instanceof HostBusy) {
        // web je teď vytížený (limit API, výpadek) → titulek nech čekat, zbytek webu přeskoč
        deadDomains.add(e.domain || dom);
        log(`  ⏸ ${e.domain || dom}: ${e.message} → zbylé titulky z tohoto webu počkají na další běh.`);
        continue;
      }
      if (e instanceof AuthExpired) {
        // vypršelá cookie/session → označ tenhle titulek a přeskoč zbytek téhož webu
        markFailed(subId, e.message);
        stats.failed++;
        deadDomains.add(e.domain || dom);
        log(`  🔒 ${e.domain || dom}: ${e.message} → přeskakuji zbylé titulky z tohoto webu v tomto běhu.`);
        continue;
      }
      if (e instanceof NotYetAvailable) {
        if (handleNotYet(sub, e) === 'failed') {
          stats.failed++;
          log(`  ✗ stažení sub ${subId}: ${e.message} — čekáno ${EXTERN_WAIT_DAYS} dny, vzdávám.`);
        } else {
          log(`  ⏳ sub ${subId}: ${e.message} — nechávám ve frontě, zkusím příště.`);
        }
        await throttle();
        continue;
      }
      markFailed(subId, e.message);
      stats.failed++;
      log(`  ✗ stažení sub ${subId}: ${e.message}`);
    }
    await throttle();
  }
}

// Ruční "jen stahování" — dočistí frontu z DB, ŽÁDNÝ dotaz na hiyori feed.
export async function downloadOnce({ log = console.log } = {}) {
  if (running) {
    log('Už běží, přeskočeno.');
    return { skipped: true };
  }
  running = true;
  const runId = startRun();
  beginSubsBatch();          // addon dostane JEDNU zprávu až na konci běhu (notify.js)
  const stats = {
    feed_cards: 0, anime_checked: 0, new_subs: 0,
    downloaded: 0, extern_pending: 0, failed: 0,
  };
  let ok = 0;
  let errMsg = null;
  try {
    log('Ruční stahování z fronty (bez fetche na hiyori).');
    await downloadQueue({ log, stats });
    ok = 1;
    log(`Hotovo (jen stahování): staženo=${stats.downloaded}, chyby=${stats.failed}`);
  } catch (e) {
    errMsg = e.message;
    log('CHYBA stahování: ' + e.message);
  } finally {
    finishRun({ id: runId, ok, error: errMsg, ...stats });
    running = false;
    endSubsBatch();            // pošle, co se stihlo stáhnout (i po chybě); nic nového = nic
  }
  return { ok: !!ok, ...stats, error: errMsg };
}

// Stáhne JEDEN konkrétní záznam (tlačítko u čekajícího titulku v dashboardu).
// Obchází frontu i per-host limity — je to cílená ruční akce na jeden sub_id.
export async function downloadSingle(subId, { log = console.log } = {}) {
  if (!CONFIG.downloadEnabled) {
    return { ok: false, error: 'Stahování je vypnuté (DOWNLOAD_ENABLED != true).' };
  }
  const sub = getSub(subId);
  if (!sub) return { ok: false, error: 'Záznam nenalezen.' };
  if (sub.status === 'downloaded') {
    return { ok: false, error: 'Titulek je už stažený.' };
  }
  if (sub.kind === 'manual') {
    return { ok: false, error: 'Ruční záznam — nahraj titulek přes 📤.' };
  }
  if (sub.kind === 'extern' && !hasSourceFor(sub.extern_domain)) {
    return { ok: false, error: `Pro ${sub.extern_domain} zatím není parser.` };
  }

  try {
    let res;
    if (sub.kind === 'direct') {
      res = await downloadDirect(sub);
    } else {
      const ext = await downloadExtern(sub);
      if (!ext.supported) {
        return { ok: false, error: `Pro ${sub.extern_domain} zatím není parser.` };
      }
      res = ext;
    }
    // ruční ⬇ → zpráva addonu počká, až bude anime kompletní (notify.js)
    asManualUpload(manualKeyOf(sub), () => markDownloaded({
      sub_id: subId,
      filename: res.filename,
      local_path: res.local_path,
      file_bytes: res.file_bytes,
      r2_key: res.r2_key ?? null,
        unused_variants: res.unused_variants ?? null,
    }));
    log(`✓ ručně staženo sub ${subId} (${res.filename})`);
    return { ok: true, filename: res.filename, file_bytes: res.file_bytes };
  } catch (e) {
    if (e instanceof NotYetAvailable) {
      const st = handleNotYet(sub, e);
      const msg = st === 'failed'
        ? `${e.message} (čekáno ${EXTERN_WAIT_DAYS} dny — označeno jako chyba)`
        : `${e.message} — zůstává ve frontě, zkusí se při dalším běhu.`;
      log(`⏳ ruční stažení sub ${subId}: ${msg}`);
      return { ok: false, error: msg };
    }
    if (e instanceof HostBusy) {
      log(`⏸ ruční stažení sub ${subId}: ${e.message}`);
      return { ok: false, error: `${e.message} — zůstává ve frontě, zkus to později.` };
    }
    markFailed(subId, e.message);
    log(`✗ ruční stažení sub ${subId}: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

export async function runOnce({ log = console.log } = {}) {
  if (running) {
    log('Scrape už běží, přeskočeno.');
    return { skipped: true };
  }
  running = true;
  assertConfig();

  const runId = startRun();
  beginSubsBatch();          // addon dostane JEDNU zprávu až na konci běhu (notify.js)
  const stats = {
    feed_cards: 0, anime_checked: 0, new_subs: 0,
    downloaded: 0, extern_pending: 0, failed: 0,
  };
  let ok = 0;
  let errMsg = null;

  try {
    // 1) feed
    const feed = await getFeed();
    stats.feed_cards = feed.length;
    log(`Feed: ${feed.length} karet`);

    // 2) filtr podle času posledního běhu (s překryvem)
    const lastRunIso = getMeta('last_run_iso');
    let cutoff = null;
    if (lastRunIso) {
      cutoff = new Date(lastRunIso);
      cutoff.setMinutes(cutoff.getMinutes() - CONFIG.feedOverlapMin);
    }
    const fresh = feed.filter((c) => !cutoff || !c.addedAt || c.addedAt >= cutoff);

    // 3) seskup podle hiyori_id — posbírej VŠECHNY přidané epizody (anime může být ve feedu víckrát)
    const byId = new Map(); // hiyoriId -> { card, episodes:Set }
    for (const c of fresh) {
      if (!byId.has(c.hiyoriId)) byId.set(c.hiyoriId, { card: c, episodes: new Set() });
      if (c.episode != null) byId.get(c.hiyoriId).episodes.add(c.episode);
    }
    let ids = [...byId.keys()].slice(0, CONFIG.maxDetailsPerRun);
    log(`Ke kontrole: ${ids.length} anime (z ${byId.size} čerstvých)`);

    // 4) detaily — z detailu vezmi jen přidané epizody (dané feedem)
    let consecErrors = 0;
    for (const hiyoriId of ids) {
      stats.anime_checked++;
      const { card, episodes } = byId.get(hiyoriId);
      try {
        const r = await ingestAnime(hiyoriId, card, { onlyEpisodes: episodes });
        stats.new_subs += r.added;
        consecErrors = 0; // úspěch → vynulovat řadu chyb
      } catch (e) {
        if (e instanceof RateLimited) {
          log('  ⛔ ' + e.message + ' — utínám běh, ať nedostaneme ban.');
          throw e; // rate-limit = okamžitě ukončit celý běh
        }
        consecErrors++;
        log(`  ⚠ detail ${hiyoriId}: ${e.message} (chyb v řadě: ${consecErrors})`);
        if (consecErrors >= CONFIG.maxConsecutiveErrors) {
          throw new Error(
            `${consecErrors} chyb v řadě — utínám běh (server možná brzdí / je dole).`
          );
        }
      }
      await throttle();
    }

    // 5) stahování — sdílená fronta z DB (i nedostažené z minulých běhů)
    await downloadQueue({ log, stats });

    setMeta('last_run_iso', new Date().toISOString());
    ok = 1;
    log(
      `Hotovo: nové=${stats.new_subs}, staženo=${stats.downloaded}, ` +
      `extern_čeká=${stats.extern_pending}, chyby=${stats.failed}`
    );
  } catch (e) {
    errMsg = e.message;
    log('CHYBA běhu: ' + e.message);
  } finally {
    finishRun({ id: runId, ok, error: errMsg, ...stats });
    running = false;
    endSubsBatch();            // pošle, co se stihlo stáhnout (i po chybě); nic nového = nic
  }

  return { ok: !!ok, ...stats, error: errMsg };
}

// umožní spustit ručně: `node scraper/run.js`
if (import.meta.url === `file://${process.argv[1]}`) {
  runOnce().then(() => process.exit(0));
}
