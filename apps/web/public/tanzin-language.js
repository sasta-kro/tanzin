(() => {
  // Pre-paint language resolution. Mirrors the detection order of the i18n
  // module: the persisted explicit choice, then the first supported browser
  // language, then English. Only the document language attribute is set
  // here; the React app owns the rendered strings.
  const storageKey = 'tanzin.language';
  const supported = ['en', 'th', 'my', 'ru'];

  function isSupported(value) {
    return typeof value === 'string' && supported.indexOf(value) !== -1;
  }

  function storedLanguage() {
    try {
      const stored = window.localStorage.getItem(storageKey);
      return isSupported(stored) ? stored : null;
    } catch {
      return null;
    }
  }

  function browserLanguage() {
    var candidates = (navigator.languages || []).concat([navigator.language]);
    for (var index = 0; index < candidates.length; index += 1) {
      if (typeof candidates[index] !== 'string') continue;
      var primary = candidates[index].split('-', 1)[0].toLowerCase();
      if (isSupported(primary)) return primary;
    }
    return null;
  }

  document.documentElement.lang = storedLanguage() || browserLanguage() || 'en';
})();
