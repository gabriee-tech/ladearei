// Roblox Rare Account Finder AI - backend (Cloudflare Workers + D1)
// NÃO TESTADO: escrito sem acesso à internet. Teste e me envie os erros.
const KEEP_MAX_LEN = 8;      // só guarda usernames com até 8 caracteres
const CACHE_MS = 24 * 3600 * 1000;
class E extends Error { constructor(s, m) { super(m); this.status = s; } }
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json' } });

let ready = false;
async function init(db) {
  if (ready) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)`).run();
  await db.prepare(`CREATE TABLE IF NOT EXISTS accounts(id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, created_at TEXT, description TEXT, followers INTEGER, following INTEGER, avatar_url TEXT, rap INTEGER, value INTEGER, limited_count INTEGER, og_score INTEGER, tags TEXT, breakdown TEXT, notes TEXT, enriched INTEGER DEFAULT 0, updated INTEGER DEFAULT 0)`).run();
  ready = true;
}
const getMeta = async (db, k) => (await db.prepare('SELECT v FROM meta WHERE k=?').bind(k).first())?.v ?? null;
const setMeta = (db, k, v) => db.prepare('INSERT OR REPLACE INTO meta VALUES(?,?)').bind(k, String(v)).run();

// GET/POST simples; 429 vira erro, outros status viram {ok:false}
async function rj(url, opt) {
  const r = await fetch(url, opt);
  if (r.status === 429) throw new E(429, 'rate_limited');
  if (!r.ok) return { ok: false, status: r.status };
  return { ok: true, data: await r.json() };
}

// ---------- corte de ID (conta criada até 31/12/2016) ----------
async function createdAt(id) {
  for (let d = 0; d < 3; d++) {            // tenta id, id+1, id+2 (IDs podem estar banidos)
    const r = await rj(`https://users.roblox.com/v1/users/${id + d}`);
    if (r.ok && r.data.created) return r.data.created;
  }
  return null;
}
async function cutoffStep(db) {
  const done = await getMeta(db, 'cutoff');
  if (done) return { cutoff: +done };
  let lo = +(await getMeta(db, 'lo') || 1), hi = +(await getMeta(db, 'hi') || 1e10);
  for (let i = 0; i < 6 && hi - lo > 1; i++) {
    const mid = Math.floor((lo + hi) / 2), c = await createdAt(mid);
    if (c && c < '2017-01-01') lo = mid; else hi = mid;   // sem dado = trata como "depois" (aproximação)
  }
  await setMeta(db, 'lo', lo); await setMeta(db, 'hi', hi);
  if (hi - lo <= 1) { await setMeta(db, 'cutoff', lo); return { cutoff: lo }; }
  return { cutoff: null, progress: `${lo}..${hi}` };
}

// ---------- OG Score (critérios próprios, não oficiais) ----------
function score(a) {
  const year = a.createdAt ? +a.createdAt.slice(0, 4) : null, n = a.username.length;
  const b = {};
  b['Antiguidade'] = { max: 35, points: year ? Math.max(5, 35 - (year - 2006) * 3) : 0, note: year ? 'ano ' + year : 'sem data' };
  let u = n <= 3 ? 30 : n === 4 ? 26 : n === 5 ? 22 : n === 6 ? 17 : n === 7 ? 12 : n === 8 ? 8 : 3;
  if (/[^a-z]/i.test(a.username)) u = Math.max(0, u - 5);
  b['Username'] = { max: 30, points: u, note: n + ' caracteres' };
  b['Limiteds'] = { max: 15, points: a.limitedCount == null ? 0 : Math.min(15, Math.round(a.limitedCount * 1.5)), note: a.limitedCount == null ? 'sem dado' : a.limitedCount + ' itens' };
  b['RAP'] = { max: 20, points: a.rap == null ? 0 : Math.min(20, Math.round(Math.log10(a.rap + 1) * 4)), note: a.rap == null ? 'sem dado' : '' };
  const total = Object.values(b).reduce((s, x) => s + x.points, 0);
  const tags = [];
  if (n <= 4) tags.push('Very Short Username');
  if (/^[a-z]+$/i.test(a.username) && n <= 6) tags.push('Simple Username');
  if (year && year <= 2008) tags.push('OG Username');
  if (n <= 3) tags.push('Rare Username');
  if ((a.limitedCount || 0) >= 10) tags.push('Limited Collector');
  return { total, b, tags };
}

// ---------- enriquecimento de uma conta ----------
async function enrich(db, id) {
  const row = await db.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first();
  if (row?.enriched && Date.now() - row.updated < CACHE_MS) return toAcc(row);
  const u = await rj(`https://users.roblox.com/v1/users/${id}`);
  if (!u.ok) throw new E(502, 'Perfil indisponível (HTTP ' + u.status + ')');
  const safe = async (p) => { try { const r = await p; return r.ok ? r.data : null; } catch (e) { if (e.status === 429) throw e; return null; } };
  const [fo, fg, av, inv, rl] = await Promise.all([
    safe(rj(`https://friends.roblox.com/v1/users/${id}/followers/count`)),
    safe(rj(`https://friends.roblox.com/v1/users/${id}/followings/count`)),
    safe(rj(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${id}&size=150x150&format=Png`)),
    safe(rj(`https://inventory.roblox.com/v1/users/${id}/assets/collectibles?limit=100`)),
    safe(rj(`https://api.rolimons.com/players/v1/playerinfo/${id}`)),
  ]);
  const notes = [];
  const items = inv?.data ?? null;
  let rap = null, value = null;
  if (rl && typeof rl.rap === 'number') { rap = rl.rap; if (typeof rl.value === 'number') value = rl.value; }
  else if (items) { rap = items.reduce((s, i) => s + (i.recentAveragePrice || 0), 0); notes.push('RAP somado do inventário do Roblox (Rolimon\'s sem dados).'); }
  if (!items) notes.push('Inventário privado ou indisponível.'); else if (items.length >= 100) notes.push('Inventário lido só na 1ª página (100 itens).');
  if (!rl) notes.push("Rolimon's sem resposta para esta conta.");
  const a = { id, username: u.data.name, displayName: u.data.displayName, createdAt: u.data.created, description: u.data.description || '',
    followers: fo?.count ?? null, following: fg?.count ?? null, avatarUrl: av?.data?.[0]?.imageUrl ?? null, rap, value, limitedCount: items ? items.length : null };
  const s = score(a);
  await db.prepare(`INSERT OR REPLACE INTO accounts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`).bind(id, a.username, a.displayName, a.createdAt, a.description,
    a.followers, a.following, a.avatarUrl, a.rap, a.value, a.limitedCount, s.total, JSON.stringify(s.tags), JSON.stringify(s.b), notes.join(' '), Date.now()).run();
  return toAcc(await db.prepare('SELECT * FROM accounts WHERE id=?').bind(id).first());
}
function toAcc(r) {
  return { id: r.id, username: r.username, displayName: r.display_name, createdAt: r.created_at, description: r.description, summary: null,
    followers: r.followers, following: r.following, avatarUrl: r.avatar_url, rap: r.rap, value: r.value, limitedCount: r.limited_count,
    ogScore: r.og_score, tags: JSON.parse(r.tags || '[]'), scoreBreakdown: JSON.parse(r.breakdown || 'null'), dataNotes: r.notes,
    approved: !!r.created_at && r.created_at < '2017-01-01' };
}

// ---------- rotas ----------
export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, db = env.DB;
    if (!p.startsWith('/api/')) return new Response('Not found', { status: 404 });
    try {
      await init(db);
      if (p === '/api/status') {
        const [rb, rl] = await Promise.all([rj('https://users.roblox.com/v1/users/1').catch(e => ({ ok: false, status: e.status })),
          rj('https://api.rolimons.com/players/v1/playerinfo/1').catch(e => ({ ok: false, status: e.status }))]);
        const c = await cutoffStep(db).catch(() => ({ cutoff: null }));
        const st = (r) => r.ok ? { ok: true } : { ok: false, reason: 'HTTP ' + r.status };
        return json({ roblox: st(rb), rolimons: st(rl), cutoffId: c.cutoff, cutoffProgress: c.progress });
      }
      if (p === '/api/step' && req.method === 'POST') {
        const { count = 100 } = await req.json().catch(() => ({}));
        const cutoff = +(await getMeta(db, 'cutoff') || 0);
        if (!cutoff) throw new E(409, 'Corte de 2016 ainda não calculado.');
        const from = +(await getMeta(db, 'cursor') || 1), to = Math.min(from + Math.min(count, 100) - 1, cutoff);
        if (from > cutoff) return json({ scanned: 0, existing: 0, pending: [], done: true });
        const ids = []; for (let i = from; i <= to; i++) ids.push(i);
        const r = await rj('https://users.roblox.com/v1/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userIds: ids, excludeBannedUsers: true }) });
        if (!r.ok) throw new E(502, 'Roblox respondeu HTTP ' + r.status);
        const found = r.data.data || [], keep = found.filter(x => x.name.length <= KEEP_MAX_LEN);
        for (const x of keep) await db.prepare('INSERT OR IGNORE INTO accounts(id,username,display_name) VALUES(?,?,?)').bind(x.id, x.name, x.displayName).run();
        await setMeta(db, 'cursor', to + 1);
        return json({ scanned: ids.length, existing: found.length, pending: keep.map(x => x.id), cursor: to + 1, done: to >= cutoff });
      }
      let m;
      if ((m = p.match(/^\/api\/enrich\/(\d+)$/)) && req.method === 'POST') return json(await enrich(db, +m[1]));
      if ((m = p.match(/^\/api\/accounts\/(\d+)$/))) {
        const r = await db.prepare('SELECT * FROM accounts WHERE id=?').bind(+m[1]).first();
        return r ? json(toAcc(r)) : json({ error: 'Conta não encontrada' }, 404);
      }
      if (p === '/api/accounts') {
        const q = url.searchParams, w = ['enriched=1'], args = [];
        const num = (k, d) => Number.isFinite(+q.get(k)) && q.get(k) !== null && q.get(k) !== '' ? +q.get(k) : d;
        w.push(`CAST(substr(created_at,1,4) AS INT) BETWEEN ? AND ?`); args.push(num('minYear', 2006), num('maxYear', 2016));
        if (num('minRap', 0) > 0) { w.push('rap>=?'); args.push(num('minRap', 0)); }
        if (num('minScore', 0) > 0) { w.push('og_score>=?'); args.push(num('minScore', 0)); }
        if (q.get('onlyLimiteds')) w.push('limited_count>0');
        const len = num('len', 0); if (len === 99) w.push('length(username)>=9'); else if (len) { w.push('length(username)<=?'); args.push(len); }
        const order = { oldest: 'created_at ASC', rap: 'rap DESC', score: 'og_score DESC', shortest: 'length(username) ASC' }[q.get('sort')] || 'created_at ASC';
        const size = Math.min(num('pageSize', 24), 50), off = (Math.max(1, num('page', 1)) - 1) * size, where = w.join(' AND ');
        const tot = await db.prepare(`SELECT COUNT(*) c FROM accounts WHERE ${where}`).bind(...args).first();
        const rows = await db.prepare(`SELECT * FROM accounts WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).bind(...args, size, off).all();
        return json({ total: tot.c, items: rows.results.map(toAcc) });
      }
      return json({ error: 'Rota inexistente' }, 404);
    } catch (e) { return json({ error: e.message || 'erro interno' }, e.status || 500); }
  },
};
