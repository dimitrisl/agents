"""Modular Campaign sub-router package (Issue #280)."""

from server.routers.campaign import (
    chronicle_entities,
    crud,
    encounters_loot,
    party_state,
    roll_helpers,
    rolls,
    schemas,
    shared,
    vtt_scenes,
    whispers,
)

__all__ = [
    "chronicle_entities",
    "crud",
    "encounters_loot",
    "party_state",
    "roll_helpers",
    "rolls",
    "schemas",
    "shared",
    "vtt_scenes",
    "whispers",
]
