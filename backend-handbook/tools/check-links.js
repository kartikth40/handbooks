// Usage: node tools/check-links.js
// Checks that (1) every READY chapter file exists, (2) every .md file in content/ is listed in the manifest,
// (3) every relative .md link resolves to a chapter in the manifest (and to a written file when marked ready),
// (4) in-page anchors in targets exist as headings (for written chapters).
const fs = require('fs'), path = require('path');
global.window = {};
require('../data/manifest.js');
const HB = window.HB;
const root = path.join(__dirname, '..');
const slug = (s) => s.toLowerCase().trim().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');
let errors = 0, warnings = 0;
const err = (m) => { errors++; console.log('ERROR  ' + m); };
const warn = (m) => { warnings++; console.log('WARN   ' + m); };

const headingCache = {};
function headings(id) {
  if (headingCache[id]) return headingCache[id];
  const set = new Set(), counts = {};
  let fence = false;
  fs.readFileSync(path.join(root, 'content', id + '.md'), 'utf8').split('\n').forEach((l) => {
    if (/^\s*```/.test(l)) { fence = !fence; return; }
    const m = !fence && l.match(/^#{1,6}\s+(.*)$/);
    if (m) { let s = slug(m[1]); counts[s] = (counts[s] || 0) + 1; if (counts[s] > 1) s += '-' + (counts[s] - 1); set.add(s); }
  });
  return (headingCache[id] = set);
}

HB.flat.forEach((c) => {
  const f = path.join(root, 'content', c.id + '.md');
  if (c.ready && !fs.existsSync(f)) err(`READY chapter missing file: ${c.id}`);
  if (!c.ready && fs.existsSync(f)) warn(`file exists but not in READY: ${c.id}`);
});
for (const mod of fs.readdirSync(path.join(root, 'content'))) {
  for (const f of fs.readdirSync(path.join(root, 'content', mod))) {
    if (f.endsWith('.md') && !HB.byId[mod + '/' + f.slice(0, -3)]) err(`content file not in manifest: ${mod}/${f}`);
  }
}
HB.flat.filter((c) => c.ready).forEach((c) => {
  const text = fs.readFileSync(path.join(root, 'content', c.id + '.md'), 'utf8').replace(/```[\s\S]*?```/g, '');
  const h1 = (text.match(/^# /gm) || []).length;
  if (h1 !== 1) warn(`${c.id}: ${h1} H1 headings`);
  const re = /\]\(([^)\s]+)\)/g; let m;
  while ((m = re.exec(text))) {
    const href = m[1];
    if (/^(https?:|mailto:)/.test(href)) continue;
    if (href.startsWith('#')) { if (!headings(c.id).has(href.slice(1))) err(`${c.id}: missing in-page anchor ${href}`); continue; }
    const [p, anchor] = href.split('#');
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(c.id), p.replace(/\.md$/, '')));
    if (!HB.byId[target]) { err(`${c.id}: link to unknown chapter ${href}`); continue; }
    if (anchor && HB.byId[target].ready && !headings(target).has(anchor)) err(`${c.id}: missing anchor ${href}`);
  }
});
const planned = HB.flat.filter((c) => !c.ready).length;
console.log(`\n${HB.flat.length} chapters, ${HB.flat.length - planned} written, ${planned} planned. ${errors} errors, ${warnings} warnings.`);
process.exit(errors ? 1 : 0);
