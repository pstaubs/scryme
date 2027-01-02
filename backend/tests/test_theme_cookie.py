"""The theme choice exposed to contexts outside the page: the ``scryme_theme`` cookie that
theme-sync.js snapshots the resolved theme into, the server-rendered <meta name="theme-color">
it feeds, the settings setters that refresh it without a reload, and the offline page the
service worker serves — which must match the visitor's last theme choice too."""

import re

from src.templating import DEFAULT_THEME_COLOR, STATIC_DIR

# theme-sync.js format: mode|bg|fg|muted|accent|accent-fg, percent-encoded (prussian-dark).
PRUSSIAN_DARK_COOKIE = "dark%7C%230d2149%7C%23eef3fb%7C%23b0a08f%7C%2341bbd9%7C%2308192e"


def _with_theme_cookie(value: str) -> dict:
    # A raw Cookie header: the value must reach the server exactly as theme-sync.js wrote it
    # (percent-encoded), without httpx's cookie-jar semantics in the way.
    return {"Cookie": f"scryme_theme={value}"}


async def test_meta_theme_color_defaults_to_the_default_palette_accent(client):
    # No cookie yet (first visit): the default trop-orange-dark accent, matching app.css.
    resp = await client.get("/")
    assert resp.status_code == 200
    assert f'<meta name="theme-color" content="{DEFAULT_THEME_COLOR}"' in resp.text


async def test_meta_theme_color_follows_the_theme_cookie(client):
    resp = await client.get("/", headers=_with_theme_cookie(PRUSSIAN_DARK_COOKIE))
    assert resp.status_code == 200
    assert '<meta name="theme-color" content="#41bbd9"' in resp.text


async def test_meta_theme_color_ignores_malformed_cookie_values(client):
    # Wrong shape, non-colour accent, or something that is not even a colour grammar: fall back
    # to the default rather than trusting client input in the attribute.
    for bad in ("nonsense",
                "dark%7C%230d2149",  # too few parts
                "dark|bg|fg|muted|not-a-colour|fg",
                "light%7C%23000%7C%23111%7C%23222%7Curl(x)%7C%23444"):
        resp = await client.get("/", headers=_with_theme_cookie(bad))
        assert f'<meta name="theme-color" content="{DEFAULT_THEME_COLOR}"' in resp.text


async def test_theme_sync_script_is_served_and_loaded_after_app_css(client):
    resp = await client.get("/static/theme-sync.js")
    assert resp.status_code == 200
    # It must write the cookie (and keep the meta in sync for device-local choices).
    assert "scryme_theme" in resp.text
    page = (await client.get("/")).text
    # Right after the app.css link: a parser-inserted synchronous script blocks on pending
    # stylesheets, so the palette tokens are computable when it runs.
    assert 0 < page.index("/static/app.css") < page.index("/static/theme-sync.js")


async def test_settings_page_resyncs_the_cookie_on_theme_changes(client):
    resp = await client.get("/settings")
    assert resp.status_code == 200
    # The theme setters call the global theme-sync.js defines, so the cookie follows a change
    # made without a reload.
    assert "scrymeThemeSync" in resp.text


async def test_offline_page_rethemes_from_the_same_cookie(client):
    resp = await client.get("/static/offline.html")
    assert resp.status_code == 200
    # Reads the cookie and applies it to the CSS variables it defines inline.
    assert "scryme_theme" in resp.text
    assert "--c-accent" in resp.text
    # Defaults are the trop-orange-dark tokens, so a first offline visit still looks right.
    for token in ("#0b0014", "#ff7733"):
        assert token in resp.text


async def test_default_theme_color_matches_app_css():
    # The Python-side fallback claims to mirror the default palette; keep it honest.
    css = (STATIC_DIR / "app.css").read_text(encoding="utf-8")
    block = re.search(r'\[data-theme="trop-orange-dark"\]\s*\{([^}]*)\}', css)
    assert block, "trop-orange-dark palette not found in app.css"
    accent = re.search(r"--c-accent:\s*(#[0-9a-fA-F]{6})", block.group(1))
    assert accent and accent.group(1) == DEFAULT_THEME_COLOR
