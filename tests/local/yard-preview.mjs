// Screenshots a busy yard before and after '자동 정리' (mock backend). Usage: node tests/local/yard-preview.mjs outDir [keys...]
import { chromium, devices } from 'playwright';
import http from 'http';
import fs from 'fs';
import path from 'path';

const root = path.resolve(new URL('../../web', import.meta.url).pathname);
const mock = fs.readFileSync(new URL('./mock-backend.js', import.meta.url));
const out = process.argv[2] || '/tmp/yard'; fs.mkdirSync(out, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png' };
const srv = http.createServer((q, r) => {
  const u = decodeURIComponent(new URL(q.url, 'http://x').pathname);
  if (u.endsWith('/backend.js')) { r.writeHead(200, { 'content-type': 'text/javascript' }); return r.end(mock); }
  if (u.endsWith('/config.js')) { r.writeHead(200, { 'content-type': 'text/javascript' }); return r.end("window.UD_CONFIG = {url: 'https://example.supabase.co', key: 'x'};"); }
  const f = path.join(root, u === '/' ? 'index.html' : u);
  if (!f.startsWith(root) || !fs.existsSync(f)) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' }); r.end(fs.readFileSync(f));
}).listen(8792);
const keys = process.argv.slice(3).length ? process.argv.slice(3) : ['house', 'tree', 'swing', 'slide', 'fountain', 'bench', 'tulip', 'daisy', 'rose', 'sunf', 'dog', 'cat', 'bunny', 'cloud', 'sun', 'balloon', 'ball', 'pond', 'lamp', 'cherrytree', 'cafe', 'koala', 'mush', 'bush', 'kite', 'hotair'];
let r = 7; const rnd = () => (r = (r * 9301 + 49297) % 233280) / 233280;
const docs = {
  'couple/main': { autoAnniv: true, me: { name: '재민', birthday: '1997-05-21' }, partner: { name: '은지', birthday: '1998-11-28' }, start: '2025-03-14' },
};
if (process.env.THEME) { docs['yardcfg/main'] = { theme: process.env.THEME }; docs['yard/theme'] = { k: 'th_' + process.env.THEME, e: '🌸', name: 'theme', price: 0, cat: 'theme', by: 'me', at: 1 }; }
keys.forEach((k, i) => { docs[`yard/t${i}`] = { k, e: '🌷', name: k, price: 1, cat: '', placed: true, x: Math.round(8 + rnd() * 84), y: Math.round(26 + rnd() * 70), by: 'me', at: 1764000000000 + i }; });
const b = await chromium.launch();
const ctx = await b.newContext({ ...devices['iPhone 13'], locale: 'ko-KR', timezoneId: 'Asia/Seoul' });
if (process.env.HOUR) await ctx.addInitScript(h => { const real = Date.now.bind(Date); const now = real(), d = new Date(now + 9 * 3600e3); d.setUTCHours(+h, 10, 0, 0); const off = d.getTime() - 9 * 3600e3 - now; Date.now = () => real() + off; }, process.env.HOUR);
await ctx.addInitScript(s => { Object.defineProperty(navigator, 'standalone', { get: () => true }); localStorage.setItem('mock-udb', JSON.stringify({ docs: s, info: { couple_id: 'c1', code: 'K7QM2D', role: 'me', rc: 'RCAB12CD', partner_joined: true } })); localStorage.setItem('ud-tab', 'grow'); }, docs);
const p = await ctx.newPage(); p.on('pageerror', e => console.log('error', e.message));
await p.goto('http://127.0.0.1:8792/#grow'); await p.waitForTimeout(1500);
const yard = p.locator('.yard.big');
const shotY = async f => { await p.evaluate(() => { const y = document.querySelector('.yard.big'); window.scrollTo(0, y.getBoundingClientRect().top + window.scrollY - 120); }); await p.waitForTimeout(300); await yard.screenshot({ path: path.join(out, f) }); };
await shotY('before.png'); //({ path: path.join(out, 'before.png') });
await p.click('[data-act=yedit]'); await p.click('[data-act=y-tidy]'); await p.click('.yedit-bar [data-act=yedit]').catch(() => p.click('[data-act=yedit]')); await p.waitForTimeout(1200);
console.log('sun shown', await p.locator('.yard.big .yi[title="해"]').count(), 'edit?', await p.locator('.yard.edit').count(), 'tod', await p.evaluate(() => document.querySelector('.yard.big').className));
await shotY('after.png');
await b.close(); srv.close();
console.log('wrote', out);
