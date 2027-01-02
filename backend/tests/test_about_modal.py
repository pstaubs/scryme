"""The mobile About modal: below md the footer is hidden and its words (Fan Content Policy,
pricing disclaimer, version) move into a modal opened from the hamburger drawer's About row.
From md up the footer renders as before and the drawer — with its About row — is hidden, so
neither half ever shows on the same screen size."""

from src import __version__
from src.templating import templates


async def test_footer_is_md_and_up_only(client):
    # Hidden by CSS, not by rendering: the markup stays in the page on mobile too, so the
    # version link keeps working on desktop and the words live on inside the modal.
    body = (await client.get("/")).text
    assert '<footer class="hidden md:block' in body


async def test_drawer_about_row_sits_under_settings(client):
    body = (await client.get("/")).text
    # The drawer's Alpine scope (navOpen) can't reach the modal's, so the row closes the drawer
    # and dispatches a window event — the same wiring the deck page's Manage row uses.
    assert "$dispatch('scryme-about')" in body
    assert "fa-solid fa-info" in body
    # Under Settings, not above it: the gear icon only appears on the drawer's Settings row.
    assert body.index("fa-solid fa-gear") < body.index("$dispatch('scryme-about')")


async def test_about_modal_is_wired_to_the_drawer_event(client):
    body = (await client.get("/")).text
    assert '@scryme-about.window="aboutOpen = true"' in body
    assert 'x-show="aboutOpen"' in body


def test_about_modal_carries_the_footer_words():
    # One copy of the words (_about_body.html) feeds both the footer and the modal — the modal
    # must say exactly what the footer said.
    html = templates.env.get_template("_about_modal.html").render()
    assert "Wizards of the Coast Fan Content Policy" in html
    assert "Absolutely no guarantee is made for any price information" in html
    assert f"scryme v{__version__}" in html
