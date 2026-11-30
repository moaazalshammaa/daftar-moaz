// تشغيل التطبيق على Node (Docker / Dokploy) بدل Cloudflare Workers.
// نفس كود src/worker.js بدون تعديل: هالملف بيأمّن له env.DB (SQLite بدل D1) و env.ASSETS (ملفات public).
//
// متغيرات البيئة:
//   ADMIN_PASSWORD  كلمة سر المدير (إجباري)
//   PORT            افتراضي 3000
//   DATA_DIR        مكان قاعدة البيانات، افتراضي /data  (لازم يكون volume دائم)
//   SEED_FILE       ملف SQL يُستورد مرة وحدة إذا القاعدة فاضية، افتراضي $DATA_DIR/seed.sql
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
const MIGRATIONS = join(ROOT, 'migrations');
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const SEED_FILE = process.env.SEED_FILE || join(DATA_DIR, 'seed.sql');

// Cloudflare عنده crypto.subtle.timingSafeEqual، Node لأ
if (!crypto.subtle.timingSafeEqual) {
  crypto.subtle.timingSafeEqual = (a, b) => {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
}

// ===== قاعدة البيانات: SQLite بنفس واجهة D1 =====
mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(join(DATA_DIR, 'ejad.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');

const tableCount = () => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get().n;
if (tableCount() === 0 && existsSync(SEED_FILE)) {
  // نسخة من `wrangler d1 export`؛ فيها d1_migrations كمان
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(readFileSync(SEED_FILE, 'utf8'));
  console.log(`seed: imported ${SEED_FILE}`);
}
db.exec('PRAGMA foreign_keys = ON;');
db.exec(`CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
const applied = new Set(db.prepare('SELECT name FROM d1_migrations').all().map((r) => r.name));
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
  if (applied.has(f)) continue;
  db.exec('BEGIN');
  try {
    db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
    db.exec('COMMIT');
    console.log(`migration: ${f}`);
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

const arg = (v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.sql, args.map(arg)); }
  _first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  _all() { return { results: db.prepare(this.sql).all(...this.args), success: true, meta: {} }; }
  _run() {
    const r = db.prepare(this.sql).run(...this.args);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  _exec() { return /^\s*(select|with|pragma)\b/i.test(this.sql) || /\breturning\b/i.test(this.sql) ? this._all() : this._run(); }
  async first(col) { const row = this._first(); return col ? (row ? row[col] : null) : row; }
  async all() { return this._all(); }
  async run() { return this._run(); }
  async raw() { return db.prepare(this.sql).all(...this.args).map((r) => Object.values(r)); }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(stmts) {
    db.exec('BEGIN');
    try { const out = stmts.map((s) => s._exec()); db.exec('COMMIT'); return out; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  },
  async exec(sql) { db.exec(sql); return { count: 0, duration: 0 }; },
};

// ===== الملفات الثابتة بنفس سلوك Cloudflare Assets =====
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
const ASSETS = {
  async fetch(req) {
    const url = new URL(req.url);
    let path;
    try { path = decodeURIComponent(url.pathname); } catch { return new Response('Bad Request', { status: 400 }); }
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, '');
    const abs = join(PUBLIC, rel);
    if (!abs.startsWith(PUBLIC)) return new Response('Not Found', { status: 404 });
    if (rel.endsWith('.html') && isFile(abs)) {
      const clean = rel === '/index.html' ? '/' : rel.slice(0, -5);
      return new Response(null, { status: 307, headers: { location: clean + url.search } });
    }
    let file = null;
    if (rel.endsWith('/') && isFile(join(abs, 'index.html'))) file = join(abs, 'index.html');
    else if (isFile(abs)) file = abs;
    else if (isFile(abs + '.html')) file = abs + '.html';
    if (!file) return new Response('Not Found', { status: 404 });
    const type = TYPES[extname(file)] || 'application/octet-stream';
    // html/css/js دايماً بيتأكد من الخادم، مشان التحديثات توصل فوراً وما تعلق بكاش Cloudflare
    const cache = /^text\/(html|css|javascript)/.test(type) ? 'no-cache' : 'public, max-age=3600';
    return new Response(await readFile(file), { headers: { 'content-type': type, 'cache-control': cache } });
  },
};

const env = { ...process.env, DB, ASSETS };
if (!env.ADMIN_PASSWORD) console.warn('warning: ADMIN_PASSWORD is not set — admin login is disabled');
const worker = (await import('../src/worker.js')).default;

// ===== خادم HTTP =====
http.createServer(async (req, res) => {
  try {
    const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    if (!headers.has('cf-connecting-ip')) {
      headers.set('cf-connecting-ip', (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'local');
    }
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      body = Buffer.concat(chunks);
    }
    const r = await worker.fetch(new Request(`${proto}://${host}${req.url}`, { method: req.method, headers, body }), env, { waitUntil() {}, passThroughOnException() {} });
    const out = {};
    r.headers.forEach((v, k) => { if (k !== 'set-cookie') out[k] = v; });
    const cookies = r.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(r.status, out);
    res.end(req.method === 'HEAD' || !r.body ? undefined : Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Internal Server Error');
  }
}).listen(PORT, () => console.log(`ejad-mini-market listening on :${PORT}`));
