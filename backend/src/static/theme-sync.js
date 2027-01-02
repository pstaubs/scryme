/* scryme theme sync — snapshots the theme actually in effect into the `scryme_theme` cookie.
 *
 * The cookie is the one channel that lets things *outside* the page see the visitor's palette:
 * the server (to render <meta name="theme-color">) and the service worker's offline page
 * (served from cache, with no CSS or app JS behind it). The values are read from computed
 * styles, so app.css stays the single source of truth — neither the server nor this file
 * duplicates the palette map.
 *
 * Format: mode|bg|fg|muted|accent|accent-fg, percent-encoded (same cookie conventions as
 * scryme_currency & co: path=/, one year, SameSite=Lax).
 *
 * Loaded from _head_meta.html right after the app.css <link>: a synchronous script waits for
 * pending stylesheets, so by the time this runs the pre-paint hydration snippet has applied
 * data-theme and the palette tokens are computable. The settings page re-runs this via
 * window.scrymeThemeSync() when the visitor changes the theme without reloading.
 */
(function () {
  var NAME = "scryme_theme";
  var TOKENS = ["--c-bg", "--c-fg", "--c-muted", "--c-accent", "--c-accent-fg"];
  var HEX = /^#[0-9a-f]{3,6}$/i;

  function sync() {
    try {
      var cs = getComputedStyle(document.documentElement);
      var vals = TOKENS.map(function (t) { return cs.getPropertyValue(t).trim(); });
      // Bail if the palette CSS has not loaded (or a value is not a colour): the
      // server-rendered tint and the offline page's built-in defaults cover us until then.
      if (!vals.every(function (v) { return HEX.test(v); })) return;
      var mode = /-light$/.test(document.documentElement.dataset.theme || "") ? "light" : "dark";
      var value = encodeURIComponent([mode].concat(vals).join("|"));
      var prev = (document.cookie.match(/(?:^|; )scryme_theme=([^;]+)/) || [])[1];
      if (prev !== value) {
        document.cookie = NAME + "=" + value + ";path=/;max-age=31536000;samesite=lax";
      }
      // Keep the browser-chrome tint in sync too: the server renders this meta from the cookie,
      // and this also covers the first paint and any device-local choice the server cannot see.
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", vals[3]);
    } catch (e) { /* no CSSOM or storage — leave the server-rendered defaults alone */ }
  }

  window.scrymeThemeSync = sync;
  sync();
})();
