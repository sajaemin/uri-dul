// 우리 둘 — Supabase backend for the installable app.
// Exposes window.UDB with the same small surface the page already uses (db, assets, downloads),
// plus couple pairing and push subscription helpers.
(() => {
  const C = window.UD_CONFIG || {};
  const UDB = {available: !!(C.url && C.key && window.supabase)};
  window.UDB = UDB;
  if (!UDB.available) return;
  let sb = null;
  const err = (e, code) => Object.assign(new Error((e && e.message) || String(e)), {code: code || (e && e.code) || 'unavailable'});
  const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  UDB.start = async () => {
    sb = window.supabase.createClient(C.url, C.key, {auth: {persistSession: true, autoRefreshToken: true, storageKey: 'ud-auth', detectSessionInUrl: false}});
    let {data: {session}} = await sb.auth.getSession();
    if (!session) {
      const r = await sb.auth.signInAnonymously();
      if (r.error) throw err(r.error, /anonymous/i.test(r.error.message) ? 'anon_disabled' : 'auth');
      session = r.data.session;
    }
    UDB.uid = session.user.id;
    return UDB.info();
  };
  const rpc = async (name, args) => {
    const {data, error} = await sb.rpc(name, args || {});
    if (error) {
      const m = error.message || '';
      throw err(error, ['code_not_found', 'couple_full', 'bad_recovery', 'no_couple', 'rejoin_busy', 'no_request', 'bad_slot'].find(k => m.includes(k)) || 'unavailable');
    }
    return data;
  };
  UDB.info = () => rpc('my_info');
  UDB.create = () => rpc('create_couple');
  UDB.join = code => rpc('join_couple', {p_code: code});
  UDB.recover = (code, rc) => rpc('recover_couple', {p_code: code, p_rc: rc});
  // back in with only the invite code: ask, wait for the other person to allow it
  UDB.rejoinNames = code => rpc('rejoin_names', {p_code: code});
  UDB.requestRejoin = (code, slot) => rpc('request_rejoin', {p_code: code, p_slot: slot});
  UDB.rejoinStatus = code => rpc('rejoin_status', {p_code: code});
  UDB.cancelRejoin = code => rpc('cancel_rejoin', {p_code: code});
  UDB.answerRejoin = ok => rpc('answer_rejoin', {p_ok: !!ok});
  UDB.savePush = sub => rpc('save_push', {p_sub: sub});
  UDB.dropPush = endpoint => rpc('drop_push', {p_endpoint: endpoint});
  UDB.widgetToken = reset => rpc('widget_token', {p_reset: !!reset});
  UDB.widgetUrl = t => C.url + '/functions/v1/widget?t=' + encodeURIComponent(t);
  UDB.vapid = async () => {
    const r = await fetch(C.url + '/functions/v1/config', {headers: {apikey: C.key}});
    const j = await r.json();
    if (!j.vapidPublicKey) throw err('push is not set up yet', 'no_vapid');
    return j.vapidPublicKey;
  };
  UDB.watchCouple = (cid, cb) => {
    sb.channel('couple-' + cid).on('postgres_changes', {event: '*', schema: 'public', table: 'couples', filter: 'id=eq.' + cid}, cb).subscribe();
  };

  // ---------- documents: a tiny Firestore-like store over one "docs" table ----------
  function deepMerge(a, b) {
    const out = {...a};
    for (const k of Object.keys(b)) {
      const v = b[k];
      out[k] = v && typeof v === 'object' && !Array.isArray(v) && a && typeof a[k] === 'object' && a[k] && !Array.isArray(a[k]) ? deepMerge(a[k], v) : v;
    }
    return out;
  }
  // ---------- a copy of the records on the phone (IndexedDB): quick start, and something to look at offline ----------
  const idb = (() => {
    let dbp = null;
    const open = () => dbp || (dbp = new Promise((ok, no) => { try { const r = indexedDB.open('uridul', 1); r.onupgradeneeded = () => r.result.createObjectStore('copy'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); } catch (e) { no(e); } }));
    const run = (mode, f) => open().then(d => new Promise((ok, no) => { const t = d.transaction('copy', mode), st = t.objectStore('copy'), r = f(st); t.oncomplete = () => ok(r && r.result); t.onerror = () => no(t.error); }));
    return {get: k => run('readonly', st => st.get(k)).catch(() => null), put: (k, v) => run('readwrite', st => st.put(v, k)).catch(() => {}), del: k => run('readwrite', st => st.delete(k)).catch(() => {})};
  })();
  UDB.copyInfo = cid => idb.get('c:' + cid).then(v => v ? {savedAt: v.syncedAt || 0, n: (v.docs || []).length} : null);

  function makeDB(cid, opts) {
    const offline = !!(opts && opts.offline);
    const cache = new Map();
    const listeners = new Set();
    const key = (c, i) => c + '/' + i;
    const meta = {fromCache: false, hasPendingWrites: false};
    const snapDoc = (c, i) => { const d = cache.get(key(c, i)); return {id: i, exists: !!d, data: () => d, metadata: meta}; };
    const snapColl = c => {
      const docs = [];
      for (const [k, d] of cache) if (k.startsWith(c + '/')) docs.push({id: k.slice(c.length + 1), exists: true, data: () => d, metadata: meta});
      return {docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: meta};
    };
    const fire = c => { for (const l of listeners) if (l.coll === c) l.kind === 'doc' ? l.cb(snapDoc(c, l.id)) : l.cb(l.q(snapColl(c))); };
    const fireAll = () => { for (const l of listeners) l.kind === 'doc' ? l.cb(snapDoc(l.coll, l.id)) : l.cb(l.q(snapColl(l.coll))); };

    // since: the newest change this phone has seen (server time); only newer changes are downloaded
    let since = null, delSince = null, syncedAt = 0, saveT = null;
    const later = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
    const saveCopy = () => idb.put('c:' + cid, {v: 1, docs: [...cache], since, delSince, syncedAt});
    const saveSoon = () => { if (offline) return; clearTimeout(saveT); saveT = setTimeout(saveCopy, 2500); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && saveT) { clearTimeout(saveT); saveT = null; saveCopy(); } });

    async function loadAll() {
      const next = new Map(); let max = null;
      for (let from = 0; ; from += 1000) {
        const {data, error} = await sb.from('docs').select('coll,id,data,updated_at').eq('couple_id', cid).range(from, from + 999);
        if (error) throw err(error);
        data.forEach(r => { next.set(key(r.coll, r.id), r.data); max = later(max, r.updated_at); });
        if (data.length < 1000) break;
      }
      cache.clear(); for (const [k, v] of next) cache.set(k, v);
      since = max; delSince = max; syncedAt = Date.now();
      fireAll(); saveSoon();
    }
    // a couple of minutes of overlap so a change saved at the same moment is never missed
    const back = t => new Date(Date.parse(t) - 120000).toISOString();
    async function loadChanges() {
      const [ch, dl, lt] = await Promise.all([
        sb.from('docs').select('coll,id,data,updated_at').eq('couple_id', cid).gt('updated_at', back(since)).limit(5000),
        sb.from('doc_deletes').select('coll,id,deleted_at').eq('couple_id', cid).gt('deleted_at', back(delSince || since)).limit(5000),
        // letters are re-read every time: a sealed one becomes visible on its day without being changed
        sb.from('docs').select('coll,id,data,updated_at').eq('couple_id', cid).eq('coll', 'letters'),
      ]);
      for (const r of [ch, dl, lt]) if (r.error) throw err(r.error);
      if (ch.data.length >= 5000) return loadAll();
      const touched = new Set(), fresh = new Map();
      for (const r of [...ch.data, ...lt.data]) {
        const k = key(r.coll, r.id);
        if (JSON.stringify(cache.get(k)) !== JSON.stringify(r.data)) { cache.set(k, r.data); touched.add(r.coll); }
        fresh.set(k, r.updated_at); since = later(since, r.updated_at);
      }
      for (const r of dl.data) {
        const k = key(r.coll, r.id);
        delSince = later(delSince, r.deleted_at);
        if (fresh.has(k) && fresh.get(k) > r.deleted_at) continue; // made again after it was deleted
        if (cache.delete(k)) touched.add(r.coll);
      }
      syncedAt = Date.now();
      for (const c of touched) fire(c);
      saveSoon();
    }
    // a phone away for more than a month reloads everything (the deleted list only goes back 40 days)
    const sync = () => (!since || Date.now() - syncedAt > 30 * 864e5 ? loadAll() : loadChanges());

    const ready = (async () => {
      const saved = await idb.get('c:' + cid);
      if (saved && saved.v === 1 && Array.isArray(saved.docs)) {
        for (const [k, v] of saved.docs) cache.set(k, v);
        since = saved.since || null; delSince = saved.delSince || null; syncedAt = saved.syncedAt || 0;
        UDB.copySavedAt = syncedAt;
      }
      if (offline) { if (!saved) throw err('no copy on this phone', 'offline'); return; }
      if (saved && since) { sync().catch(() => {}); return; } // show the copy right away, catch up in the background
      await loadAll();
    })();

    if (!offline) {
      sb.channel('docs-' + cid).on('postgres_changes', {event: '*', schema: 'public', table: 'docs', filter: 'couple_id=eq.' + cid}, p => {
        if (p.eventType === 'DELETE') {
          const o = p.old || {};
          if (o.couple_id && o.couple_id !== cid) return;
          if (o.coll) { cache.delete(key(o.coll, o.id)); fire(o.coll); saveSoon(); }
        } else if (p.new && p.new.coll) {
          cache.set(key(p.new.coll, p.new.id), p.new.data); fire(p.new.coll);
          if (p.new.updated_at) since = later(since, p.new.updated_at);
          saveSoon();
        }
      }).subscribe();
      // back in front: only what changed while away (at most once every 20 seconds)
      let lastSync = 0;
      const resync = () => { if (document.visibilityState !== 'visible' || Date.now() - lastSync < 20000) return; lastSync = Date.now(); ready.then(sync).catch(() => {}); };
      document.addEventListener('visibilitychange', resync);
      window.addEventListener('online', resync);
    }

    const write = async (c, i, data) => {
      if (offline) throw err('read only', 'offline');
      cache.set(key(c, i), data); fire(c); saveSoon();
      const {error} = await sb.from('docs').upsert({couple_id: cid, coll: c, id: i, data, by_user: UDB.uid});
      if (error) throw err(error, /quota|limit/i.test(error.message) ? 'quota_exceeded' : 'unavailable');
    };
    const docRef = path => {
      const [c, i] = path.split('/');
      return {
        id: i, path,
        get: async () => { await ready; return snapDoc(c, i); },
        set: data => write(c, i, data),
        update: async patch => { await ready; const cur = cache.get(key(c, i)); if (!cur) throw err('missing document', 'invalid_argument'); return write(c, i, deepMerge(cur, patch)); },
        delete: async () => {
          if (offline) throw err('read only', 'offline');
          cache.delete(key(c, i)); fire(c); saveSoon();
          const {error} = await sb.from('docs').delete().match({couple_id: cid, coll: c, id: i});
          if (error) throw err(error);
        },
        onSnapshot: (cb, onErr) => {
          const l = {kind: 'doc', coll: c, id: i, cb};
          listeners.add(l);
          ready.then(() => cb(snapDoc(c, i)), e => onErr && onErr(err(e)));
          return () => listeners.delete(l);
        },
      };
    };
    const collRef = (c, ord, lim) => {
      const q = s => {
        let docs = s.docs;
        if (ord) { const [f, dir] = ord; docs = [...docs].sort((a, b) => { const x = a.data()[f], y = b.data()[f]; return (x > y ? 1 : x < y ? -1 : 0) * (dir === 'desc' ? -1 : 1); }); }
        if (lim) docs = docs.slice(0, lim);
        return {...s, docs, size: docs.length, empty: !docs.length};
      };
      return {
        path: c,
        orderBy: (f, dir) => collRef(c, [f, dir || 'asc'], lim),
        limit: n => collRef(c, ord, n),
        doc: id => docRef(c + '/' + (id || rid())),
        add: async data => { const r = docRef(c + '/' + rid()); await r.set(data); return r; },
        get: async () => { await ready; return q(snapColl(c)); },
        onSnapshot: (cb, onErr) => {
          const l = {kind: 'coll', coll: c, cb, q};
          listeners.add(l);
          ready.then(() => cb(q(snapColl(c))), e => onErr && onErr(err(e)));
          return () => listeners.delete(l);
        },
      };
    };
    return {doc: docRef, collection: c => collRef(c), ready};
  }

  // ---------- photos: private bucket, one folder per couple ----------
  function makeAssets(cid) {
    const extOf = t => ({'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif'})[t] || 'jpg';
    return {
      upload: async blob => {
        const type = blob.type || 'image/jpeg';
        const path = `${cid}/${rid()}.${extOf(type)}`;
        const up = await sb.storage.from('photos').upload(path, blob, {contentType: type, upsert: false, cacheControl: '31536000'}); // files never change: let phones keep them
        if (up.error) throw err(up.error, /exceed|size/i.test(up.error.message) ? 'quota_exceeded' : 'unavailable');
        const s = await sb.storage.from('photos').createSignedUrl(path, 315360000);
        if (s.error) throw err(s.error);
        return {id: path, url: s.data.signedUrl, contentType: type, sizeBytes: blob.size};
      },
      delete: async id => { await sb.storage.from('photos').remove([id]); },
    };
  }

  // ---------- saving files to the phone: the share sheet ("이미지 저장"), or a normal download ----------
  const shareFiles = async files => {
    if (navigator.canShare && navigator.canShare({files})) {
      try { await navigator.share({files}); return {status: 'saved'}; }
      catch (e) {
        if (e && e.name === 'AbortError') throw err('declined', 'declined');
        if (e && e.name === 'NotAllowedError') throw err('needs a fresh tap', 'need_tap');
        throw err(e);
      }
    }
    for (const f of files) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f); a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }
    return {status: 'saved'};
  };
  const mime = n => ({png: 'image/png', webp: 'image/webp', gif: 'image/gif'})[n.split('.').pop()] || 'image/jpeg';
  const toFile = ({filename, data}) => new File([data], filename, {type: data.type || mime(filename)});
  const makeDL = () => ({save: r => shareFiles([toFile(r)]), saveMany: rs => shareFiles(rs.map(toFile))});

  UDB.open = (info, opts) => ({db: makeDB(info.couple_id, opts), assets: makeAssets(info.couple_id), dl: makeDL()});
  UDB.forgetCopy = cid => idb.del('c:' + cid);
})();
