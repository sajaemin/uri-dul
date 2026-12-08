// Checks the app's built-in lists: every shop thing has a drawing and a size, keys are unique,
// date ideas are plain words. Run by the sweep (and on its own: node tests/local/data-check.mjs).
import fs from 'fs';
export function dataProblems() {
  const html = fs.readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const art = fs.readFileSync(new URL('../../web/art.js', import.meta.url), 'utf8');
  const grab = (start) => { const i = html.indexOf(start); if (i < 0) throw new Error('missing ' + start); let d = 0, j = html.indexOf('[', i); for (let k = j; k < html.length; k++) { if (html[k] === '[') d++; else if (html[k] === ']' && --d === 0) return html.slice(j, k + 1); } };
  const SHOP = new Function('return ' + grab('const SHOP = ['))(), KINDS = new Function('return ' + grab('const IDEA_KINDS = ['))();
  const w = {}; new Function('window', art)(w);
  const out = [], seen = new Set();
  for (const [cat, label, list] of SHOP) for (const x of list) {
    const [k, e, name, price, size, anim] = x;
    if (seen.has(k)) out.push(`shop key twice: ${k}`); seen.add(k);
    if (!w.ART[k]) out.push(`no drawing for ${k} (${cat})`);
    if (!(size > 0) || !(price >= 0) || typeof name !== 'string' || typeof anim !== 'string') out.push(`bad shop entry ${k}`);
  }
  for (const [kind, label, ideas] of KINDS) for (const i of ideas) if (typeof i !== 'string') out.push(`date idea in ${kind} is not words: ${JSON.stringify(i).slice(0, 40)}`);
  const extra = Object.keys(w.ART).filter(k => !seen.has(k) && !/^(ic_|food_)|^plate$/.test(k));
  if (extra.length) out.push('drawings not in the shop: ' + extra.join(', '));
  return out;
}
if (import.meta.url === `file://${process.argv[1]}`) { const p = dataProblems(); console.log(p.length ? p.join('\n') : 'lists ok'); process.exit(p.length ? 1 : 0); }
