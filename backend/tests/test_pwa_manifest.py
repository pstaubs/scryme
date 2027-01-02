"""The web app manifest: served from /static with the manifest MIME type, carrying the fields
PWA clients need, and linked from the shared <head>. (The <meta name="theme-color"> tag next to
it is dynamic — it follows the visitor's scryme_theme cookie; see tests/test_theme_cookie.py.)"""

import json

from src.config import get_settings


async def test_manifest_is_served_with_the_manifest_mime(client):
    # Browsers reject a manifest served as anything other than application/manifest+json, and
    # Starlette's StaticFiles only guesses that right because mimetypes knows the extension.
    resp = await client.get("/static/manifest.webmanifest")
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("application/manifest+json")


async def test_manifest_has_the_fields_pwa_clients_need(client):
    manifest = json.loads((await client.get("/static/manifest.webmanifest")).text)
    assert manifest["name"] == "scryme"
    assert manifest["short_name"]
    # Root-relative, never absolute: scryme is self-hosted on arbitrary hosts and ports.
    assert manifest["start_url"] == "/"
    # Explicit, because the manifest lives under /static/ — the default scope would be that
    # directory and the standalone app could not navigate to the rest of the site.
    assert manifest["scope"] == "/"
    assert manifest["display"] == "standalone"
    # The default trop-orange-dark palette background (#0b0014), so the splash blends in. The
    # manifest is static — installed PWAs read its theme_color, not the dynamic meta tag.
    assert manifest["background_color"] == "#0b0014"
    assert manifest["theme_color"] == "#0b0014"


async def test_pages_link_the_manifest(client):
    resp = await client.get("/")
    assert resp.status_code == 200
    assert 'href="/static/manifest.webmanifest"' in resp.text


async def test_manifest_stays_open_when_a_token_is_set(client, monkeypatch):
    # "Add to home screen" can be tapped before any session exists; like /sw.js it must not 401.
    monkeypatch.setattr(get_settings(), "api_token", "s3cret-token")
    assert (await client.get("/static/manifest.webmanifest")).status_code == 200
