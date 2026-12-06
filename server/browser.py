"""The vs-house half of `app.py`'s socket protocol, for the in-browser build.

The artifact build has no server: the page loads this module under Pyodide and
it stands where the socket was. Same engine, same `Match`, same messages, so
blind picks and the AI's view are exactly what the server enforces. There is no
second phone to talk to, so a PvP `create` or a `join` is refused.
"""

from __future__ import annotations

import json
from typing import Callable

from engine.decks import Deck, DeckError
from engine.policies import DIFFICULTIES

from .catalog import full_catalog
from .match import Match, Player, Room, house_player

PVP_REFUSAL = ("Rooms between two phones need the live server; "
               "this copy plays the house.")


def catalog_json() -> str:
    return json.dumps(full_catalog())


class Session:
    """One page's seat. `emit` receives each outbound message as JSON text."""

    def __init__(self, emit: Callable[[str], None]) -> None:
        self._emit = emit
        self.room: Room | None = None

    async def _send(self, payload: dict) -> None:
        self._emit(json.dumps(payload))

    async def _error(self, message: str) -> None:
        await self._send({"type": "error", "message": message})

    async def handle(self, text: str) -> None:
        message = json.loads(text)
        kind = message.get("type")

        if kind == "join" or (kind == "create" and not message.get("vs_npc")):
            return await self._error(PVP_REFUSAL)

        if kind == "create":
            if self.room is not None:
                return await self._error("you are already in a room")
            try:
                deck = Deck.from_dict(message.get("deck") or {})
            except DeckError as exc:
                return await self._error(str(exc))
            difficulty = str(message.get("difficulty") or "veteran")
            if difficulty not in DIFFICULTIES:
                return await self._error(f"unknown difficulty {difficulty!r}")
            name = str(message.get("name") or "You").strip()[:20] or "You"
            room = Room("SOLO", vs_npc=True, difficulty=difficulty)
            room.add(Player(name=name, deck=deck, send=self._send))
            room.add(house_player(difficulty))
            self.room = room
            await room.broadcast_lobby()
            room.match = Match(room.players)
            await room.match.start()
            return

        if self.room is None or self.room.match is None:
            return await self._error("join a room first")

        if kind == "answer":
            try:
                await self.room.match.answer(0, message.get("value"))
            except ValueError as exc:
                await self._error(str(exc))
            return

        if kind == "replay":
            if not self.room.match.finished:
                return await self._error("no finished battle to replay")
            return await self._send({"type": "replay",
                                     "log": self.room.match.log.to_dict()})

        if kind == "ping":
            return await self._send({"type": "pong"})

        await self._error(f"unknown message type {kind!r}")
