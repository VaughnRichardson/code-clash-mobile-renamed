"""The catalogue payload every client boots from.

FastAPI-free on purpose: `app.py` serves it at /api/catalog and the in-browser
build (`browser.py`, under Pyodide) serves the same dict, so the two clients
cannot drift.
"""

from __future__ import annotations

from engine import cards as cards_mod
from engine import items as items_mod
from engine.decks import catalog_payload, starter_deck
from engine.policies import DIFFICULTIES


def full_catalog() -> dict:
    payload = catalog_payload()
    payload["items"] = items_mod.catalog_payload()
    # Ability text, so the client can explain a keyword where it is shown
    # instead of printing a bare word like "Resolve" at the player.
    payload["abilities"] = list(cards_mod.ABILITY_INFO.values())
    payload["difficulties"] = list(DIFFICULTIES)
    payload["starter_deck"] = starter_deck().to_dict()
    return payload
