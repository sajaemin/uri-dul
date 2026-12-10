// Where did the data go? Reads the project's request logs (the last day) and usage counts (the last week)
// and prints only totals: no addresses, no file names, no keys (the repository's Actions logs are public).
import { api, findProject, refOf } from './sb.mjs';
import crypto from 'node:crypto';

const p = await findProject();
if (!p) { console.log('project not found'); process.exit(1); }
const ref = refOf(p);
console.log(`project status: ${p.status}`);

const { data: projects } = await api('GET', '/v1/projects');
console.log(`projects on this account: ${(projects || []).length} (${(projects || []).map(x => x.status).join(', ')})`);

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
const sql = `select r.path as path, h.user_agent as ua, res.status_code as st, count(*) as n, sum(safe_cast(rh.content_length as int64)) as bytes
from edge_logs cross join unnest(metadata) as m cross join unnest(m.request) as r cross join unnest(r.headers) as h
cross join unnest(m.response) as res cross join unnest(res.headers) as rh
where r.path like '/storage/%' group by path, ua, st order by n desc limit 2000`;
const q = new URLSearchParams({ sql, iso_timestamp_start: start.toISOString(), iso_timestamp_end: end.toISOString() });
const logs = await api('GET', `/v1/projects/${ref}/analytics/endpoints/logs.all?${q}`, undefined, { allow: [400, 402, 403, 404, 500] });
if (logs.status !== 200 || logs.data?.error) { console.log(`\nlogs not available (${logs.status}): ${JSON.stringify(logs.data?.error || logs.data).slice(0, 300)}`); process.exit(0); }
const rows = logs.data?.result || [];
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
console.log('most requested files (name hidden):');
for (const [id, f] of [...files].sort((x, y) => y[1].n - x[1].n).slice(0, 15)) console.log(`  file ${id}: ${f.n} times, ${mb(f.b)} (${[...f.who].join(', ')})`);
