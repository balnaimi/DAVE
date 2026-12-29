/* DAVE website — English by default, Arabic via the translation file. */
(function () {
  const html = document.documentElement;
  const root = document.getElementById('lang-toggle');
  const label = document.getElementById('lang-label');
  let ar = null;
  try {
    const saved = localStorage.getItem('dave-site-lang');
    if (saved === 'ar') html.dataset.initialLang = 'ar';
  } catch { /* storage may be unavailable */ }

  const nodes = Array.from(document.querySelectorAll('[data-i18n]'));
  const originals = new Map(nodes.map((el) => [el, el.textContent]));
  const altNodes = Array.from(document.querySelectorAll('[data-i18n-alt]'));
  const originalAlts = new Map(altNodes.map((el) => [el, el.getAttribute('alt') || '']));
  const originalTitle = document.title;
  const buttonAria = root ? root.getAttribute('aria-label') : '';

  function setLanguage(lang) {
    const isAr = lang === 'ar';
    html.lang = isAr ? 'ar' : 'en';
    html.dir = isAr ? 'rtl' : 'ltr';
    for (const el of nodes) {
      const key = el.getAttribute('data-i18n');
      el.textContent = isAr && ar && ar[key] !== undefined ? ar[key] : originals.get(el);
    }
    for (const el of altNodes) {
      const key = el.getAttribute('data-i18n-alt');
      el.setAttribute('alt', isAr && ar && ar[key] !== undefined ? ar[key] : originalAlts.get(el));
    }
    if (isAr && ar && ar['site.title']) document.title = ar['site.title'];
    else document.title = originalTitle;
    if (root) root.setAttribute('aria-label', isAr && ar && ar['language.aria'] ? ar['language.aria'] : buttonAria);
    if (label) {
      if (isAr) label.textContent = ar && ar['language.switch'] ? ar['language.switch'] : 'English';
      else label.textContent = ar && ar['language.other'] ? ar['language.other'] : 'AR';
    }
    try { localStorage.setItem('dave-site-lang', isAr ? 'ar' : 'en'); } catch { /* ignore */ }
  }

  fetch('i18n/ar.json', { cache: 'no-store' })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { ar = data; })
    .catch(() => { ar = null; })
    .finally(() => {
      const initial = html.dataset.initialLang === 'ar' ? 'ar' : 'en';
      setLanguage(ar ? initial : 'en');
      if (root) {
        root.addEventListener('click', () => setLanguage(html.lang === 'ar' ? 'en' : 'ar'));
        root.hidden = false;
      }
    });
})();
