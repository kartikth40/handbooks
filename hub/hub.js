/*
 * Hub dashboard: lists every handbook in ../handbooks.js and summarises
 * progress read from each handbook's manifest and localStorage.
 * No build step and no server-side code, so it works on any static host.
 */
(function () {
  const app = document.getElementById('app');
  const STATES = ['completed', 'in-progress', 'needs-revision', 'not-started'];
  const STATE_LABEL = {
    'completed': 'Completed', 'in-progress': 'In progress',
    'needs-revision': 'Needs revision', 'not-started': 'Not started',
  };

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function readJSON(key, fallback) {
    try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch (e) { return fallback; }
  }

  // Each manifest assigns window.HB. Load them one at a time and take a snapshot.
  function loadManifest(path) {
    return new Promise((resolve) => {
      window.HB = {};
      const s = document.createElement('script');
      s.src = path + 'data/manifest.js';
      s.onload = () => { const m = window.HB; window.HB = undefined; s.remove(); resolve(m && m.flat ? m : null); };
      s.onerror = () => { window.HB = undefined; s.remove(); resolve(null); };
      document.head.appendChild(s);
    });
  }

  function summarise(meta, m) {
    const prefix = m.storagePrefix || 'hb.';
    const raw = readJSON(prefix + 'progress.v1', {});
    const entry = (id) => {
      const v = raw[id];
      if (!v) return null;
      return typeof v === 'string' ? { s: v, at: 0 } : v;
    };
    const ready = m.flat.filter((c) => c.ready);
    const counts = { 'completed': 0, 'in-progress': 0, 'needs-revision': 0, 'not-started': 0 };
    const must = { total: 0, done: 0 };
    let minutesLeft = 0;
    const activity = [];
    const stateOf = {};
    ready.forEach((c) => {
      const e = entry(c.id);
      const s = e && counts[e.s] !== undefined ? e.s : 'not-started';
      stateOf[c.id] = s;
      counts[s]++;
      if (c.pri === 'M') { must.total++; if (s === 'completed') must.done++; }
      if (s !== 'completed') minutesLeft += c.min || 0;
      if (e && e.at) activity.push({ at: e.at, s, c, meta });
    });

    // Suggest what to open next: revision first, then unfinished, then the next Must know.
    const pick = (fn) => ready.find(fn);
    const next = pick((c) => stateOf[c.id] === 'needs-revision')
      || pick((c) => stateOf[c.id] === 'in-progress')
      || pick((c) => stateOf[c.id] === 'not-started' && c.pri === 'M')
      || pick((c) => stateOf[c.id] === 'not-started');

    const lastId = readJSON(prefix + 'last.v1', null);
    const last = lastId && m.byId && m.byId[lastId] ? m.byId[lastId] : null;
    return { meta, m, ready, counts, must, minutesLeft, activity, next, last, stateOf };
  }

  function ago(ms) {
    const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return 'just now';
    const units = [[86400 * 30, 'mo'], [86400 * 7, 'w'], [86400, 'd'], [3600, 'h'], [60, 'min']];
    for (const [sec, u] of units) if (s >= sec) return Math.floor(s / sec) + ' ' + u + ' ago';
    return 'just now';
  }

  function hours(min) {
    if (min < 60) return min + ' min';
    const h = min / 60;
    return (h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)) + ' h';
  }

  function bar(counts, total) {
    if (!total) return '<div class="bar"></div>';
    const seg = (k) => counts[k] ? `<span class="seg s-${k}" style="width:${(counts[k] / total) * 100}%" title="${STATE_LABEL[k]}: ${counts[k]}"></span>` : '';
    return `<div class="bar" role="img" aria-label="${counts.completed} of ${total} completed">${seg('completed')}${seg('in-progress')}${seg('needs-revision')}</div>`;
  }

  function card(sum) {
    const { meta, m, ready, counts, must, minutesLeft, next, last } = sum;
    const total = ready.length;
    const pct = total ? Math.round((counts.completed / total) * 100) : 0;
    const href = (id) => meta.path + (id ? '#/' + id : '');
    const started = counts.completed + counts['in-progress'] + counts['needs-revision'] > 0;
    const primary = last && started
      ? `<a class="btn primary" href="${href(last.id)}">Continue: ${esc(last.title)}</a>`
      : `<a class="btn primary" href="${href(next ? next.id : '')}">${started ? 'Continue' : 'Start reading'}</a>`;
    return `
      <article class="hb-card" style="--hb-accent:${esc(meta.accent || 'var(--accent)')}">
        <header>
          <div>
            <h2><a href="${esc(meta.path)}">${esc(meta.title || m.title)}</a></h2>
            ${meta.subtitle ? `<p class="muted sub">${esc(meta.subtitle)}</p>` : ''}
          </div>
          <div class="pct" title="Chapters completed">${pct}%</div>
        </header>
        ${meta.description ? `<p class="desc">${esc(meta.description)}</p>` : ''}
        ${meta.tags && meta.tags.length ? `<ul class="tags">${meta.tags.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
        ${bar(counts, total)}
        <dl class="nums">
          <div><dt>Completed</dt><dd>${counts.completed}<span class="muted">/${total}</span></dd></div>
          <div><dt>In progress</dt><dd>${counts['in-progress']}</dd></div>
          <div><dt>Needs revision</dt><dd class="${counts['needs-revision'] ? 'warn' : ''}">${counts['needs-revision']}</dd></div>
          <div><dt>Must know</dt><dd>${must.done}<span class="muted">/${must.total}</span></dd></div>
        </dl>
        ${next ? `<p class="next"><span class="muted">Suggested next:</span> <a href="${href(next.id)}">${esc(next.title)}</a> <span class="pill s-${sum.stateOf[next.id]}">${STATE_LABEL[sum.stateOf[next.id]]}</span></p>` : '<p class="next done">Everything is completed. Revisit the revision checklists before interviews.</p>'}
        <footer>
          ${primary}
          <a class="btn" href="${href('dashboard')}">Dashboard</a>
          <span class="muted small left">${minutesLeft ? `About ${hours(minutesLeft)} of reading left` : ''}</span>
        </footer>
      </article>`;
  }

  function plannedCard(meta) {
    return `
      <article class="hb-card planned" style="--hb-accent:${esc(meta.accent || 'var(--border)')}">
        <header><div><h2>${esc(meta.title)}</h2>${meta.subtitle ? `<p class="muted sub">${esc(meta.subtitle)}</p>` : ''}</div><span class="pill">Planned</span></header>
        ${meta.description ? `<p class="desc">${esc(meta.description)}</p>` : ''}
      </article>`;
  }

  function errorCard(meta) {
    return `
      <article class="hb-card error">
        <header><div><h2><a href="${esc(meta.path)}">${esc(meta.title || meta.path)}</a></h2></div></header>
        <p class="desc">Couldn't load <code>${esc(meta.path)}data/manifest.js</code>. Check the path in <code>handbooks.js</code>.</p>
      </article>`;
  }

  async function render() {
    const list = Array.isArray(window.HANDBOOKS) ? window.HANDBOOKS : [];
    const results = [];
    for (const meta of list) {
      if (meta.status === 'planned' || !meta.path) { results.push({ meta, planned: true }); continue; }
      const m = await loadManifest(meta.path);
      results.push(m ? { meta, sum: summarise(meta, m) } : { meta, error: true });
    }

    const sums = results.filter((r) => r.sum).map((r) => r.sum);
    const tot = sums.reduce((a, s) => {
      a.total += s.ready.length;
      STATES.forEach((k) => { a[k] += s.counts[k]; });
      return a;
    }, { total: 0, 'completed': 0, 'in-progress': 0, 'needs-revision': 0, 'not-started': 0 });

    const activity = sums.flatMap((s) => s.activity).sort((a, b) => b.at - a.at).slice(0, 8);

    app.innerHTML = `
      <section class="hero">
        <h1>Your handbooks</h1>
        <p class="muted">Pick up where you left off. Status is tracked per chapter inside each handbook.</p>
      </section>
      <section class="stats" aria-label="Overall progress">
        <div class="stat"><span class="n">${sums.length}</span><span class="l">Handbook${sums.length === 1 ? '' : 's'}</span></div>
        <div class="stat"><span class="n">${tot.completed}<small>/${tot.total}</small></span><span class="l">Chapters completed</span></div>
        <div class="stat"><span class="n">${tot['in-progress']}</span><span class="l">In progress</span></div>
        <div class="stat"><span class="n ${tot['needs-revision'] ? 'warn' : ''}">${tot['needs-revision']}</span><span class="l">Needs revision</span></div>
      </section>
      <section class="grid" aria-label="Handbooks">
        ${results.map((r) => r.sum ? card(r.sum) : r.planned ? plannedCard(r.meta) : errorCard(r.meta)).join('') || '<p class="muted">No handbooks registered yet. Add one in <code>handbooks.js</code>.</p>'}
      </section>
      <section class="activity" aria-label="Recent activity">
        <h2>Recent activity</h2>
        ${activity.length ? `<ul>${activity.map((a) => `
          <li>
            <span class="dot s-${a.s}" aria-hidden="true"></span>
            <a href="${esc(a.meta.path)}#/${esc(a.c.id)}">${esc(a.c.title)}</a>
            <span class="muted"> · ${esc(a.meta.title)} · ${STATE_LABEL[a.s]}</span>
            <time class="muted small">${ago(a.at)}</time>
          </li>`).join('')}</ul>` : '<p class="muted">Nothing yet. Open a chapter and its status will appear here.</p>'}
      </section>`;
  }

  document.getElementById('theme-btn').addEventListener('click', () => {
    const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('hb.theme', t); } catch (e) {}
  });

  // Refresh when progress changes in another tab (for example a handbook open alongside).
  window.addEventListener('storage', (e) => {
    if (e.key === 'hb.theme' && e.newValue) document.documentElement.dataset.theme = e.newValue;
    else if (e.key && /^hb\..*(progress|last)\.v1$/.test(e.key)) render();  // ignore frequent reading-stat writes
  });

  render();
})();
