// Where did the data go? Reads the project's request logs (the last day) and usage counts (the last week)
// and prints only totals: no addresses, no file names, no keys (the repository's Actions logs are public).
import { api, findProject, refOf, sql } from './sb.mjs';
import crypto from 'node:crypto';

const p = await findProject();
if (!p) { console.log('project not found'); process.exit(1); }
const ref = refOf(p);
console.log(`project status: ${p.status}`);

const { data: projects } = await api('GET', '/v1/projects');
console.log(`projects on this account: ${(projects || []).length} (${(projects || []).map(x => x.status).join(', ')})`);

// the photo library: how many files of each kind and how big (sizes only)
try {
  const lib = await sql(ref, `with p as (select data, coalesce((data->>'at')::bigint, 0) as at from public.docs where coll = 'photos'),
    ids as (select 'display' as k, data->>'assetId' as id, at from p union all select 'thumb', data->>'thumbId', at from p union all select 'original', data->>'origId', at from p)
    select k, count(o.id) as n, coalesce(sum((o.metadata->>'size')::bigint), 0) as bytes,
      count(o.id) filter (where ids.at > extract(epoch from now())::bigint * 1000 - 30::bigint * 86400000) as n30,
      coalesce(sum((o.metadata->>'size')::bigint) filter (where ids.at > extract(epoch from now())::bigint * 1000 - 30::bigint * 86400000), 0) as bytes30
    from ids join storage.objects o on o.bucket_id = 'photos' and o.name = ids.id group by k order by k`);
  console.log('\nphoto library: kind | files | total | added in the last 30 days');
  for (const r of lib || []) console.log(`  ${r.k} | ${r.n} | ${(r.bytes / 1048576).toFixed(0)} MB | ${r.n30} files, ${(r.bytes30 / 1048576).toFixed(0)} MB`);
  const all = await sql(ref, `select count(*) as n, coalesce(sum((metadata->>'size')::bigint), 0) as bytes from storage.objects where bucket_id = 'photos'`);
  console.log(`  all files in storage: ${all[0].n}, ${(all[0].bytes / 1048576).toFixed(0)} MB`);
  const d = await sql(ref, `select count(*) as n, coalesce(sum(pg_column_size(data)), 0) as bytes, count(*) filter (where coll = 'photos') as photos from public.docs`);
  console.log(`records: ${d[0].n} (${(d[0].bytes / 1024).toFixed(0)} KB as stored), photo records: ${d[0].photos}`);
  const pd = await sql(ref, `select to_char(to_timestamp((data->>'at')::bigint / 1000) at time zone 'Asia/Seoul', 'YYYY-MM-DD') as day, count(*) as n from public.docs where coll = 'photos' and (data->>'at') ~ '^[0-9]+$' group by day order by day`);
  const days = (pd || []).length, tot = (pd || []).reduce((a, r) => a + Number(r.n), 0);
  if (days) console.log(`photos added: ${tot} over ${days} days with photos, first ${pd[0].day}, last ${pd[days - 1].day}`);
} catch (e) { console.log('library sizes not available: ' + String(e.message || e).slice(0, 200)); }

const counts = await api('GET', `/v1/projects/${ref}/analytics/endpoints/usage.api-counts?interval=7day`, undefined, { allow: [400, 402, 403, 404] });
if (counts.status === 200) {
  console.log('\nrequests per day (last 7 days): day | database | storage | auth | realtime');
  for (const r of (counts.data?.result || [])) console.log(`  ${String(r.timestamp).slice(0, 10)} | ${r.total_rest_requests ?? '-'} | ${r.total_storage_requests ?? '-'} | ${r.total_auth_requests ?? '-'} | ${r.total_realtime_requests ?? '-'}`);
} else console.log(`usage counts not available (${counts.status})`);

const kind = ua => {
  ua = String(ua || '');
  if (/Scriptable/i.test(ua)) return 'widget (Scriptable)';
  if (/HeadlessChrome|Playwright/i.test(ua)) return 'deploy tests';
  if (/node|undici|deno|Supabase|python|curl/i.test(ua)) return 'server/tests';
  if (/iPhone|iPad|Mobile.*Safari|AppleWebKit/i.test(ua)) return 'iPhone app';
  return 'other';
};
const end = new Date(), start = new Date(end - 24 * 3600 * 1000);
const logq = async sql => {
  const q = new URLSearchParams({ sql, iso_timestamp_start: start.toISOString(), iso_timestamp_end: end.toISOString() });
  const r = await api('GET', `/v1/projects/${ref}/analytics/endpoints/logs?${q}`, undefined, { allow: [400, 402, 403, 404, 410, 422, 500] });
  if (r.status !== 200 || r.data?.error) { console.log(`\nlogs not available (${r.status}): ${JSON.stringify(r.data?.error || r.data).slice(0, 300)}`); return null; }
  return r.data?.result || [];
};
const one = await logq(`SELECT * FROM logs WHERE source = 'edge_logs' LIMIT 1`);
if (one && one[0]) console.log('\nlog columns: ' + Object.keys(one[0]).join(', '));
const keyRows = await logq(`SELECT arrayJoin(mapKeys(log_attributes)) AS k, count() AS n FROM logs WHERE source = 'edge_logs' GROUP BY k ORDER BY k LIMIT 400`);
if (!keyRows) process.exit(0);
const keys = keyRows.map(r => r.k);
const pick = re => keys.find(k => re.test(k));
const kp = pick(/^request\.path$/) || pick(/request.*path/), ku = pick(/user_agent/), ks = pick(/response.*status/), kb = pick(/response.*content_length/);
console.log(`\nlog fields used: path=${kp} ua=${ku} status=${ks} bytes=${kb}`);
if (!kp) { console.log('fields: ' + keys.filter(k => /request|response/.test(k)).join(', ')); process.exit(0); }
const A = k => k ? `log_attributes['${k}']` : `''`;
const rows = await logq(`SELECT ${A(kp)} AS path, ${A(ku)} AS ua, ${A(ks)} AS st, count() AS n, sum(toInt64OrZero(${A(kb)})) AS bytes
FROM logs WHERE source = 'edge_logs' AND ${A(kp)} LIKE '/storage/%' GROUP BY path, ua, st ORDER BY n DESC LIMIT 3000`);
if (!rows) process.exit(0);
const hours = await logq(`SELECT toStartOfHour(timestamp) AS h, count() AS n, sum(toInt64OrZero(${A(kb)})) AS bytes FROM logs WHERE source = 'edge_logs' AND ${A(kp)} LIKE '/storage/%' GROUP BY h ORDER BY h`);
const mb = b => (b / 1048576).toFixed(1) + ' MB';
const by = new Map(), files = new Map(), status = new Map();
for (const r of rows) {
  const k = kind(r.ua), n = Number(r.n) || 0, b = Number(r.bytes) || 0;
  const a = by.get(k) || { n: 0, b: 0 }; a.n += n; a.b += b; by.set(k, a);
  status.set(r.st, (status.get(r.st) || 0) + n);
  const id = crypto.createHash('sha256').update(String(r.path)).digest('hex').slice(0, 6);
  const f = files.get(id) || { n: 0, b: 0, who: new Set() }; f.n += n; f.b += b; f.who.add(k); files.set(id, f);
}
console.log(`\nphoto/file requests in the last 24 hours: ${rows.reduce((s, r) => s + (Number(r.n) || 0), 0)}`);
console.log('by who:'); for (const [k, a] of [...by].sort((x, y) => y[1].b - x[1].b)) console.log(`  ${k}: ${a.n} requests, ${mb(a.b)}`);
console.log('by answer:'); for (const [k, n] of status) console.log(`  ${k}: ${n}`);
if (hours) { console.log('by hour (KST):'); for (const h of hours) console.log(`  ${new Date(new Date(String(h.h).replace(' ', 'T') + 'Z').getTime() + 9 * 3600e3).toISOString().slice(5, 13).replace('T', ' ')}시: ${h.n} requests, ${mb(Number(h.bytes) || 0)}`); }
console.log('most requested files (name hidden):');
for (const [id, f] of [...files].sort((x, y) => y[1].n - x[1].n).slice(0, 15)) console.log(`  file ${id}: ${f.n} times, ${mb(f.b)} (${[...f.who].join(', ')})`);
