(function () {
  window.HB = window.HB || {};

  function initMermaid(theme) {
    if (typeof mermaid === 'undefined') return;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: theme === 'dark' ? 'dark' : 'default',
    });
  }

  function apply(theme) {
    document.documentElement.dataset.theme = theme;
    document.getElementById('hljs-light').disabled = theme === 'dark';
    document.getElementById('hljs-dark').disabled = theme !== 'dark';
    initMermaid(theme);
  }

  HB.theme = {
    get() { return document.documentElement.dataset.theme || 'light'; },
    set(t) {
      try { localStorage.setItem('hb.theme', t); } catch (e) {}
      apply(t);
      document.dispatchEvent(new CustomEvent('hb:theme', { detail: t }));
    },
    toggle() { this.set(this.get() === 'dark' ? 'light' : 'dark'); },
  };

  initMermaid(HB.theme.get());
})();
