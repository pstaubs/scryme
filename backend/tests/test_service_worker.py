"""The service-worker caching infrastructure: /sw.js serving + kill switch, the registration
snippet in the shared <head>, the offline fallback page the worker precaches, the small
allowlist of pages it saves for offline viewing, and the `offline` flag cache-served pages
flip so their bindings can grey out what needs the server."""

import re

from src.config import get_settings


async def test_sw_js_is_served_from_the_root(client):
    # Root, not /static/: a worker only controls URLs at or below the path it was served from.
    resp = await client.get("/sw.js")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/javascript")
    # A worker script must never be cached stale, or a deploy leaves clients on the old logic.
    assert resp.headers["cache-control"] == "no-cache"
    assert 'addEventListener("fetch"' in resp.text


async def test_sw_js_stays_open_when_a_token_is_set(client, monkeypatch):
    # Registration fetches /sw.js before any session exists; the login wall would break it.
    monkeypatch.setattr(get_settings(), "api_token", "s3cret-token")
    assert (await client.get("/sw.js")).status_code == 200


async def test_service_worker_can_be_switched_off(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "service_worker", False)
    assert (await client.get("/sw.js")).status_code == 404
    resp = await client.get("/")
    assert resp.status_code == 200
    assert 'navigator.serviceWorker.register("/sw.js")' not in resp.text


async def test_pages_register_the_worker_when_enabled(client):
    # _head_meta.html is shared by base.html and share_base.html, so the home page proves both.
    resp = await client.get("/")
    assert resp.status_code == 200
    assert 'navigator.serviceWorker.register("/sw.js")' in resp.text
    # Registration is guarded on a secure context: plain-http LAN visits must skip it silently.
    assert "window.isSecureContext" in resp.text


async def test_offline_page_is_a_self_contained_static_page(client):
    # The worker serves this from its precache when the server is unreachable, so it must not
    # reference app.css, fonts or any other asset that may not be cached yet.
    resp = await client.get("/static/offline.html")
    assert resp.status_code == 200
    assert "text/html" in resp.headers["content-type"]
    assert "offline" in resp.text.lower()
    for asset in ("/static/app.css", "/static/vendor/"):
        assert asset not in resp.text


async def test_sw_js_allowlists_exact_pages_for_offline_serving(client):
    # Read-mostly views only: every other URL still falls back to the offline page, because a
    # cached page that lies about live state is worse than none.
    text = (await client.get("/sw.js")).text
    m = re.search(r"OFFLINE_NAV_PAGES = new Set\(\[(.*?)\]\)", text, re.S)
    assert m, "offline navigation allowlist missing from sw.js"
    assert re.findall(r'"(/[^"]*)"', m.group(1)) == [
        "/", "/collection/stats", "/collection/decks", "/prices", "/scan", "/valuation",
    ]


async def test_sw_js_serves_the_stats_copy_for_the_collection_tab(client):
    # The bottom tab bar's Collection link is /collection, whose default tab *is* stats, and
    # /collection/stats is the clean-path alias for the same page. A copy saved under either
    # URL must serve both, or the tab lands on the generic offline page offline.
    text = (await client.get("/sw.js")).text
    m = re.search(r"OFFLINE_PAGE_ALIASES = \{(.*?)\}", text, re.S)
    assert m, "offline page alias map missing from sw.js"
    assert '"/collection": "/collection/stats"' in m.group(1)


async def test_sw_js_flips_the_offline_flag_on_served_copies(client):
    # Cache-served pages carry the banner *and* flip the page's `offline` global to true, so
    # bindings can grey out controls that need the server. Serve-time only, like the banner:
    # the stored copy stays clean, so a visit that gets back online is not marked.
    text = (await client.get("/sw.js")).text
    assert "window.offline = true" in text


async def test_pages_default_the_offline_flag_to_false(client):
    # _head_meta.html is shared by base.html and share_base.html, so the home page proves both:
    # every Alpine expression can read `offline`, false on a live page — the worker flips it
    # only on copies it serves from its cache, so the server never renders the true side.
    resp = await client.get("/")
    assert resp.status_code == 200
    assert "window.offline = false" in resp.text
    assert "window.offline = true" not in resp.text


async def test_offline_decks_actions_grey_out(client):
    # The example adoption of the flag: /collection/decks' deck actions and sort controls lead
    # to pages the worker does not save, so offline they grey out and stop receiving pointer
    # events instead of navigating into the generic offline page. The hrefs are deliberately
    # kept — the guard is visual and click-blocking, not structural.
    resp = await client.get("/collection/decks")
    assert resp.status_code == 200
    # The flag reaches every binding on the page: <body> carries the x-data scope, because
    # Alpine's boot walk only covers the subtree of x-data/x-init elements.
    assert 'x-data="{ offline: window.offline }"' in resp.text
    # The guard covers both deck actions, the sort controls and the per-deck icon/delete
    # buttons (the latter only when decks exist, hence the floor of four).
    assert resp.text.count("opacity-50 pointer-events-none': offline") >= 4
    # The links stay in place — the old inert approach of dropping their href is gone.
    assert "offline ? null" not in resp.text
    assert 'href="/decks/new"' in resp.text
    assert 'href="/decks/build"' in resp.text


async def test_saved_pages_survive_a_worker_update(client):
    # Saved pages are the visitor's offline lifeline, not a deployable asset: the HTML cache is
    # deliberately NOT named after VERSION, so a bump never deletes what a visit saved — unlike
    # the asset caches, which are renamed and dropped on every deploy. (Versioning it was a real
    # regression: the v4->v5 bump wiped every saved page and stranded offline visitors on the
    # generic page.) activate still keeps the cache, so the sweep spares it.
    text = (await client.get("/sw.js")).text
    assert 'const HTML = "scryme-html";' in text
    assert "scryme-html-v${VERSION}" not in text
    keep = re.search(r"const keep = new Set\(\[(.*?)\]\)", text, re.S)
    assert keep and "HTML" in keep.group(1)


async def test_sw_js_serves_cached_pages_without_waiting_on_the_server(client):
    # Offline browsing must not wait on a server that is not coming: while the last sign of
    # the server being unreachable is recent, navigations are answered from cache straight
    # away. A background probe at /health (open, cheap) watches for the server returning.
    text = (await client.get("/sw.js")).text
    assert "OFFLINE_MODE_WINDOW_MS" in text
    assert '"/health"' in text
    assert "PROBE_TIMEOUT_MS" in text


async def test_sw_js_offline_mode_marker_is_kept_on_activate(client):
    # The "server was unreachable recently" stamp lives in a cache of its own so it outlives
    # the worker — and it is unversioned like the HTML cache: a deploy must not reset the
    # offline belief either. activate keeps it, like every other cache.
    text = (await client.get("/sw.js")).text
    assert 'const OFFLINE_STATE = "scryme-offlinestate";' in text
    keep = re.search(r"const keep = new Set\(\[(.*?)\]\)", text, re.S)
    assert keep and "OFFLINE_STATE" in keep.group(1)


async def test_sw_js_migrates_legacy_caches_before_the_sweep(client):
    # Workers that named caches after VERSION left their saved pages in scryme-html-v<N>, which
    # the activate sweep would delete. migrateLegacyCaches runs first and moves the entries (and
    # the marker stamp) into the persistent caches, so an update lands on top of what was saved.
    text = (await client.get("/sw.js")).text
    activate = re.search(
        r'self\.addEventListener\("activate", \(event\) => \{(.*?)\n\}\)', text, re.S
    )
    assert activate
    body = activate.group(1)
    assert "migrateLegacyCaches()" in body
    assert body.index("migrateLegacyCaches()") < body.index("names.filter")
    legacy = re.search(r"const LEGACY_CACHE = (.*);", text)
    assert legacy and "html" in legacy.group(1) and "offlinestate" in legacy.group(1)


async def test_sw_js_recovery_flips_tabs_back_online(client):
    # When the server answers again the worker drops the offline stamp and tells every open
    # tab to reload, so the app flips itself back without anybody watching. "Try again" asks
    # for that check instead of reloading blind into a server that may still be down.
    text = (await client.get("/sw.js")).text
    assert "scryme-online" in text
    assert "scryme-recheck" in text
    assert "scryme-still-offline" in text
    # The banner's button no longer reloads blind via an inline onclick handler.
    assert 'onclick="location.reload()"' not in text


async def test_sw_js_offline_banner_clears_the_corner_widget(client):
    # The floating hamburger/gear is fixed top-3 right-3 (40x40, i.e. up to 52px from the
    # right edge); the banner reserves that strip with right padding so its Try again button
    # is not sitting underneath the widget.
    text = (await client.get("/sw.js")).text
    banner = re.search(r"function offlineBanner\(saved\) \{(.*?)\n\}", text, re.S)
    assert banner and "padding:.55rem 4.5rem .55rem 1rem" in banner.group(1)


async def test_offline_page_asks_the_worker_before_reloading(client):
    # The generic offline page plays by the same rules as the banner: "Try again" asks the
    # worker to check the server, and a scryme-online message reloads it when the server
    # is back. Still self-contained — the check is one inline script, no external asset.
    resp = await client.get("/static/offline.html")
    assert resp.status_code == 200
    assert "scryme-recheck" in resp.text
    assert "scryme-online" in resp.text
    assert 'onclick="location.reload()"' not in resp.text


async def test_sw_js_offline_banner_is_served_not_stored(client):
    # The warning rides on the served copy only (the cache keeps the clean page, so a visit
    # that gets back online is not marked), and the page reloads itself when the connection
    # is back. The banner markup is built inline — it must not lean on app.css, which may not
    # be cached on a first offline visit.
    text = (await client.get("/sw.js")).text
    assert "scryme-offline-banner" in text
    assert "You&rsquo;re offline" in text
    assert 'window.addEventListener("online"' in text
    banner = re.search(r"function offlineBanner\(saved\) \{(.*?)\n\}", text, re.S)
    assert banner and "app.css" not in banner.group(1)
