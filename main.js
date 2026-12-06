// Flight radar helper (Deno Deploy version)
// Same as the Cloudflare helper, but runs on Deno Deploy, outside Cloudflare's network.
//
// Settings it needs (Deno Deploy > your app > Settings > Environment variables):
//   OPENSKY_CLIENT_ID, OPENSKY_CLIENT_SECRET, TELEGRAM_TOKEN, APP_KEY
// Storage (Deno KV) and the every-minute check (Deno.cron) are set up by this file.

const kv = await Deno.openKv();
const env = {
  OPENSKY_CLIENT_ID: Deno.env.get('OPENSKY_CLIENT_ID'),
  OPENSKY_CLIENT_SECRET: Deno.env.get('OPENSKY_CLIENT_SECRET'),
  TELEGRAM_TOKEN: Deno.env.get('TELEGRAM_TOKEN'),
  APP_KEY: Deno.env.get('APP_KEY'),
  RADAR: {
    async get(k, type) { const r = await kv.get(['radar', k]); if (r.value == null) return null; return type === 'json' ? JSON.parse(r.value) : r.value; },
    async put(k, v) { await kv.set(['radar', k], String(v)); }
  }
};
const APP_ORIGINS = ['https://milahaydon.github.io'];
const APP_LINK = 'https://milahaydon.github.io/flight-tracker/';

const SOURCES = [
  { name: 'airplanes.live', base: 'https://api.airplanes.live/v2', path: p => p },
  { name: 'adsb.lol', base: 'https://api.adsb.lol/v2', path: p => p },
  { name: 'adsb.fi', base: 'https://opendata.adsb.fi/api/v2', path: p => {
      const m = /^\/point\/([-\d.]+)\/([-\d.]+)\/(\d+)$/.exec(p);
      if (m) return `/lat/${m[1]}/lon/${m[2]}/dist/${m[3]}`;
      if (p.startsWith('/reg/')) return '/registration/' + p.slice(5);
      if (p.startsWith('/type/')) return null;
      return p;
    } }
];
const PATH_OK = /^\/(point\/-?[\d.]+\/-?[\d.]+\/\d{1,3}|hex\/[0-9a-f]{6}|callsign\/[A-Z0-9]{2,8}|reg\/[A-Z0-9-]{2,10}|type\/[A-Z0-9]{2,4})$/i;
const EMERGENCY = { '7500': 'hijack code', '7600': 'radio failure code', '7700': 'general emergency code' };

/* ---------- small helpers ---------- */
function cors(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': APP_ORIGINS.includes(o) ? o : APP_ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-App-Key',
    'Access-Control-Expose-Headers': 'X-Source',
    'Vary': 'Origin'
  };
}
const json = (obj, status, h) => new Response(JSON.stringify(obj), { status, headers: { ...h, 'Content-Type': 'application/json' } });

const MEM = new Map();
async function mem(key, ttl, make) {
  const c = MEM.get(key);
  if (c && Date.now() - c.t < ttl) return c.r;
  const r = await make();
  if (r.status === 200) {
    MEM.set(key, { t: Date.now(), r });
    if (MEM.size > 300) MEM.delete(MEM.keys().next().value);
  }
  return r;
}

/* ---------- OpenSky ---------- */
let tok = null, tokExp = 0;
async function osToken(env) {
  if (!env.OPENSKY_CLIENT_ID || !env.OPENSKY_CLIENT_SECRET) return null;
  if (tok && Date.now() < tokExp) return tok;
  const r = await fetch('https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.OPENSKY_CLIENT_ID, client_secret: env.OPENSKY_CLIENT_SECRET })
  });
  if (!r.ok) throw new Error('OpenSky login failed (' + r.status + '), check the client ID and secret');
  const j = await r.json();
  tok = j.access_token;
  tokExp = Date.now() + ((j.expires_in || 1800) - 60) * 1000;
  return tok;
}
async function getOS(env) {
  const t = await osToken(env);
  const r = await fetch('https://opensky-network.org/api/states/all', { headers: t ? { Authorization: 'Bearer ' + t } : {} });
  const src = 'OpenSky' + (t ? ' (your account)' : '');
  if (r.status === 429) return { status: 429, body: JSON.stringify({ error: 'OpenSky daily limit reached' }), src };
  if (!r.ok) return { status: 502, body: JSON.stringify({ error: 'OpenSky answered ' + r.status }), src };
  return { status: 200, body: await r.text(), src };
}

/* ---------- airplanes.live / adsb.lol / adsb.fi ---------- */
async function getAX(path) {
  const errs = [];
  for (const s of SOURCES) {
    const p = s.path(path);
    if (p == null) continue;
    try {
      const r = await fetch(s.base + p, { headers: { 'User-Agent': 'personal-flight-radar (non-commercial)' } });
      if (!r.ok) { errs.push(s.name + ' ' + r.status); continue; }
      return { status: 200, body: await r.text(), src: s.name };
    } catch (e) { errs.push(s.name + ' unreachable'); }
  }
  return { status: 502, body: JSON.stringify({ error: errs.join(', ') || 'no source' }), src: '' };
}

/* ---------- Telegram ---------- */
async function tg(env, chat, text) {
  if (!env.TELEGRAM_TOKEN || !chat) return;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true })
  });
}
async function tgPoll(env) {
  if (!env.TELEGRAM_TOKEN) return;
  const off = +(await env.RADAR.get('offset') || 0);
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/getUpdates?timeout=0&offset=${off}`);
  if (!r.ok) return;
  const j = await r.json();
  const ups = j.result || [];
  if (!ups.length) return;
  const chat = await env.RADAR.get('chat');
  for (const u of ups) {
    const m = u.message;
    if (!m || !m.text) continue;
    const t = m.text.trim(), id = String(m.chat.id);
    if (env.APP_KEY && (t === '/link ' + env.APP_KEY || t === env.APP_KEY)) {
      await env.RADAR.put('chat', id);
      await tg(env, id, '✅ Linked! Flights you track (★) in your radar app will send updates here.\n\nSend /list to see what you are tracking.');
    } else if (id === chat && t === '/list') {
      const fl = await env.RADAR.get('flights', 'json') || {};
      const ks = Object.keys(fl);
      await tg(env, id, ks.length ? 'Tracking:\n' + ks.map(h => `• ${fl[h].label}${fl[h].lost ? ' (no signal)' : fl[h].gnd ? ' (on ground)' : fl[h].gnd === false ? ' (flying)' : ''}`).join('\n') : 'You are not tracking any flights. Tap ★ on a plane in the app.');
    } else if (t.startsWith('/start') || id !== chat) {
      await tg(env, id, 'Hi! To link me to your flight radar, send:\n/link YOUR-APP-KEY');
    }
  }
  await env.RADAR.put('offset', String(ups[ups.length - 1].update_id + 1));
}

/* ---------- the every-minute check ---------- */
function altText(a) {
  if (a.alt_baro === 'ground') return 'on the ground';
  const alt = typeof a.alt_baro === 'number' ? a.alt_baro : a.alt_geom;
  return (alt != null ? Math.round(alt).toLocaleString('en-GB') + ' ft' : 'altitude unknown') + (a.gs != null ? ', ' + Math.round(a.gs) + ' kt' : '');
}
async function run(env) {
  if (!env.RADAR) return;
  await tgPoll(env);
  const chat = await env.RADAR.get('chat');
  const flights = await env.RADAR.get('flights', 'json') || {};
  if (!chat || !Object.keys(flights).length) return;
  const updated = {};
  for (const [hex, f] of Object.entries(flights)) {
    let a = null;
    try {
      const r = await getAX('/hex/' + hex);
      if (r.status === 200) { const j = JSON.parse(r.body); a = (j.ac || j.aircraft || []).find(x => x.lat != null) || null; }
      else continue; // all sources down: try again next minute
    } catch (e) { continue; }

    const before = JSON.stringify(f);
    if (!a) {
      f.miss = (f.miss || 0) + 1;
      if (f.miss >= 8 && !f.lost) { f.lost = true; await tg(env, chat, `📡 ${f.label} lost signal. It may be over the ocean, out of receiver coverage, or parked.`); }
    } else {
      const label = (a.flight || '').trim() || a.r || f.label;
      f.label = label; f.miss = 0;
      const gnd = a.alt_baro === 'ground';
      if (f.lost) { f.lost = false; await tg(env, chat, `📶 ${label} is back in coverage: ${altText(a)}`); }
      if (f.gnd === undefined) {
        await tg(env, chat, `★ Now tracking ${label}${a.t ? ' (' + a.t + (a.r ? ', ' + a.r : '') + ')' : ''}: ${altText(a)}\n${APP_LINK}`);
      } else if (f.gnd !== gnd) {
        await tg(env, chat, gnd ? `🛬 ${label} has landed.` : `🛫 ${label} took off.\n${APP_LINK}`);
      }
      f.gnd = gnd;
      const sq = a.squawk || '';
      if (EMERGENCY[sq] && f.sq !== sq) { f.sq = sq; await tg(env, chat, `⚠️ ${label} is squawking ${sq} (${EMERGENCY[sq]}). ${altText(a)}`); }
      else if (!EMERGENCY[sq] && f.sq) f.sq = '';
    }
    if (JSON.stringify(f) !== before) updated[hex] = f;
  }
  if (Object.keys(updated).length) {
    // re-read so flights added/removed in the app meanwhile aren't overwritten
    const fresh = await env.RADAR.get('flights', 'json') || {};
    for (const [hex, f] of Object.entries(updated)) if (fresh[hex]) fresh[hex] = { ...fresh[hex], label: f.label, gnd: f.gnd, lost: f.lost, miss: f.miss, sq: f.sq };
    await env.RADAR.put('flights', JSON.stringify(fresh));
  }
}

/* ---------- web requests from the app ---------- */
const handler = {
  async fetch(req, env) {
    const h = cors(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    const u = new URL(req.url);
    try {
      if (u.pathname === '/' || u.pathname === '/health') {
        return json({ ok: true, opensky_account: !!(env.OPENSKY_CLIENT_ID && env.OPENSKY_CLIENT_SECRET), telegram: !!env.TELEGRAM_TOKEN, storage: !!env.RADAR, app_key: !!env.APP_KEY }, 200, h);
      }
      if (u.pathname === '/os') {
        const r = await mem('os', 85000, () => getOS(env));
        return new Response(r.body, { status: r.status, headers: { ...h, 'Content-Type': 'application/json', 'X-Source': r.src } });
      }
      if (u.pathname.startsWith('/ax/')) {
        const path = u.pathname.slice(3);
        if (!PATH_OK.test(path)) return json({ error: 'not allowed' }, 400, h);
        const r = await mem('ax' + path.toLowerCase(), 4000, () => getAX(path));
        return new Response(r.body, { status: r.status, headers: { ...h, 'Content-Type': 'application/json', 'X-Source': r.src } });
      }
      if (u.pathname === '/track') {
        if (!env.APP_KEY || req.headers.get('X-App-Key') !== env.APP_KEY) return json({ error: 'wrong app key' }, 401, h);
        if (!env.RADAR) return json({ error: 'storage (RADAR) not set up' }, 500, h);
        const fl = await env.RADAR.get('flights', 'json') || {};
        if (req.method === 'POST') {
          const b = await req.json();
          const hex = String(b.hex || '').toLowerCase();
          if (!/^[0-9a-f]{6}$/.test(hex)) return json({ error: 'bad aircraft code' }, 400, h);
          if (b.action === 'remove') delete fl[hex];
          else if (!fl[hex]) fl[hex] = { label: String(b.label || hex.toUpperCase()).slice(0, 20), at: Date.now() };
          await env.RADAR.put('flights', JSON.stringify(fl));
        }
        return json({ linked: !!(await env.RADAR.get('chat')), flights: fl }, 200, h);
      }
      return json({ error: 'not found' }, 404, h);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500, h);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(run(env));
  }
};

Deno.serve(req => handler.fetch(req, env));
Deno.cron('check tracked flights', '* * * * *', () => run(env));
