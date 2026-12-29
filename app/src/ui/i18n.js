/* DAVE i18n helper: translates static DOM (data-i18n*) and exposes t(). */
(function () {
  const dict = window.DAVE_LOCALES || { en: {}, ar: {} };
  let lang = 'en';

  function t(key, vars) {
    const table = dict[lang] || dict.en;
    let text = table[key] !== undefined ? table[key] : (dict.en[key] !== undefined ? dict.en[key] : key);
    if (vars) {
      for (const k of Object.keys(vars)) text = text.split('{' + k + '}').join(String(vars[k]));
    }
    return text;
  }

  function varsOf(el) {
    try { return JSON.parse(el.getAttribute('data-i18n-vars') || '{}'); } catch { return {}; }
  }

  function apply(root) {
    const scope = root || document;
    scope.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.getAttribute('data-i18n'), varsOf(el)); });
    scope.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.getAttribute('data-i18n-title'), varsOf(el)); });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.getAttribute('data-i18n-placeholder'), varsOf(el)); });
    scope.querySelectorAll('[data-i18n-aria]').forEach((el) => { el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria'), varsOf(el))); });
  }

  function setLanguage(next) {
    lang = next === 'ar' ? 'ar' : 'en';
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    apply(document);
    try { window.dispatchEvent(new CustomEvent('dave:language', { detail: { lang } })); } catch { /* ignore */ }
  }

  window.daveI18n = { t, apply, setLanguage, getLanguage: () => lang };
  window.DAVE_SET_LANG = setLanguage;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => apply(document));
  else apply(document);
})();
