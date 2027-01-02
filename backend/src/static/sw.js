/* scryme service worker — browser-side caching for a server-rendered app.
 *
 * What gets cached, and why it is safe:
 *   /static/*  stale-while-revalidate. Bundled libraries, fonts and CSS; versioned filenames and
 *              the ?v= query on app.css make cache keys unambiguous, and the background refresh
 *              picks up changes to files that are not fingerprinted by the next visit.
 *   /images/*  cache-first. Card images are content-addressed (the scryfall id and size are in
 *              the filename) and served immutable, so a cached copy is always the right copy.
 *   The offline page, precached at install.
 *
 * A short allowlist of pages (/, /collection/stats, /collection/decks, /prices, /scan,
 * /valuation) is the one exception for HTML: it is cached on the way past while the server is
 * reachable — network-first, so a live visit always renders fresh data. Offline, those URLs
 * serve the saved copy behind a banner that says so and stamps the date it was saved, with the
 * page's `offline` global flipped to true so its bindings can grey out what needs the server;
 * every other URL still falls back to the offline page. /collection is an alias of
 * /collection/stats — the same page under two URLs — so a copy saved under either serves both.
 * HTMX fragments are never cached: they are keyed to live server state, and a saved page whose
 * buttons silently do nothing is worse than one that says so up front.
 *
 * Offline mode is a state, not a per-request guess: the first fetch failure stamps a marker
 * (kept in a cache of its own, so it outlives the worker), and while that stamp is recent every
 * navigation is answered from cache without waiting on a server that is not coming — the saved
 * copy instantly, the offline page for everything else. Each cache-served navigation also fires
 * a background probe at /health (gated by interval, bounded by timeout); a probe that succeeds
 * clears the marker and tells every open tab to reload, so the app flips itself back to online
 * without anybody watching. "Try again" and the page's `online` event ask for the same check on
 * demand instead of reloading blind into a server that may still be down.
 *
 * Bump VERSION whenever the caching logic *or the precached content* changes: the asset caches
 * are named after it, so activate drops every entry left by a previous version. (The offline
 * page is copied into the precache at install and never refreshed, so an install with the old
 * worker would otherwise keep serving the stale copy forever.)
 *
 * The two caches holding visitor state — the saved pages and the offline marker — are
 * deliberately NOT named after VERSION: a deploy must never delete the offline lifeline a
 * visitor has built up. activate migrates versioned leftovers from pre-fix workers into them
 * before the sweep deletes them.
 */

const VERSION = "6";
const PRECACHE = `scryme-precached-v${VERSION}`;
const STATIC = `scryme-static-v${VERSION}`;
const IMAGES = `scryme-images-v${VERSION}`;
const HTML = "scryme-html";
const OFFLINE_STATE = "scryme-offlinestate";
const OFFLINE_PAGE = "/static/offline.html";
// Exact pathnames allowed to be served from cache when the server is unreachable: read-mostly
// views where a copy from the last online visit is still useful. Everything else still gets the
// offline page — a cached page that lies about live state is worse than none.
const OFFLINE_NAV_PAGES = new Set([
  "/", "/collection/stats", "/collection/decks", "/prices", "/scan", "/valuation",
]);
// Two URLs for one page: /collection is the tabbed collection view and its default tab is stats,
// which /collection/stats reaches directly. A copy saved under either URL serves both, so the
// bottom tab bar's /collection link works offline after a visit to /collection/stats.
const OFFLINE_PAGE_ALIASES = { "/collection": "/collection/stats" };
// Bound the caches so a big collection or a long browsing session cannot eat the whole disk;
// the browser evicts under storage pressure anyway, this just keeps the worker polite.
const IMAGE_CACHE_MAX = 600;
const HTML_CACHE_MAX = 24;
// How long after the last sign that the server is unreachable navigations skip the network
// altogether and are answered from cache. Long enough to cover a stretch of dead wifi, short
// enough that a server which comes back is noticed by the next visit without a probe.
const OFFLINE_MODE_WINDOW_MS = 10 * 60 * 1000;
// Background liveness probe at /health — open and costs the server nothing. At most one probe
// per interval however many pages get served, and each attempt gives up after the timeout so a
// black-holed connection cannot hold a navigation hostage.
const PROBE_INTERVAL_MS = 20 * 1000;
const PROBE_TIMEOUT_MS = 5 * 1000;

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(PRECACHE);
    try {
      await cache.add(OFFLINE_PAGE);
    } catch (err) {
      // The server was unreachable while installing: the offline page simply is not cached yet.
      console.warn("scryme sw: offline page not precached", err);
    }
    // Nothing is served stale to a live tab — a saved page only rides on a failed fetch,
    // behind its banner — so a new worker can take over without stranding old tabs.
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    await migrateLegacyCaches();
    const keep = new Set([PRECACHE, STATIC, IMAGES, HTML, OFFLINE_STATE]);
    const names = await caches.keys();
    await Promise.all(names.filter((name) => !keep.has(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

// Workers before the unversioning fix named every cache after VERSION, and activate then deleted
// the old ones — so a deploy wiped every saved page and stranded offline visitors on the generic
// page. Move anything left behind into the persistent caches first; the sweep deletes the rest.
const LEGACY_CACHE = /^scryme-(html|offlinestate)-v\d+$/;

async function migrateLegacyCaches() {
  const names = await caches.keys();
  for (const name of names) {
    const m = LEGACY_CACHE.exec(name);
    if (!m) continue;
    const target = m[1] === "html" ? HTML : OFFLINE_STATE;
    const old = await caches.open(name);
    const next = await caches.open(target);
    if (target === HTML) {
      for (const key of await old.keys()) {
        if (await next.match(key)) continue; // the persistent cache already holds this URL
        const res = await old.match(key);
        if (res) await next.put(key, res);
      }
      await trim(next, HTML_CACHE_MAX);
    } else {
      // One timestamp at stake: keep the newest stamp across the leftovers.
      const hit = await old.match(markerKey());
      if (hit) {
        const ts = parseInt(await hit.text(), 10);
        if (!isNaN(ts)) {
          const existing = await next.match(markerKey());
          const cur = existing ? parseInt(await existing.text(), 10) : null;
          if (cur === null || ts > cur) await next.put(markerKey(), new Response(String(ts)));
        }
      }
    }
    await caches.delete(name);
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  let url;
  try {
    url = new URL(request.url);
  } catch (err) {
    return; // not a URL this worker can reason about
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return;
  // Callers that ask for freshness (the scanner's manifest, for one) pass straight through.
  if (request.cache === "no-store") return;

  if (url.pathname.startsWith("/images/")) {
    event.respondWith(cacheFirst(request));
  } else if (url.pathname.startsWith("/static/")) {
    event.respondWith(staleWhileRevalidate(request));
  } else if (request.mode === "navigate") {
    event.respondWith(pageNavigation(request, url));
  }
  // Everything else — HTML fragments, htmx swaps, /api/*, /health, /scan/rt/* — is the network's.
});

async function cacheFirst(request) {
  const cache = await caches.open(IMAGES);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) {
    await cache.put(request, response.clone());
    await trim(cache, IMAGE_CACHE_MAX);
  }
  return response;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(STATIC);
  const hit = await cache.match(request);
  // Refresh in the background whether or not there was a hit: the copy served now may be stale,
  // and the visit after that gets the fresh one.
  const refresh = fetch(request)
    .then((response) => {
      if (response.ok) cache.put(request, response.clone());
      return response;
    })
    .catch(() => null);
  return hit || (await refresh) || new Response(null, { status: 504, statusText: "Offline" });
}

async function pageNavigation(request, url) {
  const allowed = offlineNavAllowed(url.pathname);
  // Offline mode: the server was unreachable moments ago. Waiting on a fetch that will
  // almost certainly fail first is the slowest possible way to show a page the cache can
  // already answer, so the answer comes from cache immediately — and a background probe
  // watches for the server coming back.
  if (await inOfflineMode()) {
    if (allowed) {
      const saved = await matchCachedPage(request, url);
      if (saved) {
        maybeProbe();
        return withOfflineBanner(saved);
      }
      // No saved copy: the network is the only chance, so try it after all.
    } else {
      maybeProbe();
      return offlinePageResponse();
    }
  }
  try {
    // Network-first even for allowlisted pages: a live visit always renders fresh data.
    const response = await fetch(request);
    // The server answered — whatever it said. Drop the offline belief and tell any tab
    // still showing a cached copy, so the app flips itself back to online.
    if ((await getOfflineMarker()) !== null) {
      await clearOfflineMarker();
      await notifyClients({ type: "scryme-online" });
    }
    if (allowed && response.ok) {
      // Keep the offline copy as fresh as the last online visit. Only 2xx is stored, so a
      // login wall or error page can never end up in the cache.
      const cache = await caches.open(HTML);
      await cache.put(request, response.clone());
      await trim(cache, HTML_CACHE_MAX);
    }
    return response;
  } catch (err) {
    await setOfflineMarker(Date.now());
    if (allowed) {
      const saved = await matchCachedPage(request, url);
      if (saved) {
        maybeProbe();
        return withOfflineBanner(saved);
      }
    }
    return offlinePageResponse();
  }
}

async function offlinePageResponse() {
  const cache = await caches.open(PRECACHE);
  const offline = await cache.match(OFFLINE_PAGE);
  if (offline) return offline;
  return new Response(
    "<h1>scryme</h1><p>You are offline and nothing has been cached yet.</p>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

// --- offline mode state ---------------------------------------------------------
// "Was the server reachable recently?" — one timestamp, in a cache of its own so it
// survives the worker being killed, plus a module-level copy so the hot path (every
// navigation) does not re-read storage on every visit.

let markerCopy; // { value: number|null } once loaded; undefined until then

function markerKey() {
  return new URL("/__offline-marker", self.location).href;
}

async function getOfflineMarker() {
  if (markerCopy) return markerCopy.value;
  let value = null;
  try {
    const cache = await caches.open(OFFLINE_STATE);
    const hit = await cache.match(markerKey());
    if (hit) {
      const ts = parseInt(await hit.text(), 10);
      if (!isNaN(ts)) value = ts;
    }
  } catch (err) {
    // Storage unavailable: assume online — the worst case is one slow navigation.
  }
  markerCopy = { value };
  return value;
}

async function setOfflineMarker(ts) {
  markerCopy = { value: ts };
  try {
    const cache = await caches.open(OFFLINE_STATE);
    await cache.put(markerKey(), new Response(String(ts)));
  } catch (err) {
    // Best effort: the in-memory copy still carries this worker's lifetime.
  }
}

async function clearOfflineMarker() {
  if (markerCopy && markerCopy.value === null) return; // already clear, nothing to do
  markerCopy = { value: null };
  try {
    const cache = await caches.open(OFFLINE_STATE);
    await cache.delete(markerKey());
  } catch (err) {
    // Best effort, same as above.
  }
}

async function inOfflineMode() {
  const ts = await getOfflineMarker();
  return ts !== null && Date.now() - ts < OFFLINE_MODE_WINDOW_MS;
}

// --- liveness probe ---------------------------------------------------------------

let lastProbeAt = 0;

async function probeHealth() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(new URL("/health", self.location), {
      signal: controller.signal,
      cache: "no-store",
    });
    return response.ok;
  } catch (err) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// One probe, two outcomes: the server answers — drop the offline stamp and reload every
// tab; it does not — re-stamp the marker, so the offline window keeps sliding while the
// server stays down and browsing stays fast.
async function probeAndRecover() {
  lastProbeAt = Date.now();
  if (await probeHealth()) {
    await clearOfflineMarker();
    await notifyClients({ type: "scryme-online" });
    return true;
  }
  await setOfflineMarker(Date.now());
  return false;
}

// Fire-and-forget from a cache-served navigation, gated so browsing ten pages does not
// mean ten probes. Never awaited by the navigation itself: the page is already on screen.
function maybeProbe() {
  const now = Date.now();
  if (now - lastProbeAt < PROBE_INTERVAL_MS) return;
  probeAndRecover();
}

// "Try again" (banner / offline page) and the page's `online` event ask for the check on
// demand instead of reloading blind: a reload into a still-dead server just lands back
// on the cached copy. The asker hears back directly; everyone else hears scryme-online.
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "scryme-recheck") return;
  event.waitUntil(recheck(event.source));
});

async function recheck(source) {
  const recovered = await probeAndRecover();
  if (!recovered && source && source.postMessage) {
    source.postMessage({ type: "scryme-still-offline" });
  }
}

async function notifyClients(message) {
  try {
    const clients = await self.clients.matchAll({ type: "window" });
    for (const client of clients) client.postMessage(message);
  } catch (err) {
    // Messaging is a convenience; never let it break the response it rides on.
  }
}

// Is this pathname cache-served when the network fails? An alias counts as its target: the two
// URLs are one page, so they share one offline fate.
function offlineNavAllowed(pathname) {
  return OFFLINE_NAV_PAGES.has(pathname) || OFFLINE_NAV_PAGES.has(OFFLINE_PAGE_ALIASES[pathname]);
}

// The saved copy for a failed navigation: the exact URL first, else any saved variant of the
// same pathname (a "/" last seen with a query string is still a better offline home than the
// generic page), else — for an alias — a variant of its target's pathname. cache.keys() lists
// in insertion order, so the newest variant is last.
async function matchCachedPage(request, url) {
  const cache = await caches.open(HTML);
  const exact = await cache.match(request);
  if (exact) return exact;
  const pathnames = [url.pathname];
  const alias = OFFLINE_PAGE_ALIASES[url.pathname];
  if (alias) pathnames.push(alias);
  const keys = await cache.keys();
  const variants = keys.filter((k) => {
    try {
      return pathnames.includes(new URL(k.url).pathname);
    } catch (err) {
      return false;
    }
  });
  if (!variants.length) return null;
  const bare = variants.find((k) => {
    try {
      return new URL(k.url).search === "";
    } catch (err) {
      return false;
    }
  });
  return cache.match(bare || variants[variants.length - 1]);
}

// Serve a saved page with a banner saying it is offline and how old it is, and with the page's
// `offline` global flipped to true. Both ride on the served copy only, never stored: the cache
// keeps the clean copy, so a visit that gets back online is not marked. Inline styles and
// script are self-contained (the CSP allows both), because app.css may not be in the cache on
// a first offline visit.
const OFFLINE_FLAG = '<script>window.offline = true;</script>';

async function withOfflineBanner(response) {
  const html = await response.text();
  const banner = offlineBanner(savedAt(response));
  const m = html.match(/<body[^>]*>/i);
  // Both app shells are flex columns, so the banner stacks on top in normal flow; a page
  // without a <body> tag gets it prepended rather than losing the warning. The flag rides the
  // same injection point: an inline script runs during parsing, before the deferred Alpine
  // bundle initialises, so every binding on the page sees the flipped value.
  const marked = m
    ? html.slice(0, m.index + m[0].length) + banner + OFFLINE_FLAG + html.slice(m.index + m[0].length)
    : banner + OFFLINE_FLAG + html;
  const headers = new Headers(response.headers);
  headers.delete("content-length"); // the body just changed size
  headers.delete("content-encoding"); // and is served decoded
  return new Response(marked, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function offlineBanner(saved) {
  const when = saved ? " &mdash; saved " + saved : "";
  return (
    '<div id="scryme-offline-banner" role="alert" style="' +
    // The right padding reserves the strip the floating hamburger/gear sits in (fixed
    // top-3 right-3, 40x40 — i.e. up to 52px from the right edge), so the Try again
    // button is never underneath the widget.
    "display:flex;align-items:center;gap:.75rem;padding:.55rem 4.5rem .55rem 1rem;background:#292524;" +
    'color:#fafaf9;border-bottom:3px solid #f59e0b;font:600 .875rem/1.4 system-ui,sans-serif;">' +
    "<span>You&rsquo;re offline" + when +
    ". This page is a copy from your last visit.</span>" +
    '<button type="button" id="scryme-offline-retry" style="' +
    "margin-left:auto;flex-shrink:0;background:#f59e0b;color:#292524;border:0;" +
    'border-radius:1rem;padding:.3rem .9rem;font:inherit;cursor:pointer;">Try again</button></div>' +
    // The button and the page's `online` event ask the worker to check the server rather
    // than reloading blind; it answers scryme-online (server is back — reload) or
    // scryme-still-offline (say so on the button for a moment). No controller (a page
    // served before the worker took over): fall back to a plain reload.
    '<script>(function () {' +
    '  var btn = document.getElementById("scryme-offline-retry");' +
    '  function setBtn(text, disabled) {' +
    '    if (btn) { btn.textContent = text; btn.disabled = disabled; }' +
    '  }' +
    '  function recheck() {' +
    '    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;' +
    '    if (!sw) { location.reload(); return; }' +
    '    setBtn("Checking\\u2026", true);' +
    '    sw.postMessage({ type: "scryme-recheck" });' +
    '    setTimeout(function () { setBtn("Try again", false); }, 7000);' +
    '  }' +
    '  if (btn) btn.addEventListener("click", recheck);' +
    '  window.addEventListener("online", recheck);' +
    '  if (navigator.serviceWorker) {' +
    '    navigator.serviceWorker.addEventListener("message", function (e) {' +
    '      if (!e.data) return;' +
    '      if (e.data.type === "scryme-online") { location.reload(); return; }' +
    '      if (e.data.type === "scryme-still-offline") {' +
    '        setBtn("Still offline", false);' +
    '        setTimeout(function () { setBtn("Try again", false); }, 2500);' +
    '      }' +
    '    });' +
    '  }' +
    '})();</script>'
  );
}

// The cached response keeps the server's Date header: "saved <when>" tells the visitor how
// stale the numbers are, in their own locale and timezone. Unparseable or missing -> no stamp.
function savedAt(response) {
  const raw = response.headers.get("date");
  if (!raw) return "";
  const d = new Date(raw);
  if (isNaN(d.getTime())) return "";
  // Only characters a formatted date needs: it is interpolated into the banner markup.
  return d.toLocaleString().replace(/[^A-Za-z0-9,:()/\s-]/g, "");
}

// Best-effort least-recently-used trim: Cache.keys() lists entries in insertion order, so dropping
// from the front evicts the oldest. Should an engine ever change that, the worst case is evicting
// a newer entry — the cache stays bounded either way.
async function trim(cache, max) {
  const keys = await cache.keys();
  if (keys.length <= max) return;
  await Promise.all(keys.slice(0, keys.length - max).map((key) => cache.delete(key)));
}
