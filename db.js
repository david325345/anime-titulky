// db.js — SQLite (better-sqlite3). Jeden writer = tato služba, takže běžné zápisy jsou OK.
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';
import { classifyQuality } from './scraper/quality.js';
import { notifySubsChanged, setIncompleteCheck, notifyRequestStatus } from './notify.js';

fs.mkdirSync(CONFIG.dataDir, { recursive: true });
export const dbPath = path.join(CONFIG.dataDir, 'hiyori.db');

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 8000');

// releaseGroup(raw) — z dlouhého release stringu vytáhne jen skupinu (pro addon/Stremio label).
// "[SubsPlease] Solo Leveling - 18 (720p) [ABCD]" -> "SubsPlease"
// "(SubPlease + [Erai-raws]-1080)" -> "SubPlease + Erai-raws"
// Konzervativní: když nenajde čistou skupinu (BD/Bluray/BDRip…), vrátí originál. NEMĚNÍ DB, jen výstup.
export function releaseGroup(raw) {
  if (!raw) return raw;
  let s = String(raw).trim();
  if (/^\(.*\)$/.test(s)) s = s.slice(1, -1).trim(); // odsekni obalové ()
  const junk = /^(\d{3,4}p|x26[45]|h\.?26[45]|hevc|avc|web|web-?dl|webrip|bd|bdrip|blu-?ray|remux|aac\d?|ddp?\d?|eac3|flac|opus|multi|dual|\d+bit|nf|amzn|dsnp|hulu|cr|sub|subs|dub|cz|sk|en|nc|op|ed)$|^[0-9a-f]{6,8}$/i;
  const groups = [];
  for (const p of s.split(/\s*\+\s*/)) {
    const b = p.match(/\[([^\]]+)\]/);
    let g = b ? b[1].trim() : (p.trim().match(/^[\w][\w.\-]*/) || [''])[0];
    g = g.replace(/-\d+$/, '').trim();
    if (g && !junk.test(g)) groups.push(g);
  }
  const uniq = [...new Set(groups)];
  return uniq.length ? uniq.join(' + ') : String(raw).trim();
}

// Zobrazovaný release pro addon/Stremio. Strojová (BD auto) verze: release už drží
// „🤖 BD · <Tosho grupa>" a group_name = PŮVODNÍ CZ grupa → Stremio: „CZ | HNS | 🤖 BD · …".
// Zpětná kompat pro staré řádky (release jen '🤖 BD', grupa v group_name): doplň grupu.
export function subRelease(r) {
  if (r && r.kind === 'machine') {
    if (/·/.test(r.release || '')) return r.release; // nový formát (už kompletní)
    return r.group_name ? `${r.release} · ${r.group_name}` : r.release; // starý řádek
  }
  return releaseGroup(r ? r.release : null);
}

// akihabara.db — archiv mrtvých webů (akihabara, TeamNS, NeoExorcist… — zdroj v extern_domain).
// Služba z něj čte; zapisují do něj JEN ruční opravy přes POST /api/subs/edit (subedit.js).
// Deník v režimu DELETE = archiv je vždy jeden soubor bez -wal/-shm (importy z PC ho
// stahují a nahrávají celý přes R2). Když zápis nejde (třeba souborový systém jen pro
// čtení), otevře se read-only a opravy archivu endpoint odmítne. Když soubor chybí,
// akiDb = null a všechny akihabara dotazy se přeskočí (služba běží dál jen s hiyori).
export const akiDbPath = path.join(CONFIG.dataDir, 'akihabara.db');
export let akiDb = null;
export let akiWritable = false;
try {
  if (fs.existsSync(akiDbPath)) {
    let h = null;
    try {
      h = new Database(akiDbPath, { fileMustExist: true });
      h.pragma('journal_mode = DELETE');
      akiWritable = true;
    } catch (e) {
      try { h?.close(); } catch {}
      console.warn(`[akihabara] zápis do archivu nejde (${e.message}) — otevírám jen pro čtení`);
      h = new Database(akiDbPath, { readonly: true, fileMustExist: true });
    }
    akiDb = h;
    akiDb.pragma('busy_timeout = 8000');
    const n = akiDb.prepare('SELECT COUNT(*) c FROM subs').get().c;
    console.log(`[akihabara] archiv připojen: ${n} titulků (${akiWritable ? 'opravy povolené' : 'read-only'})`);
  } else {
    console.log('[akihabara] /data/akihabara.db nenalezen — archiv se přeskočí');
  }
} catch (e) {
  console.error('[akihabara] chyba otevření archivu:', e.message);
  akiDb = null;
}

db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- cache mapování hiyori_id -> externí ID (detail navštěvujeme jen kvůli novým titulkům)
CREATE TABLE IF NOT EXISTS anime_map (
  hiyori_id   INTEGER PRIMARY KEY,
  anilist_id  INTEGER,
  mal_id      INTEGER,
  title       TEXT,
  type        TEXT,
  first_seen  TEXT,
  last_seen   TEXT
);

-- jeden řádek = jeden titulek. sub_id = dedup klíč (z hiyori).
CREATE TABLE IF NOT EXISTS subs (
  sub_id        INTEGER PRIMARY KEY,
  hiyori_id     INTEGER,
  anilist_id    INTEGER,
  mal_id        INTEGER,
  anime_title   TEXT,
  episode       INTEGER,
  lang          TEXT,          -- CZ / SK
  group_id      INTEGER,
  group_name    TEXT,
  release       TEXT,          -- na jaký video release titulek sedí
  version       TEXT,
  kind          TEXT,          -- 'direct' | 'extern'
  url           TEXT,          -- downloadsubtitles?id=... NEBO externí URL
  extern_domain TEXT,          -- NULL | wosir.cz | hns.sk | ...
  added_date    TEXT,          -- datum přidání na hiyori (jak ho hlásí web)
  first_seen    TEXT,          -- kdy to poprvé viděl scraper
  status        TEXT,          -- 'new' | 'downloaded' | 'failed' | 'pending_extern' | 'skipped'
  error         TEXT,
  filename      TEXT,
  local_path    TEXT,
  file_bytes    INTEGER,
  r2_key        TEXT,           -- klíč na R2 (subs/{anilist}/E{ep}/...gz)
  downloaded_at TEXT,
  manual_add    INTEGER DEFAULT 0  -- 0 = automatický scrape, 1 = ručně přidané přes URL (ve frontě až potom)
);
CREATE INDEX IF NOT EXISTS idx_subs_status   ON subs(status);
CREATE INDEX IF NOT EXISTS idx_subs_anilist  ON subs(anilist_id);
CREATE INDEX IF NOT EXISTS idx_subs_seen     ON subs(first_seen);

-- log jednotlivých běhů scrapu (pro dashboard)
CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at     TEXT,
  finished_at    TEXT,
  ok             INTEGER,       -- 1/0
  feed_cards     INTEGER,
  anime_checked  INTEGER,
  new_subs       INTEGER,
  downloaded     INTEGER,
  extern_pending INTEGER,
  failed         INTEGER,
  error          TEXT
);
`);

// --- migrace: doplní chybějící sloupce ve starších DB (idempotentně) ---
function ensureColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}
ensureColumn('subs', 'r2_key', 'TEXT');
ensureColumn('subs', 'manual_add', 'INTEGER DEFAULT 0');
// machine_of = sub_id původního titulku, ze kterého tenhle vznikl přečasem na
// BD („BD auto"). NULL u běžných záznamů. Umožní schovat strojové verze z
// hlavního výpisu a zobrazit je na webu pod původním řádkem.
ensureColumn('subs', 'machine_of', 'INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_subs_machine_of ON subs(machine_of)');
// machine_source = odkud pochází originál strojové verze ('hiyori' | 'akihabara').
// Rozlišuje ID prostory (hiyori sub_id vs archivní akihabara_id se můžou krýt),
// aby vazba machine_of byla jednoznačná. NULL u legacy řádků bereme jako hiyori.
ensureColumn('subs', 'machine_source', 'TEXT');
// machine_ref = infohash BD/DVD releasu, ze kterého vzniklo časování strojovky
// (ruční volba ripu podle něj pozná díly udělané z JINÉHO ripu).
ensureColumn('subs', 'machine_ref', 'TEXT');
// unused_variants = seznam release, které zdroj (hns) nabízel navíc, ale nepoužily
// se (stáhla se jen jedna varianta). Slouží jen jako upozornění v dashboardu, ať
// je vidět, že by šlo doplnit další variantu ručně. Text (čárkou oddělené názvy).
ensureColumn('subs', 'unused_variants', 'TEXT');
// quality = na jaký video zdroj je titulek načasovaný ('BD' | 'DVD' | 'WEB-DL').
// Určuje se automaticky z pole `release`. quality_locked=1 znamená, že hodnotu
// nastavil člověk ručně v dashboardu → automat ji už nikdy nepřepíše.
ensureColumn('subs', 'quality', 'TEXT');
ensureColumn('subs', 'quality_locked', 'INTEGER DEFAULT 0');

// Preferovaný BD/DVD release na anime (sticky): jakmile se jeden díl přečasuje
// úspěšně proti nějakému Tosho releasu, drží se to samé at_id i pro další díly
// (i napříč časem, i u přečasu jednoho dílu). Batch má na 99 % všechny díly.
db.exec(`CREATE TABLE IF NOT EXISTS bd_pref (
  anilist_id INTEGER PRIMARY KEY,
  at_id      INTEGER NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
)`);
// RUČNÍ volba ripu (David: „ruční vždy vede"): pinned=1 → všechny díly anime se
// přečasují JEN podle tohoto releasu (infohash), bez automatiky a bez zálohy.
ensureColumn('bd_pref', 'infohash', 'TEXT');
ensureColumn('bd_pref', 'pinned', 'INTEGER DEFAULT 0');
ensureColumn('bd_pref', 'label', 'TEXT');

// ── Verze titulků s vloženými fonty (fontjobs.js) ────────────────────────────
// Jeden řádek = jeden titulek, src = 'hiyori' (tahle DB) | 'aki' (archiv akihabara.db,
// ID prostory se můžou krýt). r2_key = ze kterého souboru verze vznikla — když se
// soubor titulku změní, výsledek přestane platit. fonts_key = verze s fonty na R2
// (originál zůstává). state: ok | missing (něco chybí i v knihovně) | none (není co
// vkládat) | skip (není .ass) | error. lib_version = verze knihovny při zpracování
// (u 'missing' se po přidání fontů zkusí znovu).
db.exec(`CREATE TABLE IF NOT EXISTS sub_fonts (
  src         TEXT NOT NULL,
  sub_id      INTEGER NOT NULL,
  r2_key      TEXT,
  fonts_key   TEXT,
  fonts_bytes INTEGER,
  state       TEXT,
  embedded    TEXT,
  missing     TEXT,
  note        TEXT,
  lib_version TEXT,
  at          TEXT,
  PRIMARY KEY (src, sub_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_sub_fonts_state ON sub_fonts(state)');

const _getSubFonts = db.prepare('SELECT * FROM sub_fonts WHERE src=? AND sub_id=?');
const _setSubFonts = db.prepare(`
  INSERT INTO sub_fonts (src, sub_id, r2_key, fonts_key, fonts_bytes, state, embedded, missing, note, lib_version, at)
  VALUES (@src, @sub_id, @r2_key, @fonts_key, @fonts_bytes, @state, @embedded, @missing, @note, @lib_version, @at)
  ON CONFLICT(src, sub_id) DO UPDATE SET
    r2_key=excluded.r2_key, fonts_key=excluded.fonts_key, fonts_bytes=excluded.fonts_bytes,
    state=excluded.state, embedded=excluded.embedded, missing=excluded.missing,
    note=excluded.note, lib_version=excluded.lib_version, at=excluded.at
`);
const _delSubFonts = db.prepare('DELETE FROM sub_fonts WHERE src=? AND sub_id=?');
export const getSubFonts = (src, subId) => _getSubFonts.get(src, Number(subId)) || null;
export const setSubFonts = (row) => _setSubFonts.run({
  fonts_key: null, fonts_bytes: null, embedded: null, missing: null, note: null, lib_version: null, ...row,
});
// smaže evidenci a vrátí původní řádek (volající smaže verzi s fonty z R2)
export function dropSubFonts(src, subId) {
  const old = getSubFonts(src, subId);
  if (old) _delSubFonts.run(src, Number(subId));
  return old;
}
// Verze s fonty pro víc titulků najednou → Map 'src:id' → řádek (jen ty s fonts_key).
// Bez argumentu vrátí všechny (pro /api/all — tabulka je malá, jen vyžádané titulky).
export function subFontsServed(items = null) {
  const map = new Map();
  if (!items) {
    for (const r of db.prepare('SELECT * FROM sub_fonts WHERE fonts_key IS NOT NULL').all()) map.set(`${r.src}:${r.sub_id}`, r);
    return map;
  }
  for (const [src, ids] of groupIds(items)) {
    for (let i = 0; i < ids.length; i += 500) {
      const part = ids.slice(i, i + 500);
      const rows = db
        .prepare(`SELECT * FROM sub_fonts WHERE src=? AND sub_id IN (${part.map(() => '?').join(',')})`)
        .all(src, ...part);
      for (const r of rows) map.set(`${r.src}:${r.sub_id}`, r);
    }
  }
  return map;
}
function groupIds(items) {
  const g = new Map();
  for (const it of items) {
    if (!g.has(it.src)) g.set(it.src, []);
    g.get(it.src).push(Number(it.sub_id));
  }
  return g;
}
// stručný stav pro dashboard (jen když patří k aktuálnímu souboru titulku)
export function fontsBrief(fr, r2Key = null) {
  if (!fr || (r2Key && fr.r2_key !== r2Key)) return null;
  const names = (json, pick) => {
    try { return [...new Set((JSON.parse(json || '[]') || []).map(pick))]; } catch { return []; }
  };
  return {
    state: fr.state,
    embedded: names(fr.embedded, (e) => e.font),
    missing: names(fr.missing, (m) => m.font),
    note: fr.note || null,
    at: fr.at,
    has_file: !!fr.fonts_key,
  };
}

// přehled pro dashboard: počty podle stavu + titulky s chybějícími fonty
export function subFontsOverview() {
  const counts = Object.fromEntries(
    db.prepare('SELECT state, COUNT(*) AS c FROM sub_fonts GROUP BY state').all().map((r) => [r.state, r.c])
  );
  const missingRows = db
    .prepare("SELECT src, sub_id, r2_key, missing, lib_version FROM sub_fonts WHERE state='missing'")
    .all();
  return { counts, missingRows };
}

// Háčky pro fontjobs.js (registruje se sám — db.js ho kvůli cyklu neimportuje):
// saved = titulek se uložil / změnil → vložit fonty; dropped = soubor zmizel.
const fontHooks = { saved: null, dropped: null };
export function setFontHooks({ saved = null, dropped = null } = {}) {
  fontHooks.saved = saved;
  fontHooks.dropped = dropped;
}
const fontsSaved = (subId) => { try { fontHooks.saved?.('hiyori', subId); } catch (e) { console.warn('[fonty]', e.message); } };
const fontsDropped = (subId) => { try { fontHooks.dropped?.('hiyori', subId); } catch (e) { console.warn('[fonty]', e.message); } };

// Požadavky na přidání anime z hiyori extension (POST /api/request-anime).
db.exec(`CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hiyori_id INTEGER NOT NULL,
  anilist_id INTEGER,
  title TEXT,
  status TEXT DEFAULT 'pending',
  requested_at TEXT DEFAULT (datetime('now')),
  ip TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status)');
db.exec('CREATE INDEX IF NOT EXISTS idx_requests_hiyori ON requests(hiyori_id)');

// Vloží požadavek. Vrací { status: 'ok' } nebo { status: 'already_requested' }
// když už existuje pending/done pro stejné hiyori_id (rejected povolí nový).
export function insertRequest({ hiyori_id, anilist_id = null, title = null, ip = null }) {
  const existing = db
    .prepare("SELECT status FROM requests WHERE hiyori_id=? AND status IN ('pending','done') LIMIT 1")
    .get(hiyori_id);
  if (existing) return { status: 'already_requested', prev: existing.status };
  db.prepare('INSERT INTO requests (hiyori_id, anilist_id, title, ip) VALUES (?,?,?,?)')
    .run(hiyori_id, anilist_id, title, ip);
  return { status: 'ok' };
}

// Seznam požadavků daného stavu (pro dashboard).
export function listRequests(status = 'pending') {
  return db
    .prepare('SELECT * FROM requests WHERE status=? ORDER BY requested_at DESC')
    .all(status);
}

export function getRequest(id) {
  return db.prepare('SELECT * FROM requests WHERE id=?').get(Number(id)) || null;
}

export function setRequestStatus(id, status) {
  return db.prepare('UPDATE requests SET status=? WHERE id=?').run(status, Number(id)).changes;
}

// ── Žádosti o titulky z ADDONU (POST /api/requests, token) ───────────────────
// Na rozdíl od extension (celé anime podle hiyori_id) chodí z addonu AniList ID,
// často bez hiyori, a i žádosti na jednotlivý DÍL (číslování AniList záznamu).
// Jedna žádost na anilist + scope + díl; opakovaná zpráva jen obnoví počet žadatelů.
// Stavy: new → accepted → done | rejected (+ note = důvod zamítnutí).
db.exec(`CREATE TABLE IF NOT EXISTS addon_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anilist_id INTEGER NOT NULL,
  mal_id INTEGER,
  scope TEXT NOT NULL,              -- 'anime' | 'episode'
  episode INTEGER,                  -- díl v číslování AniList; u 'anime' NULL
  imdb_id TEXT,
  imdb_season INTEGER,
  imdb_episode INTEGER,
  title TEXT,
  requesters INTEGER DEFAULT 1,
  requested_at TEXT,                -- kdy žádost poprvé přišla (dle addonu)
  updated_at TEXT,                  -- poslední zpráva z addonu
  status TEXT DEFAULT 'new',
  note TEXT,
  status_at TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_addon_req_al ON addon_requests(anilist_id, scope, episode)');
db.exec('CREATE INDEX IF NOT EXISTS idx_addon_req_status ON addon_requests(status)');

/** Uloží žádost z addonu. Vrací { id, status: 'new'|'existing', requesters, state }. */
export function upsertAddonRequest(r) {
  const now = new Date().toISOString();
  const ep = r.scope === 'episode' ? r.episode : null;
  const find = db.prepare(
    `SELECT * FROM addon_requests WHERE anilist_id=? AND scope=? AND ${ep == null ? 'episode IS NULL' : 'episode=?'}`
  );
  const prev = ep == null ? find.get(r.anilist_id, r.scope) : find.get(r.anilist_id, r.scope, ep);
  if (prev) {
    // existující žádost: obnov počet žadatelů, čas a doplň chybějící údaje. Stav se NEMĚNÍ
    // (zamítnutá zůstane zamítnutá — addon ji po zprávě o zamítnutí nenabízí; vyřízená taky).
    db.prepare(
      `UPDATE addon_requests SET requesters=@requesters, updated_at=@now,
         mal_id=COALESCE(mal_id,@mal_id), imdb_id=COALESCE(imdb_id,@imdb_id),
         imdb_season=COALESCE(imdb_season,@imdb_season), imdb_episode=COALESCE(imdb_episode,@imdb_episode),
         title=COALESCE(title,@title)
       WHERE id=@id`
    ).run({ ...r, requesters: r.requesters ?? prev.requesters, now, id: prev.id });
    return { id: prev.id, status: 'existing', requesters: r.requesters ?? prev.requesters, state: prev.status, title: prev.title };
  }
  const info = db.prepare(
    `INSERT INTO addon_requests (anilist_id, mal_id, scope, episode, imdb_id, imdb_season, imdb_episode,
       title, requesters, requested_at, updated_at, status)
     VALUES (@anilist_id, @mal_id, @scope, @episode, @imdb_id, @imdb_season, @imdb_episode,
       @title, @requesters, @requested_at, @now, 'new')`
  ).run({ ...r, episode: ep, requesters: r.requesters ?? 1, requested_at: r.requested_at || now, now });
  return { id: Number(info.lastInsertRowid), status: 'new', requesters: r.requesters ?? 1, state: 'new' };
}

/** Seznam pro dashboard: 'open' = new+accepted (výchozí), nebo konkrétní stav, nebo 'all'. */
export function listAddonRequests(which = 'open') {
  const where = which === 'all' ? '' : which === 'open' ? "WHERE status IN ('new','accepted')" : 'WHERE status=@which';
  return db.prepare(
    `SELECT * FROM addon_requests ${where}
      ORDER BY CASE status WHEN 'new' THEN 0 WHEN 'accepted' THEN 1 ELSE 2 END,
               requesters DESC, updated_at DESC LIMIT 500`
  ).all({ which });
}
export const getAddonRequest = (id) => db.prepare('SELECT * FROM addon_requests WHERE id=?').get(Number(id)) || null;

/** Změní stav žádosti a dá vědět addonu. Vrací nový řádek nebo null. */
export function setAddonRequestStatus(id, status, note = null) {
  const prev = getAddonRequest(id);
  if (!prev) return null;
  db.prepare('UPDATE addon_requests SET status=?, note=?, status_at=? WHERE id=?')
    .run(status, note ?? (status === 'rejected' ? prev.note : null), new Date().toISOString(), prev.id);
  const row = getAddonRequest(prev.id);
  if (prev.status !== status) notifyRequestStatus({ anilist_id: row.anilist_id, episode: row.episode, status, note: row.note });
  return row;
}

// Přibyl titulek → otevřené žádosti na ten díl (nebo na celé anime) jsou vyřízené.
// Volá markDownloaded / saveMachineSub. Chyba tu nesmí shodit stahování.
function resolveAddonRequests(sub) {
  try {
    if (!sub || (!sub.anilist_id && !sub.mal_id)) return;
    const rows = db.prepare(
      `SELECT id FROM addon_requests
        WHERE status IN ('new','accepted')
          AND (anilist_id=@al OR (mal_id IS NOT NULL AND mal_id=@mal))
          AND (scope='anime' OR (scope='episode' AND episode=@ep))`
    ).all({ al: sub.anilist_id ?? -1, mal: sub.mal_id ?? -1, ep: sub.episode ?? -1 });
    for (const r of rows) setAddonRequestStatus(r.id, 'done');
  } catch (e) {
    console.warn('[addon-requests] automatické vyřízení selhalo:', e.message);
  }
}

// Stav požadavku pro dané anilist_id (pro /api/subs/available → extension).
// Vrací 'pending' | 'done' | null (rejected se ignoruje = jako by nebyl).
export function requestStatusForAnilist(anilistId) {
  if (!anilistId) return null;
  const r = db
    .prepare("SELECT status FROM requests WHERE anilist_id=? AND status IN ('pending','done') ORDER BY CASE status WHEN 'done' THEN 0 ELSE 1 END LIMIT 1")
    .get(Number(anilistId));
  return r ? r.status : null;
}

export function getBdPref(anilistId) {
  if (!anilistId) return null;
  return db.prepare('SELECT anilist_id, at_id FROM bd_pref WHERE anilist_id=?').get(anilistId) || null;
}
export function setBdPref(anilistId, atId) {
  if (!anilistId || !atId) return;
  db.prepare(
    `INSERT INTO bd_pref (anilist_id, at_id, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(anilist_id) DO UPDATE SET at_id=excluded.at_id, updated_at=excluded.updated_at
     WHERE COALESCE(bd_pref.pinned,0)=0`          // ruční volbu automatika nepřepíše
  ).run(anilistId, atId);
}

// Ruční volba ripu pro celé anime.
export function getBdPin(anilistId) {
  if (!anilistId) return null;
  const r = db.prepare('SELECT anilist_id, at_id, infohash, label, updated_at FROM bd_pref WHERE anilist_id=? AND pinned=1')
    .get(Number(anilistId));
  return r && r.infohash ? r : null;
}
export function setBdPin(anilistId, { infohash, atId, label }) {
  if (!anilistId || !infohash) return;
  db.prepare(
    `INSERT INTO bd_pref (anilist_id, at_id, infohash, pinned, label, updated_at)
       VALUES (@al, @at, @ih, 1, @label, datetime('now'))
     ON CONFLICT(anilist_id) DO UPDATE SET at_id=excluded.at_id, infohash=excluded.infohash,
       pinned=1, label=excluded.label, updated_at=excluded.updated_at`
  ).run({ al: Number(anilistId), at: Number(atId) || 0, ih: String(infohash).toLowerCase(), label: label || null });
}
export function clearBdPin(anilistId) {
  if (!anilistId) return;
  db.prepare('UPDATE bd_pref SET pinned=0 WHERE anilist_id=?').run(Number(anilistId));
}

// --- meta helpers ---
const _getMeta = db.prepare('SELECT value FROM meta WHERE key=?');
const _setMeta = db.prepare(
  'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
);
export const getMeta = (k) => _getMeta.get(k)?.value ?? null;
export const setMeta = (k, v) => _setMeta.run(k, String(v));

// --- anime_map ---
const _getAnime = db.prepare('SELECT * FROM anime_map WHERE hiyori_id=?');
const _upsertAnime = db.prepare(`
  INSERT INTO anime_map(hiyori_id,anilist_id,mal_id,title,type,first_seen,last_seen)
  VALUES(@hiyori_id,@anilist_id,@mal_id,@title,@type,@now,@now)
  ON CONFLICT(hiyori_id) DO UPDATE SET
    anilist_id=COALESCE(excluded.anilist_id,anime_map.anilist_id),
    mal_id    =COALESCE(excluded.mal_id,anime_map.mal_id),
    title     =COALESCE(excluded.title,anime_map.title),
    type      =COALESCE(excluded.type,anime_map.type),
    last_seen =excluded.last_seen
`);
export const getAnime = (id) => _getAnime.get(id);
export const upsertAnime = (row) =>
  _upsertAnime.run({ now: new Date().toISOString(), ...row });

// --- subs ---
const _subExists = db.prepare('SELECT 1 FROM subs WHERE sub_id=?');
const _insertSub = db.prepare(`
  INSERT OR IGNORE INTO subs
    (sub_id,hiyori_id,anilist_id,mal_id,anime_title,episode,lang,group_id,group_name,
     release,version,kind,url,extern_domain,added_date,first_seen,status,manual_add,quality)
  VALUES
    (@sub_id,@hiyori_id,@anilist_id,@mal_id,@anime_title,@episode,@lang,@group_id,@group_name,
     @release,@version,@kind,@url,@extern_domain,@added_date,@first_seen,@status,@manual_add,@quality)
`);
export const subExists = (id) => !!_subExists.get(id);
export const insertSub = (row) =>
  _insertSub.run({
    manual_add: 0,
    ...row,
    // kvalita se odvodí z `release` rovnou při vložení
    quality: row.quality ?? classifyQuality(row.release),
  }).changes; // 1 = nově vloženo

const _markDownloaded = db.prepare(`
  UPDATE subs SET status='downloaded', filename=@filename, local_path=@local_path,
    file_bytes=@file_bytes, r2_key=@r2_key, downloaded_at=@downloaded_at, error=NULL,
    unused_variants=@unused_variants
  WHERE sub_id=@sub_id
`);
const _markFailed = db.prepare(
  "UPDATE subs SET status='failed', error=@error WHERE sub_id=@sub_id"
);
// po úspěšném zápisu dá vědět addonu (notify.js — sdružuje, v dávce posílá až na konci)
export const markDownloaded = (row) => {
  const r = _markDownloaded.run({ downloaded_at: new Date().toISOString(), unused_variants: null, ...row });
  if (r.changes) { notifySubsChanged(); resolveAddonRequests(getSub(row.sub_id)); fontsSaved(row.sub_id); }
  return r;
};
export const markFailed = (sub_id, error) =>
  _markFailed.run({ sub_id, error: String(error).slice(0, 500) });
// titulek na zdroji ještě není → nechat ve frontě, jen poznamenat proč
export const markWaiting = (sub_id, error) =>
  db.prepare("UPDATE subs SET status='pending_extern', error=? WHERE sub_id=?")
    .run(String(error).slice(0, 500), sub_id);

export const getSub = (id) => db.prepare('SELECT * FROM subs WHERE sub_id=?').get(id);

// Všechny (nestrojové) záznamy jednoho anime — pro hromadné nahrání titulků,
// kde se soubory párují na už založené prázdné díly.
export function subsByAnime({ hiyori_id = null, anilist_id = null, mal_id = null }) {
  if (hiyori_id) {
    return db.prepare(
      'SELECT sub_id, episode, lang, group_name, release, status, r2_key, filename, anime_title' +
      ' FROM subs WHERE hiyori_id=? AND machine_of IS NULL ORDER BY episode, lang, group_name'
    ).all(Number(hiyori_id));
  }
  if (anilist_id) {
    return db.prepare(
      'SELECT sub_id, episode, lang, group_name, release, status, r2_key, filename, anime_title' +
      ' FROM subs WHERE anilist_id=? AND machine_of IS NULL ORDER BY episode, lang, group_name'
    ).all(Number(anilist_id));
  }
  if (mal_id) { // anime bez hiyori i AniListu (ruční přidání jen s MAL ID)
    return db.prepare(
      'SELECT sub_id, episode, lang, group_name, release, status, r2_key, filename, anime_title' +
      ' FROM subs WHERE mal_id=? AND machine_of IS NULL ORDER BY episode, lang, group_name'
    ).all(Number(mal_id));
  }
  return [];
}

// doplní release jen když je prázdný (nepřepisuje hodnotu z hiyori)
const _setReleaseIfEmpty = db.prepare(
  "UPDATE subs SET release=@release, quality=CASE WHEN COALESCE(quality_locked,0)=1 THEN quality ELSE @quality END" +
  " WHERE sub_id=@sub_id AND (release IS NULL OR release='')"
);
export const setReleaseIfEmpty = (sub_id, release) =>
  _setReleaseIfEmpty.run({ sub_id, release, quality: classifyQuality(release) });

// force update release (hns varianty: SubsPlease / BDRip)
const _setRelease = db.prepare(
  'UPDATE subs SET release=@release,' +
  ' quality=CASE WHEN COALESCE(quality_locked,0)=1 THEN quality ELSE @quality END' +
  ' WHERE sub_id=@sub_id'
);
export const setRelease = (sub_id, release) =>
  _setRelease.run({ sub_id, release, quality: classifyQuality(release) });

// přepis skupiny (subineko: „<skupina> AI" — strojový překlad)
const _setGroupName = db.prepare('UPDATE subs SET group_name=@group_name WHERE sub_id=@sub_id');
export const setGroupName = (sub_id, group_name) => _setGroupName.run({ sub_id, group_name }).changes;

// Jednorázové doplnění kvality u starších záznamů (spustí se při startu).
// Zamčené (ruční) hodnoty nechá být, přepisuje jen prázdné.
export function backfillQuality() {
  const rows = db.prepare(
    "SELECT sub_id, release FROM subs WHERE quality IS NULL AND COALESCE(quality_locked,0)=0"
  ).all();
  if (!rows.length) return 0;
  const upd = db.prepare('UPDATE subs SET quality=? WHERE sub_id=?');
  const tx = db.transaction((list) => {
    let n = 0;
    for (const r of list) {
      const q = classifyQuality(r.release);
      if (q) { upd.run(q, r.sub_id); n++; }
    }
    return n;
  });
  return tx(rows);
}

// editace popisných metadat z webu (Fansub / Release / Jazyk) — nemění Ep ani Zdroj
// Ruční editace z dashboardu. Kvalita: když ji uživatel vyplní, uloží se a
// ZAMKNE (quality_locked=1) → automat ji už nepřepíše. Když ji nechá prázdnou,
// zámek se zruší a kvalita se dopočítá z nového `release`.
const _updateSubMeta = db.prepare(`
  UPDATE subs SET group_name=@group_name, release=@release, lang=@lang,
    quality=@quality, quality_locked=@quality_locked
  WHERE sub_id=@sub_id
`);
export const updateSubMeta = (sub_id, { group_name, release, lang, quality }) =>
  _updateSubMeta.run({
    sub_id,
    group_name: group_name ?? null,
    release: release ?? null,
    lang: lang ?? null,
    quality: quality ?? classifyQuality(release),
    quality_locked: quality ? 1 : 0,
  }).changes;

// ── Sada titulků (hromadný edit) ─────────────────────────────────────────
// Sada = záznamy téhož anime se stejným jazykem + skupinou + NORMALIZOVANÝM release.
// Normalizace MUSÍ odpovídat bulkRelKey/bulkSetKey v public/app.js (dialog 📦),
// ať „sada" znamená na obou místech totéž.
export function setRelKey(s) {
  let t = String(s || '').trim();
  t = t.replace(/\.(ass|srt|ssa|sub|vtt|mkv|mp4)$/i, '');
  t = t.replace(/\[[0-9A-Fa-f]{8}\]/g, ' ');
  const zavorka = t.match(/^\s*\[([^\]]+)\]/);
  if (zavorka && /[a-z]/i.test(zavorka[1])) t = zavorka[1];
  t = t.replace(/\s[-–]\s*\d{1,4}(v\d)?\b.*$/i, ' ');
  return t
    .replace(/[([{][^)\]}]*[)\]}]/g, ' ')
    .replace(/\b\d{3,4}p\b/gi, ' ')
    .replace(/\b(x?26[45]|hevc|avc|10bit|8bit|web-?dl|web-?rip|web|bd-?rip|bd|blu-?ray|dvd-?rip|dvd|remux)\b/gi, ' ')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}
export const setKeyOf = (r) =>
  [(r.lang || '').toUpperCase(), (r.group_name || '').trim().toLowerCase(), setRelKey(r.release)].join(' ¦ ');

// všechny (nestrojové) záznamy ze stejné sady jako sub_id — včetně něj
export function subSetSiblings(subId) {
  const sub = getSub(subId);
  if (!sub) return null;
  const [col, val] = sub.hiyori_id ? ['hiyori_id', sub.hiyori_id]
    : sub.anilist_id ? ['anilist_id', sub.anilist_id]
    : sub.mal_id ? ['mal_id', sub.mal_id] : ['sub_id', sub.sub_id];
  const key = setKeyOf(sub);
  return db
    .prepare(`SELECT sub_id, episode, lang, group_name, release, status FROM subs
              WHERE ${col}=? AND machine_of IS NULL ORDER BY episode, sub_id`)
    .all(val)
    .filter((r) => setKeyOf(r) === key);
}

// přepíše metadata u víc záznamů najednou (jedna transakce). Strojovým verzím
// (přečasům) těchto záznamů přepíše skupinu a jazyk — ty se ve Stremiu ukazují.
export const updateSubMetaMany = db.transaction((ids, meta) => {
  let n = 0;
  for (const id of ids) n += updateSubMeta(id, meta);
  const updMachine = db.prepare(
    `UPDATE subs SET group_name=@group_name, lang=@lang
      WHERE machine_of=@id AND (machine_source IS NULL OR machine_source='hiyori')`
  );
  let m = 0;
  for (const id of ids) m += updMachine.run({ id, group_name: meta.group_name ?? null, lang: meta.lang ?? null }).changes;
  return { updated: n, machine: m };
});

// --- runs ---
const _startRun = db.prepare(
  'INSERT INTO runs(started_at,ok) VALUES(?,0)'
);
const _finishRun = db.prepare(`
  UPDATE runs SET finished_at=@finished_at, ok=@ok, feed_cards=@feed_cards,
    anime_checked=@anime_checked, new_subs=@new_subs, downloaded=@downloaded,
    extern_pending=@extern_pending, failed=@failed, error=@error WHERE id=@id
`);
export const startRun = () => _startRun.run(new Date().toISOString()).lastInsertRowid;
export const finishRun = (row) =>
  _finishRun.run({ finished_at: new Date().toISOString(), ...row });

// --- dashboard dotazy ---
export const overviewCounts = () => {
  const h = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(status='downloaded')     AS downloaded,
        SUM(status='pending_extern') AS extern_pending,
        SUM(status='failed')         AS failed,
        SUM(r2_key IS NOT NULL AND r2_key<>'') AS on_r2
       FROM subs`
    )
    .get();

  // přičti akihabara archiv (statický, vše je na R2 = downloaded)
  let aki = 0;
  if (akiDb) {
    try {
      aki = akiDb.prepare("SELECT COUNT(*) c FROM subs WHERE r2_key IS NOT NULL AND r2_key<>''").get().c;
    } catch { aki = 0; }
  }

  // počet UNIKÁTNÍCH anime napříč zdroji (stejné anilist_id = jedno anime).
  // Spojíme anilist_id z hiyori + archivu do jedné množiny.
  const animeSet = new Set();
  try {
    for (const r of db.prepare(
      "SELECT DISTINCT anilist_id FROM subs WHERE anilist_id IS NOT NULL AND r2_key IS NOT NULL AND r2_key<>''"
    ).all()) animeSet.add('al:' + r.anilist_id);
    // hiyori titulky bez anilist ale s mal
    for (const r of db.prepare(
      "SELECT DISTINCT mal_id FROM subs WHERE anilist_id IS NULL AND mal_id IS NOT NULL AND r2_key IS NOT NULL AND r2_key<>''"
    ).all()) animeSet.add('mal:' + r.mal_id);
  } catch {}
  if (akiDb) {
    try {
      for (const r of akiDb.prepare(
        "SELECT DISTINCT anilist_id FROM subs WHERE anilist_id IS NOT NULL AND r2_key IS NOT NULL AND r2_key<>''"
      ).all()) animeSet.add('al:' + r.anilist_id);
      for (const r of akiDb.prepare(
        "SELECT DISTINCT mal_id FROM subs WHERE anilist_id IS NULL AND mal_id IS NOT NULL AND r2_key IS NOT NULL AND r2_key<>''"
      ).all()) animeSet.add('mal:' + r.mal_id);
    } catch {}
  }

  return {
    total: (h.total || 0) + aki,
    downloaded: (h.downloaded || 0) + aki,
    extern_pending: h.extern_pending || 0,
    failed: h.failed || 0,
    on_r2: (h.on_r2 || 0) + aki,
    anime: animeSet.size,   // unikátních anime napříč zdroji
    hiyori: h.total || 0,   // rozpad pro případ, že by ho web chtěl
    akihabara: aki,
  };
};
// --- hns.sk: pomocné dotazy pro překlad odkazu na seriál → odkaz na díl ---
// Najde URL na konkrétní epizodu u JINÉHO záznamu téhož anime a téhož dílu
// (typicky web-dl sada, která odkaz na díl má). hiyori drží každou sezónu pod
// vlastním hiyori_id, takže se dotaz nemůže trefit do jiné série ani půlky.
// Vrací null, když takový záznam neexistuje.
export function findEpisodeUrlSibling({ hiyori_id, episode, extern_domain, sub_id = null }) {
  if (!hiyori_id || episode == null || !extern_domain) return null;
  const row = db
    .prepare(
      `SELECT url FROM subs
        WHERE hiyori_id = @hiyori_id
          AND episode = @episode
          AND extern_domain = @extern_domain
          AND url LIKE '%/anime/episode/%'
          AND (@sub_id IS NULL OR sub_id <> @sub_id)
        ORDER BY sub_id
        LIMIT 1`
    )
    .get({ hiyori_id, episode, extern_domain, sub_id });
  return row?.url || null;
}

// Nejvyšší číslo dílu, které hiyori pro dané anime eviduje — slouží ke kontrole,
// jestli číslování na stránce zdroje odpovídá právě téhle sezóně.
export function maxEpisodeForHiyoriId(hiyori_id) {
  if (!hiyori_id) return null;
  const row = db.prepare('SELECT MAX(episode) AS mx FROM subs WHERE hiyori_id = ?').get(hiyori_id);
  return row?.mx ?? null;
}

// Vrátí stažený záznam do stavu „nestaženo" — smaže odkaz na soubor i velikost,
// takže se u něj v dashboardu zase objeví 📤 a ⬇. Samotný soubor na R2 maže
// volající (server.js), tady jen čistíme evidenci.
export function resetSubDownload(sub_id, status) {
  const n = db
    .prepare(
      `UPDATE subs
          SET status = @status, r2_key = NULL, filename = NULL,
              file_bytes = NULL, local_path = NULL, error = NULL
        WHERE sub_id = @sub_id`
    )
    .run({ sub_id, status }).changes;
  if (n) { notifySubsChanged(); fontsDropped(sub_id); } // titulek zmizí z „Dnes přidaných"
  return n;
}

export const recentSubs = (limit = 100) =>
  db.prepare('SELECT * FROM subs ORDER BY first_seen DESC, sub_id DESC LIMIT ?').all(limit);

// stránkovaný výpis s volitelným hledáním podle názvu anime
export function listSubs({ limit = 100, offset = 0, q = null } = {}) {
  // Strojové verze (machine_of != NULL) se v hlavním výpisu NEzobrazují jako
  // samostatné řádky — patří pod svůj původní titulek (rozbalovací „přečas ▸").
  const conds = ['machine_of IS NULL'];
  if (q) conds.push('anime_title LIKE @like');
  const where = 'WHERE ' + conds.join(' AND ');
  const like = q ? `%${q}%` : null;
  const rows = db
    .prepare(
      `SELECT * FROM subs ${where}
       ORDER BY MAX(first_seen) OVER (PARTITION BY anime_title, substr(first_seen,1,16)) DESC,
                anime_title, substr(first_seen,1,16), episode ASC, lang, group_name, sub_id
       LIMIT @limit OFFSET @offset`
    )
    .all({ limit, offset, like });
  const total = db
    .prepare(`SELECT COUNT(*) AS c FROM subs ${where}`)
    .get({ like }).c;
  return { rows, total };
}

// ── Strojové verze („BD auto") ──────────────────────────────────────────
// Deterministické ID machine záznamu = pevná báze + sub_id originálu.
// Díky tomu je přečas idempotentní (druhý klik přepíše týž řádek).
//
// Pásma sub_id (ať se nic nekřiží):
//   hiyori / hns / archiv ........ < 9e8
//   ruční (hiyori) ............... 9e8  + hiyori*1000 + díl
//   ruční varianty (hash) ........ 1e9 … 9e9
//   ruční bez hiyori (AniList) ... 1e12 + anilist*1000 + díl
//   ruční bez hiyori (jen MAL) ... 1.5e12 + mal*1000 + díl
//   strojové (hiyori.db orig.) ... 1e13 + sub_id originálu
//   strojové (archiv orig.) ...... 2e13 + akihabara_id
// Dřív byly strojové na 2e9/3e9 → křížily se s pásmem ručních variant
// (INSERT OR REPLACE přečasu mohl přepsat ruční záznam). Stará ID
// přečísluje migrateMachineIds() při startu.
export const MACHINE_ID_BASE = 10_000_000_000_000;      // hiyori.db originály
export const MACHINE_ID_BASE_AKI = 20_000_000_000_000;  // archiv (akihabara.db) originály
export const machineIdFor = (originalId, source = 'hiyori') =>
  (source === 'akihabara' ? MACHINE_ID_BASE_AKI : MACHINE_ID_BASE) + Number(originalId);

// Jednorázová migrace starých strojových ID (2e9/3e9 + orig) do nového pásma.
// Idempotentní: bere jen strojové řádky pod novou bází. r2_key zůstává
// (soubor na R2 se nepřesouvá, jen řádek dostane nové ID).
export function migrateMachineIds() {
  const rows = db
    .prepare('SELECT sub_id, machine_of, machine_source FROM subs WHERE machine_of IS NOT NULL AND sub_id < ?')
    .all(MACHINE_ID_BASE);
  if (!rows.length) return 0;
  const upd = db.prepare('UPDATE subs SET sub_id=? WHERE sub_id=?');
  const tx = db.transaction((list) => {
    let n = 0;
    for (const r of list) {
      const src = r.machine_source === 'akihabara' ? 'akihabara' : 'hiyori';
      const nid = machineIdFor(r.machine_of, src);
      if (nid !== r.sub_id) n += upd.run(nid, r.sub_id).changes;
    }
    return n;
  });
  return tx(rows);
}

// Pro ruční přidání bez hiyori: je tohle anime už v DB pod nějakým hiyori_id?
// (ať se jedno anime nerozdělí na dvě hromádky záznamů)
export function hiyoriIdForAnime({ anilist_id = null, mal_id = null }) {
  const q = (col, v) => db
    .prepare(`SELECT hiyori_id, anime_title FROM subs WHERE ${col}=? AND hiyori_id IS NOT NULL LIMIT 1`)
    .get(Number(v));
  return (anilist_id && q('anilist_id', anilist_id)) || (mal_id && q('mal_id', mal_id)) || null;
}

const _saveMachineSub = db.prepare(`
  INSERT OR REPLACE INTO subs
    (sub_id, hiyori_id, anilist_id, mal_id, anime_title, episode, lang, group_id,
     group_name, release, version, kind, url, extern_domain, added_date, first_seen,
     status, error, filename, local_path, file_bytes, r2_key, downloaded_at,
     manual_add, machine_of, machine_source, machine_ref, quality)
  VALUES
    (@sub_id, @hiyori_id, @anilist_id, @mal_id, @anime_title, @episode, @lang, NULL,
     @group_name, @release, @version, 'machine', NULL, NULL, NULL, @first_seen,
     'downloaded', NULL, @filename, NULL, @file_bytes, @r2_key, @downloaded_at,
     0, @machine_of, @machine_source, @machine_ref, @quality)
`);
export function saveMachineSub(row) {
  const now = new Date().toISOString();
  const r = _saveMachineSub.run({
    first_seen: now,
    downloaded_at: now,
    machine_source: 'hiyori',
    group_name: null,
    version: null,
    machine_ref: null,
    ...row,
    // kvalita přečasu z jeho release („🤖 BD · EMBER" → BD, skupina EMBER)
    quality: row.quality ?? classifyQuality(row.release),
  });
  if (r.changes) { notifySubsChanged(); resolveAddonRequests(row); fontsSaved(row.sub_id); }
  return r;
}

// Pro sadu sub_id vrátí mapu { original_sub_id: machineRow } — web podle ní
// vykreslí rozbalovací „přečas ▸" jen u řádků, které strojovou verzi mají.
export function machineVersionsFor(subIds, source = 'hiyori') {
  const ids = (subIds || []).map(Number).filter(Number.isFinite);
  if (!ids.length) return {};
  const qs = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT * FROM subs WHERE machine_of IN (${qs})
         AND COALESCE(machine_source,'hiyori')=?`
    )
    .all(...ids, source);
  const map = {};
  for (const r of rows) map[r.machine_of] = r;
  return map;
}

// notify.js: má anime (klíč „al:ID:jazyk" / „mal:…" / „hy:…") ještě díly bez souboru na R2?
// Ruční nahrávání po jednom čeká se zprávou addonu, až bude anime kompletní (strojové
// verze a přeskočené záznamy se nepočítají). Dotazy se připraví až při prvním použití.
const _undlStmts = {};
setIncompleteCheck((key) => {
  const [type, id, lang = ''] = String(key).split(':');
  const col = { al: 'anilist_id', mal: 'mal_id', hy: 'hiyori_id' }[type];
  if (!col || !Number(id)) return false;
  _undlStmts[col] ||= db.prepare(
    `SELECT COUNT(*) AS c FROM subs
      WHERE ${col} = ? AND COALESCE(lang,'') = ? AND machine_of IS NULL
        AND (r2_key IS NULL OR r2_key = '') AND COALESCE(status,'') <> 'skipped'`
  );
  return _undlStmts[col].get(Number(id), lang).c > 0;
});

// smazání záznamu z DB (soubor na R2 zůstává). Vrací počet smazaných řádků.
const _deleteSub = db.prepare('DELETE FROM subs WHERE sub_id=?');
export const deleteSub = (sub_id) => {
  const n = _deleteSub.run(sub_id).changes;
  if (n) { notifySubsChanged(); fontsDropped(sub_id); } // smazaný titulek zmizí z „Dnes přidaných"
  return n;
};

export const recentRuns = (limit = 12) =>
  db.prepare('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(limit);

// kandidáti ke stažení: nedostažené direct + extern (i z minulých běhů), nejstarší první
export const getDownloadCandidates = (limit = 30) =>
  db
    .prepare(
      `SELECT * FROM subs
       WHERE status IN ('new','not_downloaded','pending_extern')
         AND kind <> 'manual'
       ORDER BY manual_add ASC, first_seen ASC, sub_id ASC LIMIT ?`
    )
    .all(limit);

// přehled extern titulků čekajících na parser, seskupeno podle domény
export const pendingExternByDomain = () =>
  db
    .prepare(
      "SELECT extern_domain, COUNT(*) AS c FROM subs WHERE status='pending_extern' GROUP BY extern_domain"
    )
    .all();

// lookup pro addon: stažené titulky (na R2) podle anilist NEBO mal + episode.
// Přednost má anilist; když nic, zkusí mal. Vrací {matchedBy, rows}.
// Titulky z akihabara archivu (read-only). Schéma se liší: akihabara_id místo
// sub_id, nemá status/kind/hiyori_id. Aliasujeme na stejný tvar jako hiyori,
// aby se řádky daly spojit a server je zpracoval jednotně.
function findAkiSubs({ anilist = null, mal = null, episode = null, lang = null }) {
  if (!akiDb) return [];
  const langCond = lang ? ' AND UPPER(lang)=UPPER(@lang)' : '';
  const epCond = episode != null ? ' AND episode=@episode' : '';
  const base =
    "SELECT 'aki' AS src, akihabara_id AS sub_id, anilist_id, mal_id, anime_title, episode, lang, " +
    "group_name, release, version, NULL AS quality, NULL AS kind, " +
    "COALESCE(extern_domain,'akihabara') AS extern_domain, filename, file_bytes, r2_key " +
    "FROM subs WHERE r2_key IS NOT NULL AND r2_key<>''";
  try {
    if (anilist) {
      const rows = akiDb
        .prepare(`${base} AND anilist_id=@anilist${epCond}${langCond} ORDER BY lang, group_name`)
        .all({ anilist, episode, lang });
      if (rows.length) return rows;
    }
    if (mal) {
      const rows = akiDb
        .prepare(`${base} AND mal_id=@mal${epCond}${langCond} ORDER BY lang, group_name`)
        .all({ mal, episode, lang });
      if (rows.length) return rows;
    }
  } catch (e) {
    console.error('[akihabara] findAkiSubs chyba:', e.message);
  }
  return [];
}

export function findSubs({ anilist = null, mal = null, episode = null, lang = null }) {
  const langCond = lang ? ' AND UPPER(lang)=UPPER(@lang)' : '';
  const epCond = episode != null ? ' AND episode=@episode' : '';
  const base =
    "SELECT 'hiyori' AS src, sub_id, anilist_id, mal_id, anime_title, episode, lang, group_name, " +
    "release, version, quality, kind, extern_domain, filename, file_bytes, r2_key " +
    "FROM subs WHERE status='downloaded' AND r2_key IS NOT NULL AND r2_key<>''";

  // akihabara titulky pro tentýž dotaz (přidají se ZA hiyori)
  const aki = findAkiSubs({ anilist, mal, episode, lang });

  if (anilist) {
    const rows = db
      .prepare(`${base} AND anilist_id=@anilist${epCond}${langCond} ORDER BY lang, group_name`)
      .all({ anilist, episode, lang });
    if (rows.length || aki.length) return { matchedBy: 'anilist', rows: [...rows, ...aki] };
  }
  if (mal) {
    const rows = db
      .prepare(`${base} AND mal_id=@mal${epCond}${langCond} ORDER BY lang, group_name`)
      .all({ mal, episode, lang });
    if (rows.length || aki.length) return { matchedBy: 'mal', rows: [...rows, ...aki] };
  }
  return { matchedBy: null, rows: [] };
}

// Kompletní výpis všeho, co máme stažené na R2. Seskupeno po anime → epizody → titulky.
// Vrací syrové řádky seskupené; gz_url dopočítá server (zná R2_PUBLIC_BASE).
export function allSubs() {
  const rows = db
    .prepare(
      "SELECT 'hiyori' AS src, sub_id, hiyori_id, anilist_id, mal_id, anime_title, episode, lang, " +
      "group_name, release, version, kind, extern_domain, r2_key " +
      "FROM subs WHERE status='downloaded' AND r2_key IS NOT NULL AND r2_key<>'' " +
      "ORDER BY anime_title, episode, lang, group_name"
    )
    .all();

  // archiv (akihabara + teamns) — stejný tvar, aliasujeme akihabara_id na sub_id,
  // hiyori_id nemá (NULL), extern_domain nese zdroj
  let akiRows = [];
  if (akiDb) {
    try {
      akiRows = akiDb
        .prepare(
          "SELECT 'aki' AS src, akihabara_id AS sub_id, NULL AS hiyori_id, anilist_id, mal_id, anime_title, " +
          "episode, lang, group_name, release, version, NULL AS kind, " +
          "COALESCE(extern_domain,'akihabara') AS extern_domain, r2_key " +
          "FROM subs WHERE r2_key IS NOT NULL AND r2_key<>'' " +
          "ORDER BY anime_title, episode, lang, group_name"
        )
        .all();
    } catch (e) {
      console.error('[akihabara] allSubs chyba:', e.message);
    }
  }

  // anime (anilist|mal|hiyori) → epizoda → titulky. Klíč přednostně podle
  // anilist/mal, aby se stejné anime z hiyori i archivu spojilo pod jeden záznam;
  // teprve když ID chybí, rozlišíme podle hiyori_id.
  const anime = new Map();
  const addRow = (r) => {
    const key = (r.anilist_id || r.mal_id)
      ? `${r.anilist_id || ''}|${r.mal_id || ''}`
      : `h|${r.hiyori_id || ''}`;
    if (!anime.has(key)) {
      anime.set(key, {
        hiyori_id: r.hiyori_id,
        anilist_id: r.anilist_id,
        mal_id: r.mal_id,
        anime_title: (r.anime_title || '').replace(/\s*-\s*Hiyori$/i, ''),
        _eps: new Map(), // episode -> subs[]
      });
    }
    const a = anime.get(key);
    if (!a._eps.has(r.episode)) a._eps.set(r.episode, []);
    a._eps.get(r.episode).push({
      sub_id: r.sub_id,
      lang: r.lang,
      group: r.group_name,
      release: subRelease(r),
      version: r.version,
      source: r.extern_domain || 'hiyori',
      src: r.src,       // hiyori | aki — server podle něj najde verzi s fonty
      r2_key: r.r2_key, // server z něj udělá gz_url
    });
  };

  for (const r of rows) addRow(r);      // hiyori první
  for (const r of akiRows) addRow(r);   // archiv za ním

  const items = [...anime.values()].map((a) => {
    const episodes = [...a._eps.entries()]
      .map(([episode, subs]) => ({ episode, subs }))
      .sort((x, y) => (x.episode ?? 0) - (y.episode ?? 0));
    const { _eps, ...rest } = a;
    return { ...rest, episodes };
  });

  return { items, subsTotal: rows.length + akiRows.length };
}

// "Dnes přidané" pro addon: stažené titulky (na R2) podle first_seen.
// Seskupeno PO ANIME. Každé anime má episodes[] = [{episode, langs[]}], řazeno.
// Nedávno přidané titulky, seskupené po anime.
//  sinceIso = null → bez časového omezení (všechna anime)
//  limit    = null → bez omezení počtu anime
// Anime jsou řazená podle času posledního přidaného titulku (nejnovější první),
// záznamy bez first_seen jdou na konec. Bere jen stažené, co reálně leží na R2.
export function recentlyAdded(sinceIso = null, limit = null) {
  const rows = db
    .prepare(
      "SELECT anilist_id, mal_id, anime_title, episode, lang, added_date, first_seen " +
      "FROM subs WHERE status='downloaded' AND r2_key IS NOT NULL AND r2_key<>'' " +
      (sinceIso ? 'AND first_seen >= @since ' : '') +
      'ORDER BY (first_seen IS NULL), first_seen DESC'
    )
    .all(sinceIso ? { since: sinceIso } : {});

  // seskup podle anime (anilist|mal), uvnitř podle epizody s jazyky
  const anime = new Map();
  for (const r of rows) {
    const key = `${r.anilist_id || ''}|${r.mal_id || ''}`;
    if (!anime.has(key)) {
      anime.set(key, {
        anilist_id: r.anilist_id,
        mal_id: r.mal_id,
        anime_title: (r.anime_title || '').replace(/\s*-\s*Hiyori$/i, ''),
        latest_first_seen: r.first_seen, // ORDER BY DESC → první výskyt = nejnovější
        _eps: new Map(), // episode -> Set(langs)
      });
    }
    const a = anime.get(key);
    if (!a._eps.has(r.episode)) a._eps.set(r.episode, new Set());
    if (r.lang) a._eps.get(r.episode).add(r.lang);
  }

  // finalizace: episodes jako seřazené pole objektů {episode, langs}
  const out = [...anime.values()].map((a) => {
    const episodes = [...a._eps.entries()]
      .map(([episode, langs]) => ({ episode, langs: [...langs].sort() }))
      .sort((x, y) => x.episode - y.episode);
    const { _eps, ...rest } = a;
    return { ...rest, episodes };
  });
  return limit ? out.slice(0, limit) : out;
}
// Přehled dostupnosti pro addon. episodes = pole objektů s rozpadem variant.
// Vrací {matchedBy, anime_title, episodes_count, subs_total, langs, episodes} — nebo total 0.
export function subsAvailability({ anilist = null, mal = null, episode = null }) {
  const epCond = episode != null ? ' AND episode=@episode' : '';
  const base =
    "FROM subs WHERE status='downloaded' AND r2_key IS NOT NULL AND r2_key<>''";

  // akihabara varianty (read-only archiv) — přidají se ZA hiyori varianty
  const akiRows = (idCol, id) => {
    if (!akiDb) return [];
    try {
      return akiDb
        .prepare(
          "SELECT episode, lang, group_name, release, anime_title, " +
          "COALESCE(extern_domain,'akihabara') AS extern_domain " +
          "FROM subs WHERE r2_key IS NOT NULL AND r2_key<>'' " +
          `AND ${idCol}=@id${epCond} ORDER BY episode, lang, group_name`
        )
        .all({ id, episode });
    } catch (e) {
      console.error('[akihabara] subsAvailability chyba:', e.message);
      return [];
    }
  };

  const summarize = (idCol, id) => {
    const hRows = db
      .prepare(
        `SELECT episode, lang, group_name, release, anime_title, extern_domain ${base} AND ${idCol}=@id${epCond} ` +
        'ORDER BY episode, lang, group_name'
      )
      .all({ id, episode });
    const aRows = akiRows(idCol, id);
    // hiyori první, akihabara za ním
    const rows = [...hRows, ...aRows];
    if (!rows.length) return null;

    const anime_title = (rows[0].anime_title || '').replace(/\s*-\s*Hiyori$/i, '');
    const langs = [...new Set(rows.map((r) => r.lang).filter(Boolean))].sort();

    // seskup podle epizody → varianty {lang, group, release, source}
    const epMap = new Map();
    for (const r of rows) {
      if (r.episode == null) continue;
      if (!epMap.has(r.episode)) epMap.set(r.episode, []);
      epMap.get(r.episode).push({
        lang: r.lang,
        group: r.group_name,
        release: releaseGroup(r.release),
        source: r.extern_domain || 'hiyori',
      });
    }
    const episodes = [...epMap.entries()]
      .map(([ep, subs]) => ({ episode: ep, subs }))
      .sort((a, b) => a.episode - b.episode);

    return {
      anime_title,
      episodes_count: episodes.length, // kolik různých dílů
      subs_total: rows.length,         // kolik titulků celkem (vč. variant)
      langs,
      episodes,
    };
  };

  if (anilist) {
    const s = summarize('anilist_id', anilist);
    if (s) return { matchedBy: 'anilist', ...s };
  }
  if (mal) {
    const s = summarize('mal_id', mal);
    if (s) return { matchedBy: 'mal', ...s };
  }
  return {
    matchedBy: null, anime_title: null,
    episodes_count: 0, subs_total: 0, langs: [], episodes: [],
  };
}

// ==================================================================
// AKIHABARA ARCHIV (read-only) — funkce pro webovou sekci
// ==================================================================

// Seznam anime v akihabara archivu, seskupený (1 anime = 1 řádek).
// Podporuje hledání podle názvu (q) + stránkování. Vrací počet dílů,
// jazyky a skupiny per anime.
export function listAkihabaraAnime({ limit = 100, offset = 0, q = null } = {}) {
  if (!akiDb) return { rows: [], total: 0 };
  const like = q ? `%${q}%` : null;
  const where = q ? "WHERE anime_title LIKE @like" : "";

  try {
    // celkový počet anime (pro stránkování)
    const total = akiDb
      .prepare(
        `SELECT COUNT(*) c FROM (SELECT anilist_id FROM subs ${where} GROUP BY anilist_id)`
      )
      .get(q ? { like } : {}).c;

    // stránka anime + agregace
    const rows = akiDb
      .prepare(
        "SELECT anilist_id, mal_id, " +
        "MAX(anime_title) AS anime_title, " +
        "COUNT(DISTINCT episode) AS episodes_count, " +
        "COUNT(*) AS subs_total, " +
        "GROUP_CONCAT(DISTINCT lang) AS langs, " +
        "GROUP_CONCAT(DISTINCT group_name) AS groups " +
        `FROM subs ${where} ` +
        "GROUP BY anilist_id " +
        "ORDER BY anime_title " +
        "LIMIT @limit OFFSET @offset"
      )
      .all(q ? { like, limit, offset } : { limit, offset });

    // uprav agregované sloupce (langs/groups CSV → pole, očisti null)
    const clean = rows.map((r) => ({
      anilist_id: r.anilist_id,
      mal_id: r.mal_id,
      anime_title: r.anime_title,
      episodes_count: r.episodes_count,
      subs_total: r.subs_total,
      langs: (r.langs || '').split(',').filter(Boolean).sort(),
      groups: (r.groups || '').split(',').filter(Boolean).sort(),
    }));

    return { rows: clean, total };
  } catch (e) {
    console.error('[akihabara] listAkihabaraAnime chyba:', e.message);
    return { rows: [], total: 0 };
  }
}

// Detail jednoho anime z archivu — jednotlivé díly a jejich titulky
// (pro rozbalení řádku ve webové sekci).
export function akihabaraAnimeDetail(anilistId) {
  if (!akiDb) return { episodes: [] };
  try {
    const rows = akiDb
      .prepare(
        "SELECT akihabara_id, episode, lang, group_name, release, filename, r2_key " +
        "FROM subs WHERE anilist_id=@id AND r2_key IS NOT NULL AND r2_key<>'' " +
        "ORDER BY episode, lang, group_name"
      )
      .all({ id: anilistId });

    // strojové verze (BD auto) těchhle archivních titulků — leží v HLAVNÍ subs
    // tabulce (machine_source='akihabara', machine_of=akihabara_id).
    const machines = machineVersionsFor(rows.map((r) => r.akihabara_id), 'akihabara');

    // seskup po epizodě
    const epMap = new Map();
    for (const r of rows) {
      if (!epMap.has(r.episode)) epMap.set(r.episode, []);
      const m = machines[r.akihabara_id];
      epMap.get(r.episode).push({
        id: r.akihabara_id,
        lang: r.lang,
        group: r.group_name,
        release: r.release,
        ass: /\.(ass|ssa)(\.gz)?$/i.test(r.r2_key || ''),
        fonts: fontsBrief(getSubFonts('aki', r.akihabara_id), r.r2_key),
        machine: m
          ? { sub_id: m.sub_id, release: m.release, version: m.version, file_bytes: m.file_bytes }
          : null,
      });
    }
    const episodes = [...epMap.entries()]
      .map(([ep, subs]) => ({ episode: ep, subs }))
      .sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));

    return { episodes };
  } catch (e) {
    console.error('[akihabara] akihabaraAnimeDetail chyba:', e.message);
    return { episodes: [] };
  }
}

// Jeden archivní titulek podle akihabara_id (pro přečas z archivu). Vrací i
// anidb_id (z importu) — když je, přečas přeskočí indexer.
// Originály všech titulků jednoho anime v archivu (pro ZIP ke stažení z dashboardu).
export function akihabaraFilesFor(anilistId) {
  if (!akiDb) return [];
  try {
    return akiDb
      .prepare(
        'SELECT akihabara_id, anime_title, episode, lang, group_name, filename, r2_key ' +
        "FROM subs WHERE anilist_id=? AND r2_key IS NOT NULL AND r2_key<>'' " +
        'ORDER BY episode, lang, group_name, akihabara_id'
      )
      .all(Number(anilistId));
  } catch (e) {
    console.error('[akihabara] akihabaraFilesFor chyba:', e.message);
    return [];
  }
}

export function getAkiSub(akihabaraId) {
  if (!akiDb) return null;
  try {
    return akiDb
      .prepare('SELECT * FROM subs WHERE akihabara_id=?')
      .get(Number(akihabaraId)) || null;
  } catch (e) {
    console.error('[akihabara] getAkiSub chyba:', e.message);
    return null;
  }
}

// Cíle HROMADNÉHO přečasu (hlavní subs): stažené díly daného anime, které JEŠTĚ
// nemají strojovou verzi. Vrací [{sub_id, episode}] seřazené dle dílu.
const needsResync = (m, pinHash) =>
  !m || (pinHash && String(m.machine_ref || '').toLowerCase() !== String(pinHash).toLowerCase());

export function bulkBdTargetsHiyori(anilistId, malId, pinHash = null) {
  const rows = db
    .prepare(
      "SELECT sub_id, episode FROM subs " +
      "WHERE status='downloaded' AND r2_key IS NOT NULL AND machine_of IS NULL " +
      "AND ((@anilist IS NOT NULL AND anilist_id=@anilist) " +
      "     OR (@anilist IS NULL AND @mal IS NOT NULL AND mal_id=@mal)) " +
      "ORDER BY episode"
    )
    .all({ anilist: anilistId ?? null, mal: malId ?? null });
  const machines = machineVersionsFor(rows.map((r) => r.sub_id), 'hiyori');
  return rows.filter((r) => needsResync(machines[r.sub_id], pinHash))
    .map((r) => ({ sub_id: r.sub_id, episode: r.episode, redo: !!machines[r.sub_id] }));
}

// Cíle HROMADNÉHO přečasu (archiv akihabara) dle anilist_id: díly s r2_key bez
// strojové verze (machine_source='akihabara'). Vrací [{sub_id=akihabara_id, episode}].
export function bulkBdTargetsAki(anilistId, pinHash = null) {
  if (!akiDb) return [];
  const rows = akiDb
    .prepare("SELECT akihabara_id, episode FROM subs WHERE anilist_id=? AND r2_key IS NOT NULL ORDER BY episode")
    .all(Number(anilistId));
  const machines = machineVersionsFor(rows.map((r) => r.akihabara_id), 'akihabara');
  return rows
    .filter((r) => needsResync(machines[r.akihabara_id], pinHash))
    .map((r) => ({ sub_id: r.akihabara_id, episode: r.episode, redo: !!machines[r.akihabara_id] }));
}

// Souhrn archivu pro hlavičku sekce (počet titulků + anime).
export function akihabaraStats() {
  if (!akiDb) return { subs: 0, anime: 0, enabled: false };
  try {
    const subs = akiDb.prepare('SELECT COUNT(*) c FROM subs').get().c;
    const anime = akiDb.prepare('SELECT COUNT(DISTINCT anilist_id) c FROM subs').get().c;
    return { subs, anime, enabled: true };
  } catch {
    return { subs: 0, anime: 0, enabled: false };
  }
}
