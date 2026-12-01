(function () {
  window.HB = window.HB || {};

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Must stay identical for heading ids (renderer) and search anchors.
  const slugify = (s) => String(s).toLowerCase().trim()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');

  HB.util = { esc, slugify };

  let index = null;
  let building = null;

  // Split Markdown into sections by H1-H3, ignoring '#' inside code fences.
  function sectionsOf(ch, md) {
    const out = [];
    let cur = { ch, heading: ch.title, anchor: '', text: '' };
    let fence = false;
    const counts = {};
    md.split('\n').forEach((line) => {
      if (/^\s*```/.test(line)) { fence = !fence; cur.text += ' '; return; }
      const m = !fence && line.match(/^(#{1,3})\s+(.*)$/);
      if (m) {
        out.push(cur);
        let slug = slugify(m[2]);
        counts[slug] = (counts[slug] || 0) + 1;
        if (counts[slug] > 1) slug += '-' + (counts[slug] - 1);
        cur = { ch, heading: m[2], anchor: slug, text: '' };
      } else {
        cur.text += line + ' ';
      }
    });
    out.push(cur);
    return out;
  }

  async function build() {
    if (index) return index;
    if (building) return building;
    building = (async () => {
      const idx = [];
      // Titles of every planned chapter are searchable even before content exists.
      HB.flat.filter((c) => !c.ready).forEach((ch) => {
        idx.push({ ch, heading: ch.title, anchor: '', text: '' });
      });
      await Promise.all(HB.flat.filter((c) => c.ready).map(async (ch) => {
        try {
          const res = await fetch('content/' + ch.id + '.md');
          if (!res.ok) return;
          sectionsOf(ch, await res.text()).forEach((s) => idx.push(s));
        } catch (e) { /* skip unreadable chapter */ }
      }));
      index = idx;
      return idx;
    })();
    return building;
  }

  function snippet(text, tokens) {
    const lower = text.toLowerCase();
    let pos = -1;
    for (const t of tokens) { const p = lower.indexOf(t); if (p >= 0 && (pos < 0 || p < pos)) pos = p; }
    if (pos < 0) return '';
    const start = Math.max(0, pos - 50);
    let s = text.slice(start, start + 170);
    s = esc(s);
    tokens.forEach((t) => {
      s = s.replace(new RegExp('(' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'ig'), '<mark>$1</mark>');
    });
    return (start > 0 ? '…' : '') + s + '…';
  }

  HB.search = {
    warm() { build(); },
    async query(q) {
      const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
      if (!tokens.length) return [];
      const idx = await build();
      const results = [];
      idx.forEach((sec) => {
        const title = sec.ch.title.toLowerCase();
        const head = sec.heading.toLowerCase();
        const body = sec.text.toLowerCase();
        let score = 0;
        for (const t of tokens) {
          const inTitle = title.includes(t), inHead = head.includes(t);
          const n = body.split(t).length - 1;
          if (!inTitle && !inHead && !n) { score = 0; break; }
          score += (inTitle ? 10 : 0) + (inHead ? 6 : 0) + Math.min(n, 5);
        }
        if (score > 0) results.push({ sec, score });
      });
      results.sort((a, b) => b.score - a.score);
      return results.slice(0, 12).map((r) => ({
        ch: r.sec.ch,
        heading: r.sec.heading,
        anchor: r.sec.anchor,
        snippet: snippet(r.sec.text, tokens),
      }));
    },
  };
})();
