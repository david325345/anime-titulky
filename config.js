// config.js — veškerá konfigurace z env proměnných (nastav v Coolify).
// Přihlašovací údaje NIKDY nedávej do kódu, jen do env.

import path from 'node:path';

// "web:N,web2:M" → { web: N, web2: M }; prázdné/neplatné env → výchozí mapa
function parseHostMap(env, defaults) {
  if (!env || !String(env).trim()) return defaults;
  const out = {};
  for (const part of String(env).split(',')) {
    const [h, n] = part.split(':').map((x) => (x || '').trim());
    if (h && Number.isFinite(Number(n))) out[h.replace(/^www\./, '')] = Number(n);
  }
  return Object.keys(out).length ? out : defaults;
}

export const CONFIG = {
  // přihlášení do hiyori (nastav v Coolify: HIYORI_USER / HIYORI_PASS)
  user: process.env.HIYORI_USER || '',
  pass: process.env.HIYORI_PASS || '',

  baseUrl: 'https://hiyori.cz',
  userAgent:
    process.env.HIYORI_UA ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',

  // kam se ukládá SQLite + stažené soubory (v Coolify připoj persistent volume sem)
  dataDir: process.env.DATA_DIR || path.resolve('./data'),

  port: Number(process.env.PORT || 8080),

  // scrape interval v minutách (0 = vypnout automatiku, jen ruční tlačítko)
  intervalMin: Number(process.env.SCRAPE_INTERVAL_MIN || 60),

  // spustit scrape hned po startu služby?
  runOnBoot: process.env.RUN_ON_BOOT !== 'false',

  // stahovat soubory? Zatím VYPNUTO — jen evidujeme, co přibylo. Zapneš přes env.
  downloadEnabled: process.env.DOWNLOAD_ENABLED === 'true',

  // ve feedu bereme karty novější než (poslední běh − tento buffer), kvůli překryvu
  feedOverlapMin: Number(process.env.FEED_OVERLAP_MIN || 20),

  // strop na počet detailů (anime) za jeden běh — ochrana proti hammrování
  maxDetailsPerRun: Number(process.env.MAX_DETAILS_PER_RUN || 80),

  // limit stažených titulků z JEDNOHO webu za běh (per-doména)
  maxDownloadsPerHost: Number(process.env.MAX_DOWNLOADS_PER_HOST || 2),
  // výjimky limitu pro konkrétní weby. Env: PER_HOST_DOWNLOAD_OVERRIDES="web:N,web2:M"
  // (env nahradí výchozí seznam celý)
  maxDownloadsPerHostOverrides: parseHostMap(process.env.PER_HOST_DOWNLOAD_OVERRIDES, {
    'hannya-subs.blogspot.com': 6,
  }),
  // výjimky rozestupu mezi requesty (ms) pro přísnější weby (Blogspot hází 429).
  // Env: PER_HOST_DELAY_OVERRIDES="web:ms,..." — čte scraper/ratelimit.js
  perHostDelayOverrides: parseHostMap(process.env.PER_HOST_DELAY_OVERRIDES, {
    'hannya-subs.blogspot.com': 10000,
  }),

  // volitelný celkový strop za běh napříč všemi weby (0 = bez stropu)
  maxDownloadsPerRun: Number(process.env.MAX_DOWNLOADS_PER_RUN || 0),

  // min. rozestup (ms) mezi requesty na TÝŽ web (per-doména brzda proti banu)
  perHostDelayMs: Number(process.env.PER_HOST_DELAY_MS || 4000),

  // pauza mezi requesty (ms) — základ; skutečná pauza je náhodná v rozsahu min–max
  requestDelayMs: Number(process.env.REQUEST_DELAY_MS || 2000),
  delayMinMs: Number(process.env.DELAY_MIN_MS || 0), // 0 = odvodit z requestDelayMs
  delayMaxMs: Number(process.env.DELAY_MAX_MS || 0),

  // anti-ban: kolik requestů za sebou smí selhat, než běh utneme
  maxConsecutiveErrors: Number(process.env.MAX_CONSECUTIVE_ERRORS || 4),

  // při HTTP 429/503: kolikrát zkusit znovu a základní čekání (když chybí Retry-After)
  rateLimitRetries: Number(process.env.RATE_LIMIT_RETRIES || 2),
  rateLimitBackoffMs: Number(process.env.RATE_LIMIT_BACKOFF_MS || 30000),

  // Cloudflare R2 (S3 API). Když chybí klíče, upload na R2 se přeskočí (jen lokální uložení).
  r2: {
    accountId: process.env.R2_ACCOUNT_ID || '',
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretKey: process.env.R2_SECRET_ACCESS_KEY || '',
    bucket: process.env.R2_BUCKET || 'titulky-cache',
    prefix: process.env.R2_PREFIX || 'subs',
    publicBase: (process.env.R2_PUBLIC_BASE || '').replace(/\/+$/, ''), // volitelné veřejné URL
  },

  // Zdroje, které se NEMAJÍ vůbec evidovat — záznamy z nich se při přidávání
  // anime přeskočí (nezaloží se ani jako pending_extern). Hodí se pro archivy,
  // které už máme kompletně naimportované jinudy (např. TeamNS v akihabara.db).
  // Porovnává se bez ohledu na velikost písmen a okolní mezery.
  // Přebít jde přes env, čárkou oddělený seznam.
  blocked: {
    domains: (process.env.BLOCKED_DOMAINS || 'teamns.gensubs.cz')
      .split(',').map((s) => s.trim()).filter(Boolean),
    groups: (process.env.BLOCKED_GROUPS || 'Team NShonyaku')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },

  // Basic Auth na dashboard + admin (addon endpointy zůstávají veřejné).
  // Když AUTH_USER/AUTH_PASS chybí, dashboard není chráněný.
  // AUTH_USER2/AUTH_PASS2 je volitelný druhý účet se stejnými právy.
  auth: {
    user: process.env.AUTH_USER || '',
    pass: process.env.AUTH_PASS || '',
    user2: process.env.AUTH_USER2 || '',
    pass2: process.env.AUTH_PASS2 || '',
  },

  // Český "fetcher" agent (agent.php na CZ hostingu). Weby ange.3mka.cz a wosir.cz
  // blokují zahraniční/datacenter IP → stahujeme přes něj. Bez AGENT_URL se tyto
  // zdroje nestahují (parser hodí srozumitelnou chybu).
  // NOVĚ: AGENT_PROXY = HTTP proxy s českou IP (tinyproxy na Forpsi VPS, filtr jen na
  // povolené domény) → stahuje se přímo přes ni, šifrovaně až na web. Když je nastavená,
  // má přednost; agent.php (AGENT_URL/AGENT_TOKEN) zůstává jako záloha.
  agent: {
    url: process.env.AGENT_URL || '',
    token: process.env.AGENT_TOKEN || '',
    proxy: (process.env.AGENT_PROXY || '').trim(),
  },

  // Fonty vkládané do .ass titulků (Nuvio na Apple TV fansub fonty nemá).
  // dir = knihovna fontů (.ttf/.otf/.ttc, i v podsložkách) — leží na persistent volume.
  // budgetMs = kolik ms smí addon při prvním vyžádání titulku čekat na vložení fontů;
  // když to trvá déle, dostane zatím původní soubor a fonty se dodělají na pozadí.
  fonts: {
    dir: process.env.FONTS_DIR || path.join(process.env.DATA_DIR || path.resolve('./data'), 'fonts'),
    budgetMs: Number(process.env.FONTS_BUDGET_MS || 3000),
  },

  // wosir.cz — vyžaduje vlastní účet (přihlášení e-mailem).
  wosir: {
    email: process.env.WOSIR_EMAIL || '',
    pass: process.env.WOSIR_PASS || '',
  },

  // gensubs.cz — vyžaduje vlastní účet (web jde přímo, bez agenta).
  gensubs: {
    user: process.env.GENSUBS_USER || '',
    pass: process.env.GENSUBS_PASS || '',
  },

  // www.hannya-subs.cz (nový web HannyaSubs 10/2026) — stahování jen pro přihlášené.
  // HANNYA_USER = přezdívka nebo e-mail, HANNYA_PASS = heslo. Login bez captchy.
  hannya: {
    user: process.env.HANNYA_USER || '',
    pass: process.env.HANNYA_PASS || '',
  },

  // subineko.cz (Subi-neko, strojový překlad) — stahování jen pro přihlášené.
  // SUBINEKO_EMAIL = přihlašovací e-mail, SUBINEKO_PASS = heslo. Login bez captchy.
  subineko: {
    email: process.env.SUBINEKO_EMAIL || '',
    pass: process.env.SUBINEKO_PASS || '',
  },

  // donghuasubs.sk (DonghuaSubs, nový web 12/2026 nad Supabase) — titulky jen pro přihlášené.
  // DONGHUASUBS_EMAIL / DONGHUASUBS_PASS = účet na webu (login bez captchy). Adresa Supabase
  // a veřejný klíč jsou z JS webu — přes env přepsat jen kdyby je web změnil.
  donghuasubs: {
    email: process.env.DONGHUASUBS_EMAIL || '',
    pass: process.env.DONGHUASUBS_PASS || '',
    supabaseUrl: (process.env.DONGHUASUBS_SUPABASE_URL || 'https://dhikwdnxdaaqikxvifuo.supabase.co').replace(/\/+$/, ''),
    supabaseKey: process.env.DONGHUASUBS_SUPABASE_KEY || 'sb_publishable_sem0Ig9WGSmOg2_Vzemszw_zSC0-fhz',
  },

  // hanabi.fan — API pro přihlášené (Nastavení profilu → Přístupový token, posílá se jako
  // Authorization: Bearer). HANABI_TOKEN = ten token. Bez tokenu (nebo když API selže) jede
  // parser postaru přes HANABI_COOKIE. Limity účtu jsou SDÍLENÉ se všemi zařízeními (Kodi…):
  // ověření + seznamy 60/min, ZIP 10/min a 60/h, nejvýš 2 stažení naráz → držíme se pod nimi.
  hanabi: {
    token: (process.env.HANABI_TOKEN || '').trim(),
    apiUrl: (process.env.HANABI_API_URL || 'https://hanabi.fan/wp-json/hanabi/v1').replace(/\/+$/, ''),
    listGapMs: Number(process.env.HANABI_LIST_GAP_MS || 1500),     // rozestup dotazů na seznamy
    zipPerMinute: Number(process.env.HANABI_ZIP_PER_MIN || 8),     // ZIPů za minutu (web: 10)
    zipPerHour: Number(process.env.HANABI_ZIP_PER_HOUR || 50),     // ZIPů za hodinu (web: 60)
    maxWaitMs: Number(process.env.HANABI_MAX_WAIT_MS || 90000),    // déle se na volný slot nečeká → další běh
  },

  // ── Přečas na BD („BD auto") ─────────────────────────────────────────
  // Indexer (mapování ID) — z anilist/mal získáme anidb_id. Má self-signed
  // cert, takže se k němu chodí s vypnutou verifikací certu (jen na tenhle host).
  indexer: {
    url: (process.env.INDEXER_URL || 'https://indexer.ddnsfree.com').replace(/\/+$/, ''),
    user: process.env.INDEXER_USER || '',
    pass: process.env.INDEXER_PASS || '',
  },

  // subsync — interní HTTP služba (alass přečas) dosažitelná přes docker alias.
  subsync: {
    url: (process.env.SUBSYNC_URL || 'http://subsync').replace(/\/+$/, ''),
  },

  // audiosync — interní služba (LAPSE + Silero VAD): srovná KRÁTKÉ nejednoznačné části
  // (úvod před openingem…) podle zvuku. Čte jen ~1 min zvuku ze stejného TorBox souboru.
  // Vypnout: AUDIO_SYNC=0. Když služba neběží, přečas jen nechá varování jako dřív.
  audiosync: {
    enabled: !/^(0|false|no|off)$/i.test(process.env.AUDIO_SYNC || ''),
    url: (process.env.AUDIOSYNC_URL || 'http://audiosync').replace(/\/+$/, ''),
  },

  // Anime Tosho — zdroj EN referenčních titulků (extrahované z BD releasů).
  // USPÁNO: výchozí stav vypnuto (Tosho končí), kód zůstává. Zapnout TOSHO_ENABLED=1.
  tosho: {
    enabled: /^(1|true|yes)$/i.test(process.env.TOSHO_ENABLED || ''),
    feed: (process.env.TOSHO_FEED || 'https://feed.animetosho.org').replace(/\/+$/, ''),
    storage: (process.env.TOSHO_STORAGE || 'https://animetosho.org').replace(/\/+$/, ''),
  },

  // TorBox — reference z vložených titulků přímo v BD souboru (jen index Cues
  // přes HTTP range, řádově stovky kB). Bez klíče je tahle větev vypnutá.
  torbox: {
    key: process.env.TORBOX_API_KEY || '',
    // kolik cached BD releasů prohledat při hledání anglické ASS stopy
    probeMax: Math.max(1, Number(process.env.BD_PROBE_MAX) || 6),
    api: (process.env.TORBOX_API || 'https://api.torbox.app/v1/api').replace(/\/+$/, ''),
  },

  // Žebříček BD skupin pro výběr reference (přednost odshora dolů). Když anime
  // má víc BD releasů se softsuby, vybere se ten s nejvýš postavenou skupinou;
  // fallback = první nalezený s dialogovou stopou. Přebít jde env (čárkou).
  bdGroupRanking: (process.env.BD_GROUP_RANKING ||
    'Commie,KH,Coalgirls,FFF,Vivid,Doki,Chihiro,Underwater,niizk,Kaleido')
    .split(',').map((s) => s.trim()).filter(Boolean),
};

export function assertConfig() {
  if (!CONFIG.user || !CONFIG.pass) {
    throw new Error(
      'Chybí přihlašovací údaje. Nastav env HIYORI_USER a HIYORI_PASS (v Coolify).'
    );
  }
}
