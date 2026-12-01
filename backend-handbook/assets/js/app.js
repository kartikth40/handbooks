(function () {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const { esc, slugify } = HB.util;

  const root = document.documentElement;
  const contentEl = $('#content');
  const metaEl = $('#chapter-meta');
  const endEl = $('#chapter-end');
  const pagerEl = $('#pager');
  const tocEl = $('#toc');
  const sidebarEl = $('#sidebar');
  const popEl = $('#status-pop');
  const toastEl = $('#toast');
  const readBar = $('#read-progress > div');

  let currentId = null;
  let renderToken = 0;
  let pendingAnchor = null;
  let tocObserver = null;
  const openModules = new Set();
  const mobileQuery = window.matchMedia('(max-width: 860px)');

  /* ---------- Markdown setup ---------- */
  let slugCounts = {};

  function highlight(code, lang) {
    if (typeof hljs !== 'undefined' && lang && hljs.getLanguage(lang)) {
      return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
    }
    return esc(code);
  }

  if (typeof marked !== 'undefined') {
    marked.use({
      gfm: true,
      renderer: {
        heading(text, level, raw) {
          let slug = slugify(raw);
          slugCounts[slug] = (slugCounts[slug] || 0) + 1;
          if (slugCounts[slug] > 1) slug += '-' + (slugCounts[slug] - 1);
          return `<h${level} id="${slug}">${text}</h${level}>\n`;
        },
        code(code, infostring) {
          const lang = (infostring || '').match(/\S*/)[0];
          if (lang === 'mermaid') {
            return `<div class="mermaid-wrap" data-src="${esc(code)}"><pre class="mermaid">${esc(code)}</pre></div>\n`;
          }
          return `<pre><code class="hljs language-${esc(lang)}" data-lang="${esc(lang)}">${highlight(code, lang)}</code></pre>\n`;
        },
      },
    });
  }

  /* ---------- Small helpers ---------- */
  const STATE_ORDER = ['not-started', 'in-progress', 'completed', 'needs-revision'];

  function scrollToAnchor(id) {
    const el = id && document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return !!el;
  }

  function skeleton() {
    const lines = (n, last) => '<div class="sk-block">' +
      Array.from({ length: n }, (_, i) => `<div class="sk sk-line"${i === n - 1 ? ` style="width:${last}%"` : ''}></div>`).join('') +
      '</div>';
    return `<div class="skeleton" aria-busy="true" aria-label="Loading chapter">
      <div class="sk sk-title"></div>
      <div class="sk sk-line" style="width:38%"></div>
      ${lines(3, 70)}
      <div class="sk sk-h2"></div>
      ${lines(4, 55)}
      <div class="sk sk-box"></div>
      <div class="sk sk-h2"></div>
      ${lines(3, 80)}
      ${lines(4, 62)}
    </div>`;
  }

  /* ---------- Toast ---------- */
  let toastTimer = null;
  function toast(html, action) {
    clearTimeout(toastTimer);
    toastEl.innerHTML = `<span>${html}</span>` + (action ? `<button class="toast-btn">${esc(action.label)}</button>` : '');
    toastEl.hidden = false;
    requestAnimationFrame(() => toastEl.classList.add('show'));
    if (action) $('.toast-btn', toastEl).addEventListener('click', () => { action.run(); hideToast(); });
    toastTimer = setTimeout(hideToast, action ? 7000 : 3500);
  }
  function hideToast() {
    toastEl.classList.remove('show');
    setTimeout(() => { if (!toastEl.classList.contains('show')) toastEl.hidden = true; }, 200);
  }

  /* ---------- Status popover (shared by sidebar dots, header chip, end card) ---------- */
  let popFor = null;

  function openStatusPop(id, anchor) {
    if (popFor === id && !popEl.hidden) { closeStatusPop(); return; }
    popFor = id;
    const cur = HB.progress.get(id);
    const info = HB.progress.info(id);
    const ch = HB.byId[id];
    popEl.innerHTML = `
      <div class="pop-head">${esc(ch.title)}</div>
      ${STATE_ORDER.map((s, i) => `
        <button class="pop-item ${s === cur ? 'current' : ''}" data-state="${s}" role="menuitemradio" aria-checked="${s === cur}">
          <span class="dot ${s}"></span>
          <span class="pop-text"><span class="pop-label">${HB.progress.STATES[s]}</span>
          <span class="pop-hint">${HB.progress.STATE_HINTS[s]}</span></span>
          <kbd>${i + 1}</kbd>
        </button>`).join('')}
      <div class="pop-foot">${info && info.by === 'auto' ? 'Set automatically from your reading. ' : ''}Status updates as you read; pick one to override.</div>`;
    popEl.hidden = false;
    const r = anchor.getBoundingClientRect();
    const w = popEl.offsetWidth, h = popEl.offsetHeight;
    let left = Math.min(r.left, window.innerWidth - w - 8);
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    popEl.style.left = Math.max(8, left) + 'px';
    popEl.style.top = top + 'px';
    const focus = $('.pop-item.current', popEl) || $('.pop-item', popEl);
    focus.focus({ preventScroll: true });
  }
  function closeStatusPop() { popEl.hidden = true; popFor = null; }

  function setStatusManual(id, state) {
    const prev = HB.progress.get(id);
    if (prev === state) return;
    HB.progress.set(id, state, 'manual');
    if (id === currentId) tracker.suppress();
  }

  popEl.addEventListener('click', (e) => {
    const b = e.target.closest('.pop-item');
    if (!b) return;
    setStatusManual(popFor, b.dataset.state);
    closeStatusPop();
  });
  popEl.addEventListener('keydown', (e) => {
    const items = $$('.pop-item', popEl);
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    if (/^[1-4]$/.test(e.key)) { e.preventDefault(); items[+e.key - 1].click(); }
  });
  document.addEventListener('mousedown', (e) => {
    if (!popEl.hidden && !e.target.closest('#status-pop') && !e.target.closest('[data-status-for]')) closeStatusPop();
  });
  window.addEventListener('resize', closeStatusPop);
  sidebarEl.addEventListener('scroll', closeStatusPop, { passive: true });

  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-status-for]');
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    openStatusPop(t.dataset.statusFor, t);
  });

  /* ---------- Reading tracker: infers status from scroll depth and active time ---------- */
  const tracker = (() => {
    const TICK = 5;            // seconds per tick
    const IDLE = 60 * 1000;    // stop counting after 60 s without interaction
    const START_AFTER = 15;    // seconds of reading before a chapter counts as started
    const END_PCT = 0.92;      // scroll depth that counts as "reached the end"
    let ch = null, pct = 0, sec = 0, lastAct = 0, timer = null, suppressed = false, raf = 0;

    const needSeconds = (state) => {
      const base = Math.min(600, Math.max(60, ch.min * 60 * 0.25));
      return state === 'needs-revision' ? base / 2 : base;
    };

    function depth() {
      const rect = contentEl.getBoundingClientRect();
      const total = rect.height;
      if (total <= 0) return 0;
      const seen = window.innerHeight - rect.top;
      return Math.max(0, Math.min(1, seen / total));
    }

    function evaluate() {
      if (!ch || suppressed) return;
      const st = HB.progress.get(ch.id);
      if (st === 'not-started' && sec >= START_AFTER) {
        HB.progress.set(ch.id, 'in-progress', 'auto');
        return;
      }
      if ((st === 'in-progress' || st === 'needs-revision') && pct >= END_PCT && sec >= needSeconds(st)) {
        HB.progress.set(ch.id, 'completed', 'auto');
        const id = ch.id;
        toast(`Marked <strong>${esc(ch.title)}</strong> as completed`, {
          label: 'Undo',
          run: () => { HB.progress.set(id, st, 'manual'); if (id === currentId) suppressed = true; },
        });
      }
    }

    function onScroll() {
      if (!ch || raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        const d = depth();
        readBar.style.width = (d * 100).toFixed(1) + '%';
        if (d > pct) { pct = d; updateMetaReading(); }
        lastAct = Date.now();
        evaluate();
      });
    }
    function onActivity() { lastAct = Date.now(); }

    function tick() {
      if (!ch) return;
      if (document.visibilityState === 'visible' && Date.now() - lastAct < IDLE) {
        sec += TICK;
        HB.progress.saveReading(ch.id, { pct, sec });
        evaluate();
      }
    }

    window.addEventListener('scroll', onScroll, { passive: true });
    ['mousemove', 'keydown', 'touchstart', 'wheel'].forEach((ev) =>
      window.addEventListener(ev, onActivity, { passive: true }));

    return {
      start(chapter) {
        this.stop();
        ch = chapter;
        const r = HB.progress.reading(ch.id);
        pct = r.pct; sec = r.sec; lastAct = Date.now(); suppressed = false;
        timer = setInterval(tick, TICK * 1000);
        onScroll();
      },
      stop() {
        if (ch) HB.progress.saveReading(ch.id, { pct, sec });
        clearInterval(timer); timer = null; ch = null;
        readBar.style.width = '0';
      },
      suppress() { suppressed = true; pct = 0; sec = 0; },
      pct() { return pct; },
    };
  })();

  /* ---------- Sidebar ---------- */
  function renderSidebar() {
    if (currentId) openModules.add(HB.byId[currentId].module.id);
    sidebarEl.innerHTML = HB.modules.map((m) => {
      const done = m.chapters.filter((c) => HB.progress.get(c.id) === 'completed').length;
      const items = m.chapters.map((c) => {
        const st = HB.progress.get(c.id);
        const cls = [c.id === currentId ? 'active' : '', c.ready ? '' : 'planned'].join(' ');
        return `<li class="${cls}">
          <button class="dot-btn" data-status-for="${c.id}" aria-label="Status: ${HB.progress.STATES[st]}. Change status" title="${HB.progress.STATES[st]}: click to change">
            <span class="dot ${st}"></span></button>
          <a href="#/${c.id}" title="${esc(c.title)}">
            <span class="t">${esc(c.title)}</span>
            ${c.pri ? `<span class="pri pri-${c.pri}">${c.pri}</span>` : ''}</a></li>`;
      }).join('');
      const pct = Math.round((done / m.chapters.length) * 100);
      return `<details data-mod="${m.id}" ${openModules.has(m.id) ? 'open' : ''}>
        <summary><span>${esc(m.title)}</span><span class="count">${done}/${m.chapters.length}</span></summary>
        <div class="mod-bar"><div style="width:${pct}%"></div></div>
        <ul>${items}</ul></details>`;
    }).join('');
    $$('details', sidebarEl).forEach((d) => d.addEventListener('toggle', () => {
      if (d.open) openModules.add(d.dataset.mod); else openModules.delete(d.dataset.mod);
    }));
    const active = $('li.active', sidebarEl);
    if (active) active.scrollIntoView({ block: 'nearest' });
  }

  /* ---------- Chapter header, end card and pager ---------- */
  function statusChip(id, extraClass = '') {
    const st = HB.progress.get(id);
    return `<button class="status-chip st-${st} ${extraClass}" data-status-for="${id}" aria-haspopup="menu">
      <span class="dot ${st}"></span><span>${HB.progress.STATES[st]}</span>
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>`;
  }

  function readingLabel() {
    const p = Math.round(tracker.pct() * 100);
    return p > 0 ? `${p}% read` : '';
  }

  function renderMeta(ch) {
    const bm = HB.progress.isBookmarked(ch.id);
    metaEl.innerHTML = `
      <div class="meta">
        <div class="meta-left">
          <span class="crumbs">${esc(ch.module.title)}</span>
          ${ch.pri ? `<span class="pri pri-${ch.pri} lg">${HB.priorityLabels[ch.pri]}</span>` : ''}
          <span class="muted small">~${ch.min} min</span>
          <span class="muted small" id="reading-label">${ch.ready ? readingLabel() : ''}</span>
        </div>
        <div class="meta-right">
          ${statusChip(ch.id)}
          <button id="bm-btn" class="icon-btn bm ${bm ? 'on' : ''}" aria-pressed="${bm}" title="${bm ? 'Remove bookmark' : 'Bookmark'} ( b )">
            ${bm ? '★' : '☆'}</button>
        </div>
      </div>`;
    $('#bm-btn').addEventListener('click', () => HB.progress.toggleBookmark(ch.id));
  }

  function updateMetaReading() {
    const el = $('#reading-label');
    if (el) el.textContent = readingLabel();
  }

  function renderEndCard(ch) {
    if (!ch.ready) { endEl.innerHTML = ''; return; }
    const st = HB.progress.get(ch.id);
    const info = HB.progress.info(ch.id);
    const done = st === 'completed';
    endEl.innerHTML = `
      <div class="end-card ${done ? 'done' : ''}">
        <div class="end-text">
          <strong>${done ? 'Chapter completed' : 'Finished this chapter?'}</strong>
          <span class="muted small">${done
            ? (info && info.by === 'auto' ? 'Marked automatically when you reached the end.' : 'Marked by you.')
            : 'Reaching the end marks it completed automatically. You can also set it now.'}</span>
        </div>
        <div class="end-actions">
          <button class="btn ${done ? 'on' : 'primary'}" data-set="completed">${done ? '✓ Completed' : '✓ Mark completed'}</button>
          <button class="btn ${st === 'needs-revision' ? 'on' : ''}" data-set="needs-revision">↻ Needs revision</button>
        </div>
      </div>`;
    $$('[data-set]', endEl).forEach((b) => b.addEventListener('click', () => setStatusManual(ch.id, b.dataset.set)));
  }

  function renderPager(ch) {
    const i = HB.flat.indexOf(ch);
    const prev = HB.flat[i - 1], next = HB.flat[i + 1];
    pagerEl.innerHTML =
      (prev ? `<a class="prev" href="#/${prev.id}"><small>← Previous</small><span>${esc(prev.title)}</span></a>` : '<span></span>') +
      (next ? `<a class="next" href="#/${next.id}"><small>Next →</small><span>${esc(next.title)}</span></a>` : '<span></span>');
  }

  function clearChapterChrome() {
    metaEl.innerHTML = '';
    endEl.innerHTML = '';
    pagerEl.innerHTML = '';
    tocEl.innerHTML = '';
  }

  /* ---------- Post-processing of rendered Markdown ---------- */
  const CALLOUTS = {
    NOTE: 'Note', TIP: 'Tip', WARNING: 'Warning', IMPORTANT: 'Important',
    INTERVIEW: 'Interview angle', VERIFY: 'Verify',
  };

  function postProcess(ch) {
    $$('blockquote', contentEl).forEach((bq) => {
      const p = bq.querySelector('p');
      if (!p) return;
      const m = p.innerHTML.match(/^\s*\[!(NOTE|TIP|WARNING|IMPORTANT|INTERVIEW|VERIFY)\]\s*(<br\s*\/?>)?\s*/i);
      if (!m) return;
      const kind = m[1].toUpperCase();
      p.innerHTML = p.innerHTML.slice(m[0].length);
      bq.classList.add('callout', 'callout-' + kind.toLowerCase());
      bq.insertAdjacentHTML('afterbegin', `<div class="callout-title">${CALLOUTS[kind]}</div>`);
    });

    $$('table', contentEl).forEach((t) => {
      const w = document.createElement('div');
      w.className = 'table-wrap';
      t.parentNode.insertBefore(w, t);
      w.appendChild(t);
    });

    const base = new URL('/content/' + ch.id + '.md', 'http://handbook.local');
    $$('a[href]', contentEl).forEach((a) => {
      const href = a.getAttribute('href');
      if (/^https?:\/\//i.test(href)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; return; }
      if (href.startsWith('#')) { a.dataset.local = href.slice(1); return; }
      if (/\.md(#.*)?$/.test(href)) {
        const u = new URL(href, base);
        const m = u.pathname.match(/^\/content\/(.+)\.md$/);
        if (m) {
          a.setAttribute('href', '#/' + m[1]);
          if (u.hash) a.dataset.anchor = u.hash.slice(1);
          if (!HB.byId[m[1]]) a.classList.add('broken-link');
          else if (!HB.byId[m[1]].ready) a.classList.add('planned-link');
        }
      }
    });

    $$('pre > code', contentEl).forEach((code) => {
      const btn = document.createElement('button');
      btn.className = 'copy-btn';
      btn.textContent = 'Copy';
      btn.addEventListener('click', () => {
        navigator.clipboard.writeText(code.textContent).then(() => {
          btn.textContent = 'Copied';
          setTimeout(() => (btn.textContent = 'Copy'), 1200);
        });
      });
      code.parentNode.appendChild(btn);
    });
  }

  async function renderMermaid(fresh) {
    if (typeof mermaid === 'undefined') return;
    const wraps = $$('.mermaid-wrap', contentEl);
    if (!wraps.length) return;
    if (fresh) {
      // Re-render from source (theme change) without reloading the chapter.
      wraps.forEach((w) => { w.innerHTML = `<pre class="mermaid">${esc(w.dataset.src)}</pre>`; });
    }
    const nodes = wraps.map((w) => $('pre.mermaid', w));
    try { await mermaid.run({ nodes, suppressErrors: true }); } catch (e) { console.warn('Mermaid render error', e); }
    nodes.forEach((n) => n.setAttribute('data-processed', 'true'));
  }

  /* ---------- Table of contents ---------- */
  function buildToc() {
    if (tocObserver) tocObserver.disconnect();
    const heads = $$('h2, h3', contentEl);
    if (!heads.length) { tocEl.innerHTML = ''; return; }
    tocEl.innerHTML = '<div class="toc-title">On this page</div><ul>' + heads.map((h) =>
      `<li class="l${h.tagName[1]}"><a href="#" data-target="${h.id}">${esc(h.textContent)}</a></li>`).join('') + '</ul>';
    const links = {};
    $$('a', tocEl).forEach((a) => { links[a.dataset.target] = a; });
    tocObserver = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (e.isIntersecting) {
          $$('a.active', tocEl).forEach((x) => x.classList.remove('active'));
          const a = links[e.target.id];
          if (a) { a.classList.add('active'); a.scrollIntoView({ block: 'nearest' }); }
        }
      });
    }, { rootMargin: '-70px 0px -75% 0px' });
    heads.forEach((h) => tocObserver.observe(h));
  }

  /* ---------- Views ---------- */
  function setLoading(on) {
    contentEl.classList.toggle('is-loading', on);
    if (on) { contentEl.innerHTML = skeleton(); endEl.innerHTML = ''; tocEl.innerHTML = ''; }
  }

  async function showChapter(ch) {
    const token = ++renderToken;
    tracker.stop();
    currentId = ch.id;
    document.title = ch.title + ' | Backend Handbook';
    renderSidebar();
    renderMeta(ch);
    renderPager(ch);
    window.scrollTo(0, 0);

    if (!ch.ready) {
      contentEl.classList.remove('is-loading');
      endEl.innerHTML = '';
      tocEl.innerHTML = '';
      contentEl.innerHTML = `<h1>${esc(ch.title)}</h1>
        <div class="callout callout-note"><div class="callout-title">Planned chapter</div>
        <p>This chapter has not been written yet. It is part of <strong>${esc(ch.module.title)}</strong>
        and is scheduled in the module order.</p></div>`;
      return;
    }

    setLoading(true);
    let md;
    try {
      const res = await fetch('content/' + ch.id + '.md');
      if (!res.ok) throw new Error('HTTP ' + res.status);
      md = await res.text();
    } catch (e) {
      if (token !== renderToken) return;
      setLoading(false);
      contentEl.innerHTML = `<div class="callout callout-warning"><div class="callout-title">Could not load chapter</div>
        <p>${esc(e.message)}. If you opened <code>index.html</code> directly from disk, serve the folder over HTTP instead
        (for example <code>python -m http.server</code>).</p></div>`;
      return;
    }
    if (token !== renderToken) return;

    slugCounts = {};
    const html = typeof marked !== 'undefined' ? marked.parse(md) : '<pre>' + esc(md) + '</pre>';
    setLoading(false);
    contentEl.innerHTML = html;
    postProcess(ch);
    buildToc();
    renderEndCard(ch);
    HB.progress.setLast(ch.id);

    await renderMermaid(false);
    if (token !== renderToken) return;
    if (pendingAnchor) { scrollToAnchor(pendingAnchor); pendingAnchor = null; }
    tracker.start(ch);
  }

  function chapterRow(c) {
    const st = HB.progress.get(c.id);
    return `<li><button class="dot-btn" data-status-for="${c.id}" title="Change status"><span class="dot ${st}"></span></button>
      <a href="#/${c.id}">${esc(c.title)}<span class="muted"> · ${esc(c.module.title)}</span></a></li>`;
  }

  function leaveChapter() {
    tracker.stop();
    currentId = null;
    contentEl.classList.remove('is-loading');
    clearChapterChrome();
    renderSidebar();
    window.scrollTo(0, 0);
  }

  function showDashboard() {
    leaveChapter();
    document.title = 'Dashboard | Backend Handbook';
    const total = HB.flat.length;
    const counts = { 'not-started': 0, 'in-progress': 0, 'completed': 0, 'needs-revision': 0 };
    HB.flat.forEach((c) => counts[HB.progress.get(c.id)]++);
    const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
    const written = HB.flat.filter((c) => c.ready).length;
    const last = HB.progress.last();
    const inProgress = HB.flat.filter((c) => HB.progress.get(c.id) === 'in-progress');
    const revision = HB.flat.filter((c) => HB.progress.get(c.id) === 'needs-revision');

    contentEl.innerHTML = `
      <h1>Dashboard</h1>
      <div class="stats">
        <div class="stat"><div class="n">${pct(counts.completed, total)}%</div><div class="l">Completed (${counts.completed}/${total})</div></div>
        <div class="stat"><div class="n">${counts['in-progress']}</div><div class="l">In progress</div></div>
        <div class="stat"><div class="n">${counts['needs-revision']}</div><div class="l">Needs revision</div></div>
        <div class="stat"><div class="n">${written}/${total}</div><div class="l">Chapters written</div></div>
      </div>
      ${last && HB.byId[last] ? `<p><a class="btn primary" href="#/${last}">Continue: ${esc(HB.byId[last].title)}</a></p>` : ''}
      <p class="muted small">Status updates itself: a chapter becomes <em>In progress</em> after about 15 seconds of reading and
      <em>Completed</em> when you reach the end after a reasonable reading time. Click any status dot to override.</p>
      <h2>Modules</h2>
      <div class="modules">${HB.modules.map((m) => {
        const c = m.chapters.filter((x) => HB.progress.get(x.id) === 'completed').length;
        const p = pct(c, m.chapters.length);
        const w = m.chapters.filter((x) => x.ready).length;
        return `<a class="module-card" href="#/${m.chapters[0].id}">
          <div class="mc-title">${esc(m.title)}</div>
          <div class="muted small">${esc(m.desc)}</div>
          <div class="bar"><div style="width:${p}%"></div></div>
          <div class="muted small">${c}/${m.chapters.length} completed · ${w} written</div></a>`;
      }).join('')}</div>
      ${inProgress.length ? `<h2>In progress</h2><ul class="plain">${inProgress.map(chapterRow).join('')}</ul>` : ''}
      ${revision.length ? `<h2>Needs revision</h2><ul class="plain">${revision.map(chapterRow).join('')}</ul>` : ''}
      <h2>Backup</h2>
      <p class="muted small">Progress lives in this browser's localStorage. Export it before clearing browser data or switching devices.</p>
      <p><button class="btn" id="export-btn">Export progress</button>
      <button class="btn" id="import-btn">Import progress</button>
      <button class="btn danger" id="reset-btn">Reset all</button></p>`;
    $('#export-btn').addEventListener('click', () => {
      const blob = new Blob([HB.progress.exportJSON()], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'handbook-progress.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    $('#import-btn').addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file'; inp.accept = 'application/json';
      inp.onchange = async () => {
        try { HB.progress.importJSON(await inp.files[0].text()); } catch (e) { alert('Invalid progress file.'); }
      };
      inp.click();
    });
    $('#reset-btn').addEventListener('click', () => {
      if (confirm('Clear all progress, reading history and bookmarks?')) HB.progress.reset();
    });
  }

  function showBookmarks() {
    leaveChapter();
    document.title = 'Bookmarks | Backend Handbook';
    const list = HB.progress.bookmarks().map((id) => HB.byId[id]).filter(Boolean);
    contentEl.innerHTML = '<h1>Bookmarks</h1>' + (list.length
      ? `<ul class="plain">${list.map(chapterRow).join('')}</ul>`
      : '<p class="muted">No bookmarks yet. Use the ☆ button on any chapter, or press <kbd>b</kbd>.</p>');
  }

  function showNotFound() {
    leaveChapter();
    contentEl.innerHTML = '<h1>Not found</h1><p>No such chapter. Go to the <a href="#/dashboard">dashboard</a>.</p>';
  }

  /* ---------- Router ---------- */
  function route() {
    closeNav();
    closeStatusPop();
    const h = location.hash.replace(/^#\/?/, '');
    if (!h || h === 'dashboard') return showDashboard();
    if (h === 'bookmarks') return showBookmarks();
    const ch = HB.byId[h];
    if (ch) return showChapter(ch);
    showNotFound();
  }
  window.addEventListener('hashchange', route);

  // Re-render status-dependent UI when progress changes, without reloading content.
  document.addEventListener('hb:progress', () => {
    const h = location.hash.replace(/^#\/?/, '');
    renderSidebar();
    if (currentId) {
      const ch = HB.byId[currentId];
      renderMeta(ch);
      if (!contentEl.classList.contains('is-loading')) renderEndCard(ch);
    } else if (!h || h === 'dashboard') showDashboard();
    else if (h === 'bookmarks') showBookmarks();
  });

  // Mermaid follows the site theme. Only diagrams re-render; the chapter stays in place.
  document.addEventListener('hb:theme', () => {
    if (currentId && HB.byId[currentId].ready && !contentEl.classList.contains('is-loading')) renderMermaid(true);
  });

  /* ---------- Delegated content clicks ---------- */
  document.addEventListener('click', (e) => {
    const toc = e.target.closest('#toc a[data-target]');
    if (toc) { e.preventDefault(); scrollToAnchor(toc.dataset.target); return; }

    const a = e.target.closest('#content a');
    if (!a) return;
    if (a.dataset.local) { e.preventDefault(); scrollToAnchor(a.dataset.local); return; }
    if (a.dataset.anchor) {
      const target = (a.getAttribute('href') || '').replace(/^#\//, '');
      if (target === currentId) { e.preventDefault(); scrollToAnchor(a.dataset.anchor); }
      else pendingAnchor = a.dataset.anchor;
    }
  });

  /* ---------- Sidebar: collapsible on desktop, drawer on mobile ---------- */
  const overlay = $('#overlay');
  function closeNav() { document.body.classList.remove('nav-open'); }
  function toggleSidebar() {
    if (mobileQuery.matches) { document.body.classList.toggle('nav-open'); return; }
    const collapsed = root.classList.toggle('sb-collapsed');
    try { localStorage.setItem('hb.sidebar', collapsed ? 'collapsed' : 'open'); } catch (e) {}
  }
  $('#menu-btn').addEventListener('click', toggleSidebar);
  overlay.addEventListener('click', closeNav);

  $('#theme-btn').addEventListener('click', () => HB.theme.toggle());

  /* ---------- Search UI ---------- */
  const input = $('#search-input');
  const box = $('#search-results');
  let timer = null;
  let searchSeq = 0;

  function hideResults() { box.hidden = true; }

  async function runSearch() {
    const q = input.value.trim();
    if (!q) { hideResults(); return; }
    const seq = ++searchSeq;
    box.innerHTML = '<div class="r-empty"><span class="spinner"></span> Searching…</div>';
    box.hidden = false;
    const res = await HB.search.query(q);
    if (seq !== searchSeq) return;
    box.innerHTML = res.length ? res.map((r) =>
      `<a href="#/${r.ch.id}" data-anchor="${esc(r.anchor)}">
        <div class="r-title">${esc(r.ch.title)}${r.anchor ? ` <span class="muted">› ${esc(r.heading)}</span>` : ''}</div>
        ${r.snippet ? `<div class="r-snip">${r.snippet}</div>` : `<div class="r-snip muted">${esc(r.ch.module.title)}${r.ch.ready ? '' : ' · planned'}</div>`}
      </a>`).join('') : '<div class="r-empty">No results</div>';
    box.hidden = false;
  }

  input.addEventListener('focus', () => HB.search.warm());
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 150); });
  box.addEventListener('click', (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    const target = a.getAttribute('href').replace(/^#\//, '');
    if (a.dataset.anchor) {
      if (target === currentId) { e.preventDefault(); scrollToAnchor(a.dataset.anchor); }
      else pendingAnchor = a.dataset.anchor;
    }
    hideResults();
    input.value = '';
    input.blur();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { hideResults(); input.blur(); }
    if (e.key === 'Enter') { const first = $('a', box); if (first) first.click(); }
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('.search')) hideResults(); });

  /* ---------- Keyboard shortcuts ---------- */
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) return;
    if (e.key === 'Escape' && !popEl.hidden) { closeStatusPop(); return; }
    if (!popEl.hidden) return;
    if (e.key === '/') { e.preventDefault(); input.focus(); }
    else if (e.key === '[') { e.preventDefault(); toggleSidebar(); }
    else if (e.key === 'b' && currentId) { HB.progress.toggleBookmark(currentId); }
    else if (e.key === 's' && currentId) {
      const chip = $('.status-chip', metaEl);
      if (chip) { e.preventDefault(); openStatusPop(currentId, chip); }
    }
  });

  window.addEventListener('beforeunload', () => tracker.stop());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && currentId) {
      // Persist reading stats when the tab is hidden; the tracker keeps running when it returns.
      const r = HB.progress.reading(currentId);
      HB.progress.saveReading(currentId, { pct: Math.max(r.pct, tracker.pct()), sec: r.sec });
    }
  });

  /* ---------- Boot ---------- */
  route();
})();
