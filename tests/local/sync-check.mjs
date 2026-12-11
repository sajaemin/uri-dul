// Checks web/backend.js record syncing against a stand-in server (no network): the first load gets everything,
// coming back to the app gets only what changed (including deletes and letters that opened), the copy on the phone
// opens read-only when the server can't be reached, and read-only refuses writes.
// Usage: node tests/local/sync-check.mjs   (needs fake-indexeddb next to playwright)
import 'fake-indexeddb/auto';
import fs from 'fs';
import vm from 'vm';

let clock = Date.parse('2026-12-11T00:00:00Z');
const ts = () => new Date(clock += 1000).toISOString();
const CID = 'c1';
const T = { docs: [], doc_deletes: [] };
const put = (coll, id, data) => { const r = T.docs.find(x => x.coll === coll && x.id === id); if (r) { r.data = data; r.updated_at = ts(); } else T.docs.push({ couple_id: CID, coll, id, data, updated_at: ts() }); };
const del = (coll, id) => { T.docs = T.docs.filter(x => !(x.coll === coll && x.id === id)); T.doc_deletes.push({ couple_id: CID, coll, id, deleted_at: ts() }); };
let fetched = 0, down = false, rt = null;

function query(table) {
  const f = [], q = { cols: null, lim: null, rng: null };
  const b = {
    select(c) { q.cols = c.split(','); return b; },
    eq(k, v) { f.push(r => r[k] === v); return b; },
    gt(k, v) { f.push(r => r[k] > v); return b; },
    limit(n) { q.lim = n; return b; },
    range(a, z) { q.rng = [a, z]; return b; },
    upsert(row) { put(row.coll, row.id, row.data); return Promise.resolve({ error: null }); },
    delete() { return { match: m => { del(m.coll, m.id); return Promise.resolve({ error: null }); } }; },
    then(ok) {
      if (down) return ok({ data: null, error: { message: 'Service restricted' } });
      let rows = T[table].filter(r => f.every(fn => fn(r)));
      if (q.rng) rows = rows.slice(q.rng[0], q.rng[1] + 1);
      if (q.lim) rows = rows.slice(0, q.lim);
      fetched += rows.length;
      return ok({ data: rows.map(r => Object.fromEntries(q.cols.map(c => [c, r[c]]))), error: null });
    },
  };
  return b;
}
const sb = {
  auth: { getSession: async () => ({ data: { session: { user: { id: 'u1' } } } }) },
  rpc: async name => (down ? { data: null, error: { message: 'Service restricted' } } : { data: name === 'my_info' ? { couple_id: CID, role: 'me' } : null, error: null }),
  from: query,
  channel: () => ({ on(_e, _f, cb) { rt = cb; return this; }, subscribe() { return this; } }),
  storage: { from: () => ({}) },
};
const listeners = {};
const document = { visibilityState: 'visible', addEventListener: (e, f) => (listeners[e] = listeners[e] || []).push(f) };
const emit = e => (listeners[e] || []).forEach(f => f());
const window = { UD_CONFIG: { url: 'https://x', key: 'k' }, supabase: { createClient: () => sb }, addEventListener: () => {} };
const ctx = vm.createContext({ window, document, indexedDB, setTimeout, clearTimeout, console, Date, JSON, Map, Set, Promise, URL: globalThis.URL, navigator: {}, File: class {} });
vm.runInContext(fs.readFileSync(new URL('../../web/backend.js', import.meta.url), 'utf8'), ctx);
const UDB = window.UDB;
const wait = ms => new Promise(r => setTimeout(r, ms));
let bad = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) bad++; };
const keys = db => new Promise(r => { const out = {}; let n = 0; for (const c of ['notes', 'letters']) db.collection(c).onSnapshot(s => { out[c] = s.docs.map(d => d.id + '=' + JSON.stringify(d.data())).sort(); if (++n === 2) r(out); }); });

for (let i = 0; i < 50; i++) { clock += 600000; put('notes', 'n' + i, { t: 'note ' + i }); } // written over days
put('letters', 'l1', { from: 'partner', openAt: '2027-01-01' });
const info = await UDB.start();
let o = UDB.open(info); await o.db.ready;
ok(fetched === 51, `first open loads everything (${fetched} records)`);
let k = await keys(o.db); ok(k.notes.length === 50 && k.letters.length === 1, 'everything is there');

clock += 600000; // ten minutes later
// while away: one changed, one deleted, one added, one deleted and made again
put('notes', 'n1', { t: 'changed' }); del('notes', 'n2'); put('notes', 'n99', { t: 'new' }); del('notes', 'n3'); put('notes', 'n3', { t: 'again' });
fetched = 0; emit('visibilitychange'); await wait(60);
k = await keys(o.db);
ok(fetched <= 4 + 1 + 6, `coming back downloads only the changes (${fetched} rows instead of 51)`);
ok(k.notes.includes('n1={"t":"changed"}') && !k.notes.some(x => x.startsWith('n2=')) && k.notes.includes('n99={"t":"new"}') && k.notes.includes('n3={"t":"again"}'), 'changed, deleted, added and re-made records are right');

// a live change (realtime) moves "since" too, then the copy is saved when the app goes to the background
put('notes', 'n4', { t: 'live' }); rt({ eventType: 'UPDATE', new: T.docs.find(x => x.id === 'n4') });
document.visibilityState = 'hidden'; emit('visibilitychange'); await wait(60); document.visibilityState = 'visible';

// the server is down: the copy opens read-only, with everything as last seen, and refuses writes
down = true;
let threw = null; try { await UDB.start(); } catch (e) { threw = e; }
ok(!!threw, 'start fails while the server is down');
const copy = await UDB.copyInfo(CID); ok(copy && copy.n === 51, `the copy on the phone has ${copy && copy.n} records`);
const ro = UDB.open(info, { offline: true }); await ro.db.ready;
k = await keys(ro.db); ok(k.notes.includes('n4={"t":"live"}') && k.notes.includes('n99={"t":"new"}') && k.notes.length === 50, 'read-only shows the last copy');
let refused = null; try { await ro.db.doc('notes/x').set({ t: 1 }); } catch (e) { refused = e.code; }
ok(refused === 'offline', 'read-only refuses writes');

// back up: a fresh open shows the copy at once and catches up in the background (only the changes)
// opening normally while the server is still slow/down shows the copy at once (it doesn't wait for the server)
o = UDB.open(info); await o.db.ready;
k = await keys(o.db); ok(k.notes.length === 50, 'opening with a copy shows it without waiting for the server');
clock += 600000; down = false; put('notes', 'n5', { t: 'after' }); fetched = 0;
o = UDB.open(info); await o.db.ready;
await wait(60);
k = await keys(o.db); ok(k.notes.includes('n5={"t":"after"}'), 'then catches up');
ok(fetched <= 10, `catching up (with a two-minute overlap) downloaded ${fetched} rows`);
console.log(bad ? `${bad} problem(s)` : 'sync check passed');
process.exit(bad ? 1 : 0);
