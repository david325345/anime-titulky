// subedit.js — ruční opravy přiřazení titulků: špatné anime (AL/MAL), špatný díl,
// případně smazání duplicity. Nad hlavní DB (hiyori.db) i nad archivem (akihabara.db:
// akihabara, TeamNS, NeoExorcist… — jedna DB, zdroj v extern_domain).
//
// POST /api/subs/edit  { apply?: true, ops: [ … ] }   (server.js, jen user1)
//   { id, anilist, episode }     přesun na jiné anime a díl (ostatní ID, název a typ doplní indexer)
//   { id, mal, episode }         totéž, když je známé jen MAL (AL dohledá indexer)
//   { id, episode }              jen jiný díl, anime zůstává
//   { id, delete: true }         smazat záznam i soubor na R2 (keepFile: true = soubor nechat)
//   source: 'hiyori' | 'archiv'  nutné jen když je ID v obou DB (ID prostory se kříží)
//   from: { anilist, episode }   volitelná kontrola současného stavu — operace projde jen
//                                u řádku, který ho má (u ID v obou DB tím vybere ten správný)
// Film = díl 1 pod vlastním AL. Bez apply:true se nic nezmění — vrátí se jen plán
// (stav před → po, varování), ať se dá zkontrolovat; s apply:true se provede.
//
// Strojové (BD) verze přesunutého nebo smazaného titulku se mažou (DB + R2): jsou
// přečasované podle videa špatného dílu, takže nesedí. Soubory originálů na R2 se
// nepřesouvají — r2_key je uložený u každého řádku, mění se jen evidence.
// Archiv: před změnou se uloží denní záloha (titulky-db-backup/akihabara-DATUM.db.gz,
// drží stav těsně před úpravou), po změně se přepíše doručovací kopie
// akihabara-db-backup/akihabara.db.gz, ze které berou importy z PC.
import {
  db, akiDb, akiWritable, getSub, getAkiSub, deleteSub, dropSubFonts, hiyoriIdForAnime,
} from './db.js';
import { notifySubsChanged } from './notify.js';
import { r2Delete, r2Enabled } from './r2.js';
import { indexerResolveIds } from './scraper/bdresync.js';
import { backupAkiToR2, syncAkiDeliveryToR2 } from './backup.js';

const SOURCES = {
  hiyori: 'hiyori', hlavni: 'hiyori', main: 'hiyori',
  archiv: 'archiv', archive: 'archiv', akihabara: 'archiv', aki: 'archiv',
};
const MAX_OPS = 500;

// ── indexer: pole odpovědi resolve-ids (snake_case i camelCase, příp. pod .result) ──
const ID_KEYS = {
  anilist: ['anilist_id', 'anilistId'],
  mal: ['mal_id', 'malId'],
  anidb: ['anidb_id', 'anidbId'],
  kitsu: ['kitsu_id', 'kitsuId'],
  tvdb: ['tvdb_id', 'tvdbId'],
  tmdb: ['tmdb_id', 'tmdbId'],
  imdb: ['imdb_id', 'imdbId'],
  title: ['title', 'title_romaji', 'romaji'],
  type: ['type', 'format'],
};
function pickIds(json) {
  const src = json && typeof json.result === 'object' && json.result ? json.result : json || {};
  const out = {};
  for (const [k, names] of Object.entries(ID_KEYS)) {
    for (const n of names) {
      const v = src[n];
      if (v != null && v !== '' && typeof v !== 'object') { out[k] = v; break; }
    }
  }
  for (const k of ['anilist', 'mal', 'anidb', 'kitsu', 'tvdb', 'tmdb']) out[k] = Number(out[k]) > 0 ? Number(out[k]) : null;
  out.imdb = out.imdb ? String(out.imdb) : null;
  out.title = out.title ? String(out.title) : null;
  out.type = out.type ? String(out.type) : null;
  return out;
}

// ── pomocné dotazy ──
const brief = (src, r) => r && {
  source: src,
  zdroj: r.extern_domain || (src === 'archiv' ? 'akihabara' : 'hiyori'),
  anilist: r.anilist_id ?? null,
  mal: r.mal_id ?? null,
  title: r.anime_title ?? null,
  episode: r.episode ?? null,
  lang: r.lang ?? null,
  group: r.group_name ?? null,
  release: r.release ?? null,
  file: r.filename ?? null,
  bytes: r.file_bytes ?? null,
};

function locate(id, want) {
  const found = [];
  if (want !== 'archiv') { const r = getSub(id); if (r) found.push({ src: 'hiyori', row: r }); }
  if (want !== 'hiyori') { const r = getAkiSub(id); if (r) found.push({ src: 'archiv', row: r }); }
  return found;
}

// strojové (BD) verze originálu — leží vždy v hlavní DB
const machineRows = (src, id) => db
  .prepare("SELECT sub_id, r2_key, release FROM subs WHERE machine_of=? AND COALESCE(machine_source,'hiyori')=?")
  .all(id, src === 'archiv' ? 'akihabara' : 'hiyori');

// jiné titulky na stejném místě (anime + díl + jazyk + skupina) → možná duplicita
function sameSlot({ anilist, episode, lang, group }, self) {
  const where = "anilist_id=? AND episode IS ? AND COALESCE(lang,'')=COALESCE(?,'') AND COALESCE(group_name,'')=COALESCE(?,'')";
  const out = [];
  for (const r of db.prepare(`SELECT sub_id AS id, release, filename FROM subs WHERE ${where} AND machine_of IS NULL`)
    .all(anilist, episode, lang, group)) {
    if (!(self.src === 'hiyori' && r.id === self.id)) out.push({ source: 'hiyori', ...r });
  }
  if (akiDb) {
    for (const r of akiDb.prepare(`SELECT akihabara_id AS id, release, filename FROM subs WHERE ${where}`)
      .all(anilist, episode, lang, group)) {
      if (!(self.src === 'archiv' && r.id === self.id)) out.push({ source: 'archiv', ...r });
    }
  }
  return out;
}

// u mazání: titulky se stejnou velikostí souboru a jazykem (nejspíš tentýž soubor jinde)
function sameSize(row, self) {
  if (!row.file_bytes) return [];
  const out = [];
  for (const r of db.prepare('SELECT sub_id AS id, anilist_id, episode, anime_title FROM subs WHERE file_bytes=? AND COALESCE(lang,\'\')=COALESCE(?,\'\') AND machine_of IS NULL LIMIT 10')
    .all(row.file_bytes, row.lang)) {
    if (!(self.src === 'hiyori' && r.id === self.id)) out.push({ source: 'hiyori', id: r.id, anilist: r.anilist_id, episode: r.episode, title: r.anime_title });
  }
  if (akiDb) {
    for (const r of akiDb.prepare('SELECT akihabara_id AS id, anilist_id, episode, anime_title FROM subs WHERE file_bytes=? AND COALESCE(lang,\'\')=COALESCE(?,\'\') LIMIT 10')
      .all(row.file_bytes, row.lang)) {
      if (!(self.src === 'archiv' && r.id === self.id)) out.push({ source: 'archiv', id: r.id, anilist: r.anilist_id, episode: r.episode, title: r.anime_title });
    }
  }
  return out;
}

// používá soubor na R2 ještě nějaký jiný řádek? (pak se nesmí smazat)
function r2KeyUsed(key) {
  if (db.prepare('SELECT 1 FROM subs WHERE r2_key=? LIMIT 1').get(key)) return true;
  return !!(akiDb && akiDb.prepare('SELECT 1 FROM subs WHERE r2_key=? LIMIT 1').get(key));
}

let _akiCols = null;
const akiColumns = () => (_akiCols ||= new Set(akiDb.prepare('PRAGMA table_info(subs)').all().map((c) => c.name)));

// ── plán jedné operace (nic nemění) ──
async function planOp(op, ctx) {
  const res = { id: op?.id ?? null };
  const fail = (error, extra = {}) => ({ ...res, ...extra, error });
  const id = Number(op?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return fail('Chybí nebo je neplatné id.');

  let want = null;
  if (op.source != null && op.source !== '') {
    want = SOURCES[String(op.source).toLowerCase()];
    if (!want) return fail(`Neznámý source „${op.source}" (hiyori | archiv).`);
  }
  let found = locate(id, want);
  if (!found.length) {
    return fail(want ? `ID není v ${want === 'archiv' ? 'archivu' : 'hlavní DB'}.` : 'ID není v hlavní DB ani v archivu.');
  }
  if (op.from && typeof op.from === 'object') {
    const fa = op.from.anilist != null && op.from.anilist !== '' ? Number(op.from.anilist) : null;
    const hasFe = Object.prototype.hasOwnProperty.call(op.from, 'episode');
    const fe = hasFe && op.from.episode != null ? Number(op.from.episode) : null;
    const fits = (r) => (fa == null || r.anilist_id === fa) && (!hasFe || (r.episode ?? null) === fe);
    const all = found;
    found = found.filter((f) => fits(f.row));
    if (!found.length) {
      return fail('Současný stav nesedí s „from" — nic neměním.', { candidates: all.map((f) => brief(f.src, f.row)) });
    }
  }
  if (found.length > 1) {
    return fail('ID je v hlavní DB i v archivu — doplň source: "hiyori" nebo "archiv".', {
      candidates: found.map((f) => brief(f.src, f.row)),
    });
  }
  const { src, row } = found[0];
  res.source = src;
  res.before = brief(src, row);
  if (src === 'hiyori' && row.machine_of) return fail('Tohle je strojová (BD) verze — oprav originál, strojová verze se smaže sama.');
  if (src === 'archiv' && !akiWritable) return fail('Archiv je otevřený jen pro čtení — nejde upravit.');
  const seenKey = `${src}:${id}`;
  if (ctx.seen.has(seenKey)) return fail('Stejné ID je v seznamu víckrát.');
  ctx.seen.add(seenKey);

  const machine = machineRows(src, id);
  res.machine_delete = machine.map((m) => ({ sub_id: m.sub_id, release: m.release }));
  Object.defineProperty(res, '_p', { value: { src, id, row, machine }, enumerable: false });

  if (op.delete === true) {
    res.action = 'delete';
    res.keep_file = op.keepFile === true;
    const dup = sameSize(row, { src, id });
    if (dup.length) res.same_size = dup;
    return res;
  }

  const has = (k) => op[k] != null && op[k] !== '';
  const hasEp = Object.prototype.hasOwnProperty.call(op, 'episode');
  if (!has('anilist') && !has('mal') && !hasEp) return fail('Není co měnit (anilist / mal / episode / delete).');

  let episode = row.episode ?? null;
  if (hasEp) {
    if (op.episode === null) episode = null;
    else {
      const e = Number(op.episode);
      if (!Number.isInteger(e) || e < 0) return fail(`Neplatný díl „${op.episode}".`);
      episode = e;
    }
  }

  let ids = null;
  const warnings = [];
  if (has('anilist') || has('mal')) {
    const q = has('anilist') ? { anilist: Number(op.anilist) } : { mal: Number(op.mal) };
    if (!(q.anilist > 0) && !(q.mal > 0)) return fail('Neplatné anilist / mal.');
    try {
      ids = await ctx.resolve(q);
    } catch (e) {
      const what = q.anilist ? `AL ${q.anilist}` : `MAL ${q.mal}`;
      return fail(/^HTTP 404/.test(e.message) ? `Indexer ${what} nezná (404).` : `Indexer (${what}): ${e.message}`);
    }
    if (!ids.anilist) return fail(`Indexer ${q.anilist ? `AL ${q.anilist}` : `MAL ${q.mal}`} nezná.`);
    if (q.anilist && ids.anilist !== q.anilist) {
      return fail(`Indexer na AL ${q.anilist} vrátil jiné AL (${ids.anilist}) — zkontroluj ID.`);
    }
    if (has('anilist') && has('mal') && ids.mal && ids.mal !== Number(op.mal)) {
      warnings.push(`Zadané MAL ${op.mal} nesedí s indexerem (MAL ${ids.mal}) — beru indexer.`);
    }
  }

  const anilist = ids ? ids.anilist : row.anilist_id;
  if (anilist === row.anilist_id && episode === (row.episode ?? null)) {
    res.action = 'none';
    res.note = 'beze změny';
    return res;
  }

  // co se zapíše do řádku
  const set = { episode };
  if (ids) {
    set.anilist_id = ids.anilist;
    set.mal_id = ids.mal;
    set.anime_title = ids.title || row.anime_title;
    if (src === 'archiv') {
      Object.assign(set, {
        anidb_id: ids.anidb, kitsu_id: ids.kitsu, tvdb_id: ids.tvdb, tmdb_id: ids.tmdb,
        imdb_id: ids.imdb, type: ids.type || row.type,
      });
      const cols = akiColumns();
      for (const k of Object.keys(set)) if (!cols.has(k)) delete set[k];
    } else if (ids.anilist !== row.anilist_id) {
      // hiyori_id = stránka anime na hiyori; vezmi ji od jiného titulku cílového anime
      const h = hiyoriIdForAnime({ anilist_id: ids.anilist, mal_id: ids.mal });
      if (h?.hiyori_id && h.hiyori_id !== row.hiyori_id) set.hiyori_id = h.hiyori_id;
      else if (!h) warnings.push('hiyori_id ponechán — cílové anime pod hiyori nemáme.');
    }
  }

  res.action = 'move';
  res.after = {
    ...res.before,
    anilist: set.anilist_id ?? row.anilist_id ?? null,
    mal: 'mal_id' in set ? set.mal_id : row.mal_id ?? null,
    title: set.anime_title ?? row.anime_title ?? null,
    episode,
  };
  if (ids) res.after.ids = { anidb: ids.anidb, kitsu: ids.kitsu, tvdb: ids.tvdb, tmdb: ids.tmdb, imdb: ids.imdb, type: ids.type };
  const clash = sameSlot({ anilist: res.after.anilist, episode, lang: row.lang, group: row.group_name }, { src, id });
  if (clash.length) {
    warnings.push(`Cíl už má titulek stejného jazyka a skupiny: ${clash.map((c) => `${c.source}:${c.id}`).join(', ')}`);
    res.clash = clash;
  }
  if (warnings.length) res.warnings = warnings;
  res._p.set = set;
  return res;
}

// ── provedení schválených operací ──
async function applyPlan(items) {
  const todo = items.filter((i) => !i.error && (i.action === 'move' || i.action === 'delete'));
  const summary = { applied: 0, r2_deleted: 0, r2_errors: [] };
  if (!todo.length) return summary;
  const touchesArchiv = todo.some((i) => i._p.src === 'archiv');

  // archiv: nejdřív záloha stavu před úpravou — bez ní se nic nemění
  if (touchesArchiv && r2Enabled()) {
    try {
      summary.backup_before = (await backupAkiToR2()).key;
    } catch (e) {
      throw new Error(`Záloha archivu před úpravou selhala (${e.message}) — nic jsem nezměnil.`);
    }
  } else if (touchesArchiv) {
    summary.backup_before = null;
    summary.note = 'R2 není nastavené — archiv se upravil bez zálohy.';
  }

  const r2ToDelete = []; // { key, why }
  const fontsToDrop = []; // archiv: verze s fonty mazaných originálů

  if (touchesArchiv) {
    const tx = akiDb.transaction(() => {
      for (const i of todo.filter((x) => x._p.src === 'archiv')) {
        const { id, row, set } = i._p;
        if (i.action === 'delete') {
          akiDb.prepare('DELETE FROM subs WHERE akihabara_id=?').run(id);
          if (row.r2_key && !i.keep_file) r2ToDelete.push({ key: row.r2_key, why: `archiv:${id}` });
          fontsToDrop.push(id);
        } else {
          const cols = Object.keys(set);
          akiDb.prepare(`UPDATE subs SET ${cols.map((c) => `${c}=@${c}`).join(', ')} WHERE akihabara_id=@__id`)
            .run({ ...set, __id: id });
        }
      }
    });
    tx();
  }

  const txMain = db.transaction(() => {
    for (const i of todo) {
      const { src, id, row, set, machine } = i._p;
      for (const m of machine) {
        deleteSub(m.sub_id);
        if (m.r2_key) r2ToDelete.push({ key: m.r2_key, why: `strojová ${m.sub_id}` });
      }
      if (src !== 'hiyori') continue;
      if (i.action === 'delete') {
        deleteSub(id);
        if (row.r2_key && !i.keep_file) r2ToDelete.push({ key: row.r2_key, why: `hiyori:${id}` });
      } else {
        const cols = Object.keys(set);
        db.prepare(`UPDATE subs SET ${cols.map((c) => `${c}=@${c}`).join(', ')} WHERE sub_id=@__id`)
          .run({ ...set, __id: id });
      }
    }
  });
  txMain();
  summary.applied = todo.length;
  for (const i of todo) {
    const { src, id } = i._p;
    const to = i.action === 'delete' ? 'smazáno'
      : `→ AL ${i.after.anilist} díl ${i.after.episode ?? '—'}`;
    console.log(`[oprava] ${src}:${id} (AL ${i.before.anilist} díl ${i.before.episode ?? '—'}) ${to}` +
      (i.machine_delete.length ? `, strojových smazáno ${i.machine_delete.length}` : ''));
  }

  // soubory na R2 až po zápisu do DB (radši osiřelý soubor než řádek bez souboru)
  for (const id of fontsToDrop) {
    const old = dropSubFonts('aki', id);
    if (old?.fonts_key) r2ToDelete.push({ key: old.fonts_key, why: `fonty archiv:${id}` });
  }
  for (const { key, why } of r2ToDelete) {
    if (r2KeyUsed(key)) continue; // soubor používá i jiný řádek
    try {
      if (await r2Delete(key)) summary.r2_deleted++;
    } catch (e) {
      summary.r2_errors.push(`${why}: ${e.message}`);
    }
  }

  notifySubsChanged(todo.length);

  if (touchesArchiv && r2Enabled()) {
    try {
      summary.r2_sync = (await syncAkiDeliveryToR2()).key;
    } catch (e) {
      summary.r2_sync_error = `Archiv se upravil, ale kopie na R2 se nenahrála (${e.message}) — zopakuj zálohu, než pustíš import z PC.`;
      console.error('[oprava]', summary.r2_sync_error);
    }
  }
  return summary;
}

export async function editSubs(ops, { apply = false } = {}) {
  if (!Array.isArray(ops) || !ops.length) throw new Error('Pošli ops: [ … ].');
  if (ops.length > MAX_OPS) throw new Error(`Najednou nejvýš ${MAX_OPS} operací.`);
  const cache = new Map();
  const ctx = {
    seen: new Set(),
    resolve: async (q) => {
      const k = JSON.stringify(q);
      if (!cache.has(k)) cache.set(k, indexerResolveIds(q).then(pickIds));
      return cache.get(k);
    },
  };
  const items = [];
  for (const op of ops) items.push(await planOp(op || {}, ctx));

  const counts = { move: 0, delete: 0, none: 0, error: 0 };
  for (const i of items) counts[i.error ? 'error' : i.action] += 1;
  const out = { apply, counts, results: items };
  if (apply) Object.assign(out, await applyPlan(items));
  else out.note = 'Zkušební výpis — nic se nezměnilo. Pro provedení pošli totéž s "apply": true.';
  return out;
}
