// scraper/sources/index.js — dispatcher stahování z EXTERNÍCH webů podle domény.
// Zatím jen kostra: nové parsery přidáváš registrací do SOURCES.
// Každý parser: async (sub) => { buf, filename }  (nebo hodí chybu / vrátí null).
import * as wosir from './wosir.js';
import * as hns from './hns.js';
import * as hannyasubs from './hannyasubs.js';
import * as hannyasubsCz from './hannyasubs-cz.js';
import * as kamui from './kamui.js';
import * as underkotatsu from './underkotatsu.js';
import * as hanabi from './hanabi.js';
import * as hajimarisubs from './hajimarisubs.js';
import * as ange3mka from './ange3mka.js';
import * as gensubs from './gensubs.js';
import * as legiekondor from './legiekondor.js';
import * as nyasub from './nyasub.js';
import * as ojiisans from './ojiisans.js';
import * as animetitulky from './animetitulky.js';
import * as subineko from './subineko.js';
import * as donghuasubs from './donghuasubs.js';

const SOURCES = {
  'wosir.cz': wosir,
  'hns.sk': hns,
  'hannya-subs.blogspot.com': hannyasubs,
  'hannya-subs.cz': hannyasubsCz,        // nový web 10/2026 (detail.js odsekává www.)
  'www.hannya-subs.cz': hannyasubsCz,
  'kamui-subs.cz': kamui,
  'underkotatsusubs.cz': underkotatsu,
  'hanabi.fan': hanabi,
  'hajimarisubs.net': hajimarisubs,
  'ange.3mka.cz': ange3mka,
  'gensubs.cz': gensubs,
  'anime4.legiekondor.cz': legiekondor,
  'nyasub.cz': nyasub,
  'ojiisans.top': ojiisans,
  'animetitulky.com': animetitulky,
  'subineko.cz': subineko,             // Subi-neko (strojový překlad, skupina „… AI")
  'www.subineko.cz': subineko,
  'donghuasubs.sk': donghuasubs,       // DonghuaSubs (Supabase + MEGA, přihlášení; díly „Bez korekcie" → „… AI")
  'www.donghuasubs.sk': donghuasubs,
  // 'dalsi-web.cz': dalsiModul,
};

export function hasSourceFor(domain) {
  return !!(domain && SOURCES[domain] && SOURCES[domain].download);
}

// Vrátí { supported:false } pokud pro doménu ještě nemáme parser (necháme pending_extern).
export async function downloadExtern(sub) {
  const mod = sub.extern_domain ? SOURCES[sub.extern_domain] : null;
  if (!mod || !mod.download) {
    return { supported: false };
  }
  const result = await mod.download(sub);
  return { supported: true, ...result };
}
