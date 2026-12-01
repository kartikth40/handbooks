(function () {
  window.HB = window.HB || {};

  // All handbooks share one origin (and one localStorage), so each handbook
  // namespaces its keys with HB.storagePrefix, set in its data/manifest.js.
  // The hub dashboard reads the same keys. 'hb.' is the original prefix kept
  // by the backend handbook so existing progress survives.
  const P = HB.storagePrefix || 'hb.';
  const KEYS = {
    progress: P + 'progress.v1',
    bookmarks: P + 'bookmarks.v1',
    last: P + 'last.v1',
    reading: P + 'reading.v1',
  };

  const STATES = {
    'not-started': 'Not started',
    'in-progress': 'In progress',
    'completed': 'Completed',
    'needs-revision': 'Needs revision',
  };

  const STATE_HINTS = {
    'not-started': 'Haven\u2019t opened it yet',
    'in-progress': 'Reading it now',
    'completed': 'Read to the end',
    'needs-revision': 'Come back to this',
  };

  function read(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }
  function write(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage unavailable */ }
  }

  function changed(detail) { document.dispatchEvent(new CustomEvent('hb:progress', { detail })); }

  // progress entries are stored as { s: state, at: epochMs, by: 'auto' | 'manual' }.
  // Older versions stored a bare string; normalise on read.
  function entry(all, id) {
    const v = all[id];
    if (!v) return null;
    if (typeof v === 'string') return { s: v, at: 0, by: 'manual' };
    return v;
  }

  HB.progress = {
    STATES,
    STATE_HINTS,
    get(id) {
      const e = entry(read(KEYS.progress, {}), id);
      return e && STATES[e.s] ? e.s : 'not-started';
    },
    info(id) {
      return entry(read(KEYS.progress, {}), id);
    },
    /**
     * by: 'manual' when the user picked it, 'auto' when inferred from reading.
     * A manual change resets reading stats so automatic completion needs a fresh read.
     */
    set(id, state, by = 'manual') {
      const all = read(KEYS.progress, {});
      const prev = this.get(id);
      if (state === 'not-started') delete all[id];
      else all[id] = { s: state, at: Date.now(), by };
      write(KEYS.progress, all);
      if (by === 'manual') this.resetReading(id);
      changed({ id, state, prev, by });
    },

    /* Reading stats: { pct: 0..1 max scroll depth, sec: active seconds } */
    reading(id) {
      return read(KEYS.reading, {})[id] || { pct: 0, sec: 0 };
    },
    saveReading(id, r) {
      const all = read(KEYS.reading, {});
      all[id] = { pct: Math.round(r.pct * 1000) / 1000, sec: Math.round(r.sec) };
      write(KEYS.reading, all);
    },
    resetReading(id) {
      const all = read(KEYS.reading, {});
      delete all[id];
      write(KEYS.reading, all);
    },

    isBookmarked(id) { return read(KEYS.bookmarks, []).includes(id); },
    toggleBookmark(id) {
      const list = read(KEYS.bookmarks, []);
      const i = list.indexOf(id);
      if (i >= 0) list.splice(i, 1); else list.push(id);
      write(KEYS.bookmarks, list);
      changed({ id, bookmark: true });
    },
    bookmarks() { return read(KEYS.bookmarks, []); },
    setLast(id) { write(KEYS.last, id); },
    last() { return read(KEYS.last, null); },
    reset() {
      Object.values(KEYS).forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} });
      changed({});
    },
    exportJSON() {
      return JSON.stringify({
        progress: read(KEYS.progress, {}),
        bookmarks: read(KEYS.bookmarks, []),
        reading: read(KEYS.reading, {}),
      }, null, 2);
    },
    importJSON(text) {
      const data = JSON.parse(text);
      if (data.progress && typeof data.progress === 'object') write(KEYS.progress, data.progress);
      if (Array.isArray(data.bookmarks)) write(KEYS.bookmarks, data.bookmarks);
      if (data.reading && typeof data.reading === 'object') write(KEYS.reading, data.reading);
      changed({});
    },
  };
})();
