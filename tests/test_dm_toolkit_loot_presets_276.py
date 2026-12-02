"""Comprehensive backend test suite for Ticket #276:
- Saved Encounter Presets CRUD, DM-only RBAC, Replace/Append load across 2014 & 2024 editions,
  and auto-spawning of hidden linked corpse loot containers
- Shared Party Treasury deposit/withdraw/claim, DM policy locking, ownership/IDOR checks,
  character encumbrance/version updates, and POST /loot/distribute with to_treasury=True
- Corpse / Container Loot: strict player redaction (hidden containers & dm_notes stripped),
  locked container protection, atomic double-claim race protection (items & coins -> 409 Conflict),
  and delete_campaign_cascade cleanup
"""

from __future__ import annotations

import asyncio
from typing import Any, Dict

import mongomock
import pytest
from fastapi.testclient import TestClient

from backend.core.schemas import CharacterSchema
from backend.services.campaign_loot_service import (
    LootServiceError,
    claim_container_currency,
    claim_container_item,
    claim_item_from_treasury,
)
from backend.services.campaign_service import delete_campaign_cascade
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.main import app
from server.rate_limiter import limiter


class _AsyncResult:
    def __init__(self, modified_count=0, matched_count=0, deleted_count=0):
        self.modified_count = modified_count
        self.matched_count = matched_count
        self.deleted_count = deleted_count


class _AsyncCursor:
    def __init__(self, cursor):
        self._cursor = cursor

    def sort(self, *args, **kwargs):
        self._cursor = self._cursor.sort(*args, **kwargs)
        return self

    async def to_list(self, length=None):
        docs = list(self._cursor)
        return docs if length is None else docs[:length]

    def __aiter__(self):
        self._iter = iter(self._cursor)
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


class _AsyncCollection:
    def __init__(self, coll):
        self._coll = coll

    async def find_one(self, query=None, projection=None):
        return self._coll.find_one(query or {}, projection)

    def find(self, query=None, projection=None):
        return _AsyncCursor(self._coll.find(query or {}, projection))

    async def insert_one(self, doc):
        return self._coll.insert_one(doc)

    async def update_one(self, query, update, upsert=False):
        res = self._coll.update_one(query, update, upsert=upsert)
        return _AsyncResult(res.modified_count, res.matched_count)

    async def update_many(self, query, update):
        res = self._coll.update_many(query, update)
        return _AsyncResult(res.modified_count, res.matched_count)

    async def delete_one(self, query):
        res = self._coll.delete_one(query)
        return _AsyncResult(deleted_count=res.deleted_count)

    async def delete_many(self, query):
        res = self._coll.delete_many(query)
        return _AsyncResult(deleted_count=res.deleted_count)

    async def find_one_and_update(self, query, update, upsert=False, return_document=None):
        return self._coll.find_one_and_update(
            query,
            update,
            upsert=upsert,
            return_document=return_document,
        )


class _AsyncDatabase:
    def __init__(self):
        self._client = mongomock.MongoClient()
        self._db = self._client["test_dm_toolkit_276"]

    def __getitem__(self, name):
        return _AsyncCollection(self._db[name])


def _seed_campaign(
    mock_db: _AsyncDatabase,
    campaign_name: str,
    *,
    edition: str = "2024 Revision (5.5e)",
) -> None:
    mock_db["campaigns"]._coll.insert_one(
        {
            "campaign_name": campaign_name,
            "owner_id": "dm-1",
            "dm_id": "dm-1",
            "party": ["hero-p1", "hero-p2"],
            "dnd_edition": edition,
        }
    )
    mock_db["campaign_members"]._coll.insert_many(
        [
            {"campaign_id": campaign_name, "user_id": "dm-1", "role": "dm"},
            {
                "campaign_id": campaign_name,
                "user_id": "player-1",
                "role": "player",
                "character_id": "hero-p1",
                "character_ids": ["hero-p1"],
            },
            {
                "campaign_id": campaign_name,
                "user_id": "player-2",
                "role": "player",
                "character_id": "hero-p2",
                "character_ids": ["hero-p2"],
            },
        ]
    )
    for cid, owner, cname, gp in [
        ("hero-p1", "player-1", "Tharion", 50),
        ("hero-p2", "player-2", "Lyra", 30),
    ]:
        doc = CharacterSchema.model_validate(
            {
                "char_id": cid,
                "owner_id": owner,
                "char_name": cname,
                "char_class": "Fighter",
                "char_level": 5,
                "race": "Human",
                "background": "Soldier",
                "armor_class": 17,
                "hp_max": 44,
                "hp_current": 44,
                "speed": 30,
                "proficiency_bonus": 3,
                "dnd_edition": edition,
                "active_campaign": campaign_name,
                "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 12, "CHA": 10},
                "currency": {"pp": 0, "gp": gp, "ep": 0, "sp": 10, "cp": 0},
                "equipment": [{"name": "Torch", "quantity": 2, "weight": 1.0}],
                "weapons": [
                    {
                        "name": "Longsword",
                        "damage_dice": "1d8",
                        "damage_type": "slashing",
                        "weight": 3.0,
                    }
                ],
                "version": 1,
            }
        ).model_dump()
        mock_db["characters"]._coll.insert_one(doc)


@pytest.fixture
def env():
    mock_db = _AsyncDatabase()
    current_user: Dict[str, Any] = {"id": "dm-1", "username": "DungeonMaster"}
    orig = app.dependency_overrides.copy()
    app.dependency_overrides[get_database] = lambda: mock_db
    app.dependency_overrides[get_current_user] = lambda: current_user
    limiter.enabled = False
    yield TestClient(app), mock_db, current_user
    app.dependency_overrides = orig
    limiter.reset()


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_encounter_presets_crud_rbac_and_load_spawns_hidden_corpse_loot(env, edition):
    client, mock_db, current_user = env
    camp = f"Ambush_{edition[:4]}"
    _seed_campaign(mock_db, camp, edition=edition)

    # Player cannot read or create presets (DM only)
    current_user.update({"id": "player-1", "username": "p1"})
    assert client.get(f"/api/v1/campaigns/{camp}/encounter-presets").status_code == 403
    assert (
        client.post(
            f"/api/v1/campaigns/{camp}/encounter-presets",
            json={"name": "Sneaky Preset", "combatants": []},
        ).status_code
        == 403
    )

    # DM creates preset with pre-seeded corpse loot
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    create_resp = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets",
        json={
            "name": "Cragmaw Road Ambush",
            "description": "Goblins hiding in the brush",
            "difficulty_hint": "Hard",
            "combatants": [
                {
                    "name": "Goblin Boss",
                    "hp": 21,
                    "max_hp": 21,
                    "ac": 17,
                    "dex": 14,
                    "cr": "1",
                    "xp": 200,
                    "loot_currency": {"gp": 18, "sp": 12},
                    "loot_items": [
                        {
                            "name": "Scimitar +1",
                            "item_type": "weapon",
                            "quantity": 1,
                            "data": {"damage_dice": "1d6", "damage_type": "slashing"},
                        }
                    ],
                    "loot_dm_notes": "Secret crypt key in boot",
                },
                {
                    "name": "Goblin",
                    "hp": 7,
                    "max_hp": 7,
                    "ac": 15,
                    "dex": 14,
                    "cr": "1/4",
                    "xp": 50,
                },
            ],
        },
    )
    assert create_resp.status_code == 201
    preset = create_resp.json()
    preset_id = preset["preset_id"]

    # List & update preset
    listed = client.get(f"/api/v1/campaigns/{camp}/encounter-presets").json()
    assert len(listed) == 1
    upd = client.put(
        f"/api/v1/campaigns/{camp}/encounter-presets/{preset_id}",
        json={"name": "Cragmaw Ambush v2"},
    )
    assert upd.status_code == 200
    assert upd.json()["name"] == "Cragmaw Ambush v2"

    # Load preset (replace + include_party=True) -> materializes 2 party + 2 monsters + 1 hidden corpse
    load_resp = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets/{preset_id}/load",
        json={"mode": "replace", "include_party": True},
    )
    assert load_resp.status_code == 200
    loaded = load_resp.json()
    assert loaded["spawned_containers_count"] == 1
    assert len(loaded["encounter"]["combatants"]) == 4
    # Verify exact edition-specific danger_indicator:
    # 2014 uses 1.5x multi-monster multiplier (375 adj XP -> "Easy"); 2024 uses 250 raw XP -> "Trivial"
    expected_danger = "Trivial" if "2024" in edition else "Easy"
    assert loaded["danger_indicator"] == expected_danger

    # Verify hidden corpse container exists for DM and is redacted for Player
    dm_containers = client.get(f"/api/v1/campaigns/{camp}/loot-containers").json()
    assert len(dm_containers) == 1
    assert dm_containers[0]["is_revealed"] is False
    assert dm_containers[0]["dm_notes"] == "Secret crypt key in boot"

    current_user.update({"id": "player-1", "username": "p1"})
    player_containers = client.get(f"/api/v1/campaigns/{camp}/loot-containers").json()
    assert player_containers == []

    # Append mode preserves existing combatants and appends new monsters without duplicating party
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    append_resp = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets/{preset_id}/load",
        json={"mode": "append", "include_party": True},
    )
    assert append_resp.status_code == 200
    assert len(append_resp.json()["encounter"]["combatants"]) == 6

    # Delete preset
    del_resp = client.delete(f"/api/v1/campaigns/{camp}/encounter-presets/{preset_id}")
    assert del_resp.status_code == 200
    assert client.get(f"/api/v1/campaigns/{camp}/encounter-presets").json() == []


def test_party_treasury_deposit_withdraw_claim_policy_and_distribute_to_treasury(env):
    client, mock_db, current_user = env
    camp = "TreasuryCamp"
    _seed_campaign(mock_db, camp, edition="2024 Revision (5.5e)")

    # 1. DM distributes loot directly into Shared Party Treasury via /loot/distribute
    dist_resp = client.post(
        f"/api/v1/campaigns/{camp}/loot/distribute",
        json={
            "to_treasury": True,
            "character_ids": [],
            "currency": {"gp": 100, "sp": 20},
            "items": [
                {"name": "Cloak of Elvenkind", "type": "item", "description": "Stealth ADV"},
                {"name": "Potion of Healing", "type": "item", "quantity": 2},
            ],
            "reason": "Dragon Hoard",
        },
    )
    assert dist_resp.status_code == 200
    body = dist_resp.json()
    assert body["to_treasury"] is True
    assert body["treasury"]["currency"]["gp"] == 100
    assert len(body["treasury"]["items"]) == 2
    cloak_id = body["treasury"]["items"][0]["item_id"]

    # 2. Player 1 deposits 20 gp + Torch from own hero sheet -> hero purse & equipment updated + version incremented
    current_user.update({"id": "player-1", "username": "p1"})
    dep_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={
            "char_id": "hero-p1",
            "currency": {"gp": 20},
            "hero_equipment_index": 0,
            "reason": "Camp supplies",
        },
    )
    assert dep_resp.status_code == 200
    assert dep_resp.json()["currency"]["gp"] == 120
    assert any(it["name"] == "Torch" for it in dep_resp.json()["items"])
    p1_after_dep = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert p1_after_dep["currency"]["gp"] == 30
    assert len(p1_after_dep["equipment"]) == 0
    assert p1_after_dep["version"] >= 2

    # 3. IDOR check: Player 1 cannot withdraw/deposit for Player 2's hero
    idor_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p2", "currency": {"gp": 10}},
    )
    assert idor_resp.status_code == 403

    # 4. DM locks player withdrawals -> player withdraw & claim return 403
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    pol_resp = client.patch(
        f"/api/v1/campaigns/{camp}/treasury/policy",
        json={"allow_player_withdraw": False},
    )
    assert pol_resp.status_code == 200
    assert pol_resp.json()["allow_player_withdraw"] is False

    current_user.update({"id": "player-1", "username": "p1"})
    assert (
        client.post(
            f"/api/v1/campaigns/{camp}/treasury/withdraw",
            json={"char_id": "hero-p1", "currency": {"gp": 10}},
        ).status_code
        == 403
    )
    assert (
        client.post(
            f"/api/v1/campaigns/{camp}/treasury/claim-item",
            json={"item_id": cloak_id, "char_id": "hero-p1"},
        ).status_code
        == 403
    )

    # 5. DM unlocks -> Player 1 withdraws 25 gp & claims Cloak; Player 2 trying to claim same item gets 409
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    client.patch(
        f"/api/v1/campaigns/{camp}/treasury/policy",
        json={"allow_player_withdraw": True},
    )

    current_user.update({"id": "player-1", "username": "p1"})
    w_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p1", "currency": {"gp": 25}},
    )
    assert w_resp.status_code == 200
    assert w_resp.json()["currency"]["gp"] == 95
    assert mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})["currency"]["gp"] == 55

    claim_ok = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": cloak_id, "char_id": "hero-p1"},
    )
    assert claim_ok.status_code == 200

    current_user.update({"id": "player-2", "username": "p2"})
    claim_dup = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": cloak_id, "char_id": "hero-p2"},
    )
    assert claim_dup.status_code == 409

    # Over-withdrawal returns 409
    over_w = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p2", "currency": {"gp": 999}},
    )
    assert over_w.status_code == 409


def test_corpse_container_redaction_locking_atomic_race_and_cascade_cleanup(env):
    client, mock_db, current_user = env
    camp = "CorpseCamp"
    _seed_campaign(mock_db, camp, edition="2014 Edition")

    # DM creates a hidden corpse container
    created = client.post(
        f"/api/v1/campaigns/{camp}/loot-containers",
        json={
            "name": "Lich Phylactery Chest",
            "kind": "chest",
            "is_revealed": False,
            "is_locked": True,
            "dm_notes": "Glyph of Warding DC 17",
            "currency": {"pp": 5, "gp": 200},
            "items": [
                {
                    "name": "Flame Tongue",
                    "item_type": "weapon",
                    "quantity": 1,
                    "data": {"damage_dice": "1d8", "damage_type": "slashing"},
                },
                {"name": "Ruby Gem", "item_type": "equipment", "quantity": 1},
            ],
        },
    )
    assert created.status_code == 201
    cid = created.json()["container_id"]
    sword_id = created.json()["items"][0]["item_id"]
    gem_id = created.json()["items"][1]["item_id"]

    # Hidden: Player sees nothing and cannot claim (404, no existence leak)
    current_user.update({"id": "player-1", "username": "p1"})
    assert client.get(f"/api/v1/campaigns/{camp}/loot-containers").json() == []
    assert (
        client.post(
            f"/api/v1/campaigns/{camp}/loot-containers/{cid}/claim-item",
            json={"item_id": sword_id, "target": "character", "char_id": "hero-p1"},
        ).status_code
        == 404
    )

    # Reveal while still locked: Player sees container WITHOUT dm_notes, but claim is 403
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    client.patch(f"/api/v1/campaigns/{camp}/loot-containers/{cid}", json={"is_revealed": True})

    current_user.update({"id": "player-1", "username": "p1"})
    p_list = client.get(f"/api/v1/campaigns/{camp}/loot-containers").json()
    assert len(p_list) == 1
    assert p_list[0]["dm_notes"] == ""
    assert (
        client.post(
            f"/api/v1/campaigns/{camp}/loot-containers/{cid}/claim-item",
            json={"item_id": sword_id, "target": "character", "char_id": "hero-p1"},
        ).status_code
        == 403
    )

    # Unlock container -> concurrent double-claim race on Flame Tongue & Coins: exactly 1 succeeds, 1 gets 409!
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    client.patch(f"/api/v1/campaigns/{camp}/loot-containers/{cid}", json={"is_locked": False})

    async def _race_item_claims():
        return await asyncio.gather(
            claim_container_item(mock_db, camp, cid, sword_id, is_dm=False),
            claim_container_item(mock_db, camp, cid, sword_id, is_dm=False),
            return_exceptions=True,
        )

    item_results = asyncio.run(_race_item_claims())
    successes = [r for r in item_results if not isinstance(r, Exception)]
    conflicts = [
        r for r in item_results if isinstance(r, LootServiceError) and r.status_code == 409
    ]
    assert len(successes) == 1
    assert len(conflicts) == 1

    async def _race_coin_claims():
        return await asyncio.gather(
            claim_container_currency(mock_db, camp, cid, take_all=True, is_dm=False),
            claim_container_currency(mock_db, camp, cid, take_all=True, is_dm=False),
            return_exceptions=True,
        )

    coin_results = asyncio.run(_race_coin_claims())
    coin_ok = [r for r in coin_results if not isinstance(r, Exception)]
    coin_409 = [r for r in coin_results if isinstance(r, LootServiceError) and r.status_code == 409]
    assert len(coin_ok) == 1
    assert len(coin_409) == 1

    # Player moves remaining Ruby Gem straight to Shared Party Treasury, then races on treasury claim
    current_user.update({"id": "player-2", "username": "p2"})
    to_tr = client.post(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}/claim-item",
        json={"item_id": gem_id, "target": "treasury", "char_id": "hero-p2"},
    )
    assert to_tr.status_code == 200
    tr_items = to_tr.json()["treasury"]["items"]
    assert len(tr_items) == 1
    tr_gem_id = tr_items[0]["item_id"]

    async def _race_treasury_claim():
        return await asyncio.gather(
            claim_item_from_treasury(mock_db, camp, tr_gem_id, actor="Tharion", is_dm=False),
            claim_item_from_treasury(mock_db, camp, tr_gem_id, actor="Lyra", is_dm=False),
            return_exceptions=True,
        )

    tr_results = asyncio.run(_race_treasury_claim())
    assert len([r for r in tr_results if not isinstance(r, Exception)]) == 1
    assert (
        len([r for r in tr_results if isinstance(r, LootServiceError) and r.status_code == 409])
        == 1
    )

    # Cascade delete cleans up presets, treasury, and containers
    mock_db["campaign_encounter_presets"]._coll.insert_one(
        {"preset_id": "p-del", "campaign_name": camp, "name": "Temp"}
    )
    asyncio.run(delete_campaign_cascade(mock_db, camp, broadcast=False))
    assert mock_db["campaign_encounter_presets"]._coll.count_documents({"campaign_name": camp}) == 0
    assert mock_db["campaign_party_treasuries"]._coll.count_documents({"campaign_name": camp}) == 0
    assert mock_db["campaign_loot_containers"]._coll.count_documents({"campaign_name": camp}) == 0


def test_deposit_partial_failure_rollback_and_treasury_200_item_cap(env):
    client, mock_db, current_user = env
    camp = "RollbackCapCamp"
    _seed_campaign(mock_db, camp, edition="2024 Revision (5.5e)")

    # 1. Dual item index (both equipment & weapon) is rejected with 400
    current_user.update({"id": "player-1", "username": "p1"})
    dual_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_equipment_index": 0, "hero_weapon_index": 0},
    )
    assert dual_resp.status_code == 400

    # 2. Insufficient coins + item deposit fails with 409 WITHOUT destroying hero's item
    fail_coins_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={
            "char_id": "hero-p1",
            "currency": {"gp": 9999},
            "hero_equipment_index": 0,
        },
    )
    assert fail_coins_resp.status_code == 409
    hero_after_409 = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert len(hero_after_409["equipment"]) == 1
    assert hero_after_409["equipment"][0]["name"] == "Torch"
    assert hero_after_409["currency"]["gp"] == 50

    # 3. Fill treasury to 200 items -> 201st deposit returns 400 AND rolls back hero coins & item
    mock_db["campaign_party_treasuries"]._coll.insert_one(
        {
            "campaign_name": camp,
            "currency": {"pp": 0, "gp": 0, "ep": 0, "sp": 0, "cp": 0},
            "items": [
                {
                    "item_id": f"cap-item-{i}",
                    "name": f"Trinket {i}",
                    "item_type": "equipment",
                    "quantity": 1,
                    "data": {},
                }
                for i in range(200)
            ],
            "allow_player_withdraw": True,
            "ledger": [],
        }
    )
    cap_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={
            "char_id": "hero-p1",
            "currency": {"gp": 10},
            "hero_equipment_index": 0,
        },
    )
    assert cap_resp.status_code == 400
    hero_after_cap = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert hero_after_cap["currency"]["gp"] == 50
    assert len(hero_after_cap["equipment"]) == 1
    assert hero_after_cap["equipment"][0]["name"] == "Torch"

    # 4. GET /treasury still succeeds cleanly (never 500 bricks) and /loot/distribute returns 400 on cap
    assert client.get(f"/api/v1/campaigns/{camp}/treasury").status_code == 200
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    dist_cap = client.post(
        f"/api/v1/campaigns/{camp}/loot/distribute",
        json={
            "to_treasury": True,
            "character_ids": [],
            "items": [{"name": "Overflow Gem", "type": "item"}],
        },
    )
    assert dist_cap.status_code == 400

    # 5. /loot/distribute with to_treasury=True rejects non-item/weapon homebrew (e.g. spell)
    from bson import ObjectId

    spell_oid = ObjectId()
    mock_db["homebrew_content"]._coll.insert_one(
        {
            "_id": spell_oid,
            "campaign_id": camp,
            "homebrew_type": "spell",
            "name": "Arcane Blast",
            "level": 2,
            "school": "Evocation",
            "casting_time": "1 action",
            "range": "60 feet",
            "components": "V, S",
            "duration": "Instantaneous",
            "description": "Deals force damage.",
        }
    )
    spell_resp = client.post(
        f"/api/v1/campaigns/{camp}/loot/distribute",
        json={
            "to_treasury": True,
            "character_ids": [],
            "homebrew_item_ids": [str(spell_oid)],
        },
    )
    assert spell_resp.status_code == 400


def test_hero_item_transfer_resets_equipped_attuned_recalculates_ac_and_weapon_stats(env):
    client, mock_db, current_user = env
    camp = "RulesIntegrityCamp"
    _seed_campaign(mock_db, camp, edition="2014 Edition")

    # Give Hero 1 equipped Plate Armor (AC 18) and attuned Ring of Protection (+1 AC)
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p1"},
        {
            "$set": {
                "stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                "base_stats": {"STR": 16, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                "proficiency_bonus": 2,
                "armor_class": 18,
                "equipment": [
                    {
                        "name": "Plate Armor",
                        "quantity": 1,
                        "weight": 65,
                        "equipped": True,
                        "attuned": True,
                        "ac_bonus": 18,
                    }
                ],
                "weapons": [
                    {
                        "name": "Longsword",
                        "damage_dice": "1d8",
                        "damage_type": "slashing",
                        "attack_bonus": "+99",
                        "damage_bonus": "+99",
                        "equipped": True,
                        "proficient": True,
                    }
                ],
            }
        },
    )
    # Give Hero 2 STR 18 (+4), prof +2, and null currency to test currency dict init & weapon math
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p2"},
        {
            "$set": {
                "stats": {"STR": 18, "DEX": 10, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                "proficiency_bonus": 2,
                "currency": None,
                "equipment": [],
                "weapons": [],
            }
        },
    )

    # Hero 1 deposits equipped Plate Armor -> Hero 1 AC drops from 18 to unarmored (10 + DEX 1 = 11)
    current_user.update({"id": "player-1", "username": "p1"})
    dep_armor = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_equipment_index": 0},
    )
    assert dep_armor.status_code == 200
    plate_id = dep_armor.json()["items"][0]["item_id"]
    assert dep_armor.json()["items"][0]["data"]["equipped"] is False
    assert dep_armor.json()["items"][0]["data"]["attuned"] is False
    p1_after_armor = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert p1_after_armor["armor_class"] == 11

    # Hero 1 deposits Longsword with stale +99 bonus
    dep_sword = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_weapon_index": 0},
    )
    assert dep_sword.status_code == 200
    sword_id = next(it["item_id"] for it in dep_sword.json()["items"] if it["name"] == "Longsword")

    # Hero 2 claims Plate Armor -> arrives unequipped & unattuned with resolved_weight_lb
    current_user.update({"id": "player-2", "username": "p2"})
    cl_armor = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": plate_id, "char_id": "hero-p2"},
    )
    assert cl_armor.status_code == 200
    p2_after_armor = mock_db["characters"]._coll.find_one({"char_id": "hero-p2"})
    claimed_plate = p2_after_armor["equipment"][0]
    assert claimed_plate["equipped"] is False
    assert claimed_plate["attuned"] is False
    assert claimed_plate.get("resolved_weight_lb", 0) > 0

    # Hero 2 (Level 5, PB +3, STR 18 +4) claims Longsword -> attack_bonus recalculated to +7, NOT +99
    cl_sword = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": sword_id, "char_id": "hero-p2"},
    )
    assert cl_sword.status_code == 200
    p2_after_sword = mock_db["characters"]._coll.find_one({"char_id": "hero-p2"})
    claimed_sword = p2_after_sword["weapons"][0]
    assert claimed_sword.get("equipped", False) is False
    assert claimed_sword["attack_bonus"] == "+7"
    assert claimed_sword["damage_bonus"] == "+4"
    assert claimed_sword.get("resolved_weight_lb", 0) > 0

    # Hero 2 with currency=None can still withdraw coins without crashing
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    client.post(f"/api/v1/campaigns/{camp}/treasury/deposit", json={"currency": {"gp": 40}})
    current_user.update({"id": "player-2", "username": "p2"})
    w_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p2", "currency": {"gp": 15}},
    )
    assert w_resp.status_code == 200
    p2_after_gp = mock_db["characters"]._coll.find_one({"char_id": "hero-p2"})
    assert p2_after_gp["currency"]["gp"] == 15


def test_hidden_container_dm_claim_does_not_leak_to_players_and_deduplicates_item_ids(
    env, monkeypatch
):
    client, mock_db, current_user = env
    camp = "SpoilerGuardCamp"
    _seed_campaign(mock_db, camp, edition="2024 Revision (5.5e)")

    created = client.post(
        f"/api/v1/campaigns/{camp}/loot-containers",
        json={
            "name": "Secret Assassin Corpse",
            "kind": "corpse",
            "is_revealed": False,
            "dm_notes": "Carries poison vial",
            "currency": {"gp": 30},
            "items": [{"name": "Assassin Dagger", "item_type": "weapon", "quantity": 1}],
        },
    )
    assert created.status_code == 201
    cid = created.json()["container_id"]

    # PATCH with duplicate item_ids -> backend regenerates unique item_id so later $pull only removes one
    patch_resp = client.patch(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}",
        json={
            "items": [
                {"item_id": "dup-id", "name": "Dagger A", "item_type": "weapon", "quantity": 1},
                {"item_id": "dup-id", "name": "Dagger B", "item_type": "weapon", "quantity": 1},
            ]
        },
    )
    assert patch_resp.status_code == 200
    patched_items = patch_resp.json()["items"]
    assert len(patched_items) == 2
    assert patched_items[0]["item_id"] != patched_items[1]["item_id"]

    # Capture WS broadcasts during DM claim on hidden container -> loot_claimed MUST be dm_only=True
    broadcast_calls = []

    async def _fake_broadcast(campaign_name, message, dm_only=False, player_only=False, **kwargs):
        broadcast_calls.append(
            (campaign_name, message, {"dm_only": dm_only, "player_only": player_only, **kwargs})
        )

    from server.routers import websocket_router

    monkeypatch.setattr(websocket_router.manager, "broadcast", _fake_broadcast)

    claim_resp = client.post(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}/claim-item",
        json={"item_id": patched_items[0]["item_id"], "target": "treasury"},
    )
    assert claim_resp.status_code == 200

    claim_curr_resp = client.post(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}/claim-currency",
        json={"target": "treasury", "take_all": True},
    )
    assert claim_curr_resp.status_code == 200

    claimed_events = [
        (msg, kw) for _, msg, kw in broadcast_calls if msg.get("type") == "loot_claimed"
    ]
    assert len(claimed_events) == 2
    for msg, kw in claimed_events:
        assert kw.get("dm_only") is True

    # Hidden container name MUST NOT leak into public Party Treasury ledger!
    treasury_doc = client.get(f"/api/v1/campaigns/{camp}/treasury").json()
    for entry in treasury_doc["ledger"]:
        assert "Secret Assassin Corpse" not in entry["summary"]
        assert entry["action"] == "dm_grant"

    # Optimistic expected_version CAS prevents DM Edit modal from resurrecting looted items
    current_ver = claim_curr_resp.json()["container"]["version"]
    assert current_ver >= 3
    stale_patch = client.patch(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}",
        json={"name": "Stale Overwrite", "expected_version": 1},
    )
    assert stale_patch.status_code == 409
    fresh_patch = client.patch(
        f"/api/v1/campaigns/{camp}/loot-containers/{cid}",
        json={"name": "Renamed Secret Corpse", "expected_version": current_ver},
    )
    assert fresh_patch.status_code == 200
    assert fresh_patch.json()["version"] == current_ver + 1


def test_encounter_preset_load_2014_vs_2024_danger_indicator_divergence(env):
    """Explicitly proves 2014 multi-monster XP multiplier vs 2024 direct XP budget on preset load."""
    client, mock_db, current_user = env
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})

    # 3x CR 2 Ogres (450 XP each = 1350 raw XP) vs two Level 5 heroes
    mobs = [
        {"name": f"Ogre {i}", "hp": 59, "max_hp": 59, "ac": 11, "dex": 8, "cr": "2", "xp": 450}
        for i in range(1, 4)
    ]

    indicators = {}
    for edition, camp in (("2014 Edition", "Danger2014"), ("2024 Revision (5.5e)", "Danger2024")):
        _seed_campaign(mock_db, camp, edition=edition)
        pid = client.post(
            f"/api/v1/campaigns/{camp}/encounter-presets",
            json={"name": "Ogre Trio", "combatants": mobs},
        ).json()["preset_id"]
        res = client.post(
            f"/api/v1/campaigns/{camp}/encounter-presets/{pid}/load",
            json={"mode": "replace", "include_party": True},
        )
        assert res.status_code == 200
        indicators[edition] = res.json()["danger_indicator"]

    # 2014 multiplies 1350 * 2 = 2700 -> "Deadly"; 2024 uses raw 1350 (no multiplier) -> "Medium"
    assert indicators["2014 Edition"] == "Deadly"
    assert indicators["2024 Revision (5.5e)"] == "Medium"


@pytest.mark.parametrize("edition", ["2014 Edition", "2024 Revision (5.5e)"])
def test_weapon_transfer_proficiency_is_custom_and_donor_modifiers_reset(env, edition):
    """Fighter (STR 18, proficient) <-> Wizard (STR 10, non-proficient) + is_custom & donor mods."""
    client, mock_db, current_user = env
    camp = f"WeaponRules_{edition[:4]}"
    _seed_campaign(mock_db, camp, edition=edition)

    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p1"},
        {
            "$set": {
                "char_class": "Fighter",
                "classes": [{"class_name": "Fighter", "level": 5}],
                "dnd_edition": edition,
                "stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                "base_stats": {"STR": 18, "DEX": 12, "CON": 14, "INT": 10, "WIS": 10, "CHA": 10},
                "proficiency_bonus": 3,
                "weapons": [
                    {
                        "name": "Longsword",
                        "damage_dice": "1d8",
                        "damage_type": "slashing",
                        "attack_bonus": "+12",
                        "damage_bonus": "+9",
                        "proficient": True,
                        "is_custom": True,
                        "dm_attack_bonus_applied": 3,
                        "dm_damage_bonus_applied": 3,
                        "exhaustion_attack_penalty_applied": -2,
                        "equipped": True,
                    }
                ],
            }
        },
    )
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p2"},
        {
            "$set": {
                "char_class": "Wizard",
                "classes": [{"class_name": "Wizard", "level": 5}],
                "dnd_edition": edition,
                "stats": {"STR": 10, "DEX": 14, "CON": 12, "INT": 18, "WIS": 12, "CHA": 10},
                "base_stats": {"STR": 10, "DEX": 14, "CON": 12, "INT": 18, "WIS": 12, "CHA": 10},
                "proficiency_bonus": 3,
                "weapons": [],
            }
        },
    )

    # Fighter deposits custom-edited Longsword with donor modifiers
    current_user.update({"id": "player-1", "username": "p1"})
    dep = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_weapon_index": 0},
    )
    assert dep.status_code == 200
    sword_item = dep.json()["items"][0]
    assert sword_item["data"].get("is_custom") is False
    assert "proficient" not in sword_item["data"]
    assert "dm_attack_bonus_applied" not in sword_item["data"]

    # Wizard claims Longsword -> NOT proficient in martial Longsword, STR 10 -> +0 attack, +0 damage
    current_user.update({"id": "player-2", "username": "p2"})
    cl_wiz = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": sword_item["item_id"], "char_id": "hero-p2"},
    )
    assert cl_wiz.status_code == 200
    wiz_sword = mock_db["characters"]._coll.find_one({"char_id": "hero-p2"})["weapons"][0]
    assert wiz_sword["proficient"] is False
    assert wiz_sword["is_custom"] is False
    assert wiz_sword["attack_bonus"] == "+0"
    assert wiz_sword["damage_bonus"] == "+0"

    # Wizard deposits it back, Fighter claims it -> proficient=True, STR +4 + prof +3 = +7 attack, +4 dmg
    dep2 = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p2", "hero_weapon_index": 0},
    )
    assert dep2.status_code == 200
    sword_id_2 = dep2.json()["items"][0]["item_id"]

    current_user.update({"id": "player-1", "username": "p1"})
    cl_ftr = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": sword_id_2, "char_id": "hero-p1"},
    )
    assert cl_ftr.status_code == 200
    ftr_sword = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})["weapons"][0]
    assert ftr_sword["proficient"] is True
    assert ftr_sword["attack_bonus"] == "+7"
    assert ftr_sword["damage_bonus"] == "+4"


def test_preset_duplicate_monster_numbering_and_treasury_rollback_cleans_ledger(env, monkeypatch):
    client, mock_db, current_user = env
    camp = "NumberingRollbackCamp"
    _seed_campaign(mock_db, camp, edition="2014 Edition")

    # 1. Duplicate monsters in preset get auto-numbered & corpses use unique disambiguated names
    pid = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets",
        json={
            "name": "Goblin Pack",
            "combatants": [
                {
                    "name": "Goblin",
                    "hp": 7,
                    "max_hp": 7,
                    "ac": 15,
                    "loot_currency": {"gp": 5},
                },
                {
                    "name": "Goblin",
                    "hp": 7,
                    "max_hp": 7,
                    "ac": 15,
                    "loot_currency": {"gp": 10},
                },
            ],
        },
    ).json()["preset_id"]

    res1 = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets/{pid}/load",
        json={"mode": "replace", "include_party": False},
    )
    assert res1.status_code == 200
    names1 = [c["name"] for c in res1.json()["encounter"]["combatants"]]
    assert names1 == ["Goblin 1", "Goblin 2"]

    containers1 = client.get(f"/api/v1/campaigns/{camp}/loot-containers").json()
    assert sorted(c["name"] for c in containers1) == ["Goblin 1 Corpse", "Goblin 2 Corpse"]

    # Append same preset -> continues numbering Goblin 3, Goblin 4
    res2 = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets/{pid}/load",
        json={"mode": "append", "include_party": False},
    )
    assert res2.status_code == 200
    names2 = [c["name"] for c in res2.json()["encounter"]["combatants"]]
    assert names2 == ["Goblin 1", "Goblin 2", "Goblin 3", "Goblin 4"]

    # 2. Failed award_to_character during treasury withdraw/claim removes phantom ledger entry
    client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"currency": {"gp": 100}, "items": [{"name": "Sun Blade", "item_type": "weapon"}]},
    )
    before_tr = client.get(f"/api/v1/campaigns/{camp}/treasury").json()
    before_ledger_len = len(before_tr["ledger"])
    blade_id = before_tr["items"][0]["item_id"]

    from server.routers import campaign_loot_router

    async def _boom(*args, **kwargs):
        raise LootServiceError(500, "Simulated char credit failure")

    monkeypatch.setattr(campaign_loot_router, "award_to_character", _boom)

    current_user.update({"id": "player-1", "username": "p1"})
    w_fail = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p1", "currency": {"gp": 20}},
    )
    assert w_fail.status_code == 500

    cl_fail = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": blade_id, "char_id": "hero-p1"},
    )
    assert cl_fail.status_code == 500

    after_tr = client.get(f"/api/v1/campaigns/{camp}/treasury").json()
    assert after_tr["currency"]["gp"] == 100
    assert len(after_tr["items"]) == 1
    assert len(after_tr["ledger"]) == before_ledger_len


def test_pass3_derived_stats_party_update_weapon_qty_rarity_and_preset_hp_conditions(
    env, monkeypatch
):
    client, mock_db, current_user = env
    camp = "Pass3IntegrityCamp"
    _seed_campaign(mock_db, camp, edition="2024 Revision (5.5e)")

    # Hero 1 wears equipped Sentinel Shield (grants initiative_advantage) and has Poisoned condition
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p1"},
        {
            "$set": {
                "initiative_advantage": True,
                "conditions": ["Poisoned"],
                "equipment": [
                    {
                        "name": "Sentinel Shield",
                        "quantity": 1,
                        "weight": 6,
                        "equipped": True,
                        "attuned": False,
                    }
                ],
                "weapons": [],
            }
        },
    )

    ws_events = []

    async def _cap_broadcast(campaign_name, message, **kwargs):
        ws_events.append((campaign_name, message))

    from server.routers import websocket_router

    monkeypatch.setattr(websocket_router.manager, "broadcast", _cap_broadcast)

    # 1. Depositing equipped Sentinel Shield clears initiative_advantage AND broadcasts party_update
    # including updated currency & equipment so multi-tab clients never overwrite with stale state
    current_user.update({"id": "player-1", "username": "p1"})
    dep = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_equipment_index": 0, "currency": {"gp": 10}},
    )
    assert dep.status_code == 200
    p1_after = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert p1_after["initiative_advantage"] is False
    dep_party_ev = next(
        (
            msg["payload"]
            for _, msg in ws_events
            if msg.get("type") == "party_update" and msg["payload"].get("char_id") == "hero-p1"
        ),
        None,
    )
    assert dep_party_ev is not None
    assert dep_party_ev["currency"]["gp"] == 40
    assert dep_party_ev["equipment"] == []

    # 2. Withdrawing coins also broadcasts party_update with refreshed currency
    ws_events.clear()
    w_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/withdraw",
        json={"char_id": "hero-p1", "currency": {"gp": 5}},
    )
    assert w_resp.status_code == 200
    w_party_ev = next(
        (
            msg["payload"]
            for _, msg in ws_events
            if msg.get("type") == "party_update" and msg["payload"].get("char_id") == "hero-p1"
        ),
        None,
    )
    assert w_party_ev is not None
    assert w_party_ev["currency"]["gp"] == 45

    # Weapon stack > 20 is rejected cleanly (422) rather than silently truncated on claim
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    oversized_wpn = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"items": [{"name": "Dagger", "item_type": "weapon", "quantity": 25}]},
    )
    assert oversized_wpn.status_code == 422

    # 3. Claiming 3x Javelin weapon adds all 3 weapon copies (no dropped weapons)
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    jav_dep = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={
            "items": [
                {
                    "name": "Javelin",
                    "item_type": "weapon",
                    "quantity": 3,
                    "data": {"damage_dice": "1d6", "damage_type": "piercing"},
                }
            ]
        },
    )
    assert jav_dep.status_code == 200
    jav_id = next(it["item_id"] for it in jav_dep.json()["items"] if it["name"] == "Javelin")
    current_user.update({"id": "player-1", "username": "p1"})
    cl_jav = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": jav_id, "char_id": "hero-p1"},
    )
    assert cl_jav.status_code == 200
    p1_weapons = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})["weapons"]
    assert len([w for w in p1_weapons if w["name"] == "Javelin"]) == 3

    # 4. /loot/distribute with to_treasury=True preserves rarity on equipment items
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    dist = client.post(
        f"/api/v1/campaigns/{camp}/loot/distribute",
        json={
            "to_treasury": True,
            "character_ids": [],
            "items": [{"name": "Amulet of Health", "type": "item", "rarity": "Rare"}],
        },
    )
    assert dist.status_code == 200
    amulet = next(it for it in dist.json()["treasury"]["items"] if it["name"] == "Amulet of Health")
    assert amulet["rarity"] == "Rare"

    # 5. Preset with omitted max_hp clamps max_hp >= hp AND preserves hero conditions on load
    pr = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets",
        json={"name": "Ogre Cave", "combatants": [{"name": "Ogre", "hp": 59, "ac": 11}]},
    )
    assert pr.status_code == 201
    assert pr.json()["combatants"][0]["max_hp"] == 59
    loaded = client.post(
        f"/api/v1/campaigns/{camp}/encounter-presets/{pr.json()['preset_id']}/load",
        json={"mode": "replace", "include_party": True},
    )
    assert loaded.status_code == 200
    c_list = loaded.json()["encounter"]["combatants"]
    ogre = next(c for c in c_list if c["name"] == "Ogre")
    hero1 = next(c for c in c_list if c.get("char_id") == "hero-p1")
    assert ogre["max_hp"] == 59 and ogre["hp"] == 59
    assert hero1["conditions"] == [{"name": "Poisoned", "expiresAtRound": None}]

    # 6. Depositing a hero item that fails LootStashItemSchema (quantity=1000 > 999)
    # returns 400 cleanly BEFORE mutating MongoDB -> hero item is NOT deleted!
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p1"},
        {"$set": {"equipment": [{"name": "Ball Bearings", "quantity": 1000, "equipped": False}]}},
    )
    current_user.update({"id": "player-1", "username": "p1"})
    bb_resp = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_equipment_index": 0},
    )
    assert bb_resp.status_code == 400
    p1_intact = mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})
    assert len(p1_intact["equipment"]) == 1
    assert p1_intact["equipment"][0]["name"] == "Ball Bearings"
    assert p1_intact["equipment"][0]["quantity"] == 1000

    # 7. Claiming an official weapon without explicit damage_dice resolves SRD dice (Greataxe = 1d12)
    current_user.update({"id": "dm-1", "username": "DungeonMaster"})
    axe_dep = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"items": [{"name": "Greataxe", "item_type": "weapon", "quantity": 1}]},
    )
    assert axe_dep.status_code == 200
    axe_id = next(it["item_id"] for it in axe_dep.json()["items"] if it["name"] == "Greataxe")
    current_user.update({"id": "player-1", "username": "p1"})
    cl_axe = client.post(
        f"/api/v1/campaigns/{camp}/treasury/claim-item",
        json={"item_id": axe_id, "char_id": "hero-p1"},
    )
    assert cl_axe.status_code == 200
    axe_weapon = next(
        w
        for w in mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})["weapons"]
        if w["name"] == "Greataxe"
    )
    assert axe_weapon["damage_dice"].startswith("1d12")
    assert "slashing" in axe_weapon["damage_dice"].lower()

    # 8. Depleted hero equipment item (quantity=0) is rejected with 400 (no 0->1 duplication exploit)
    mock_db["characters"]._coll.update_one(
        {"char_id": "hero-p1"},
        {"$set": {"equipment": [{"name": "Potion of Healing", "quantity": 0, "equipped": False}]}},
    )
    dep_zero = client.post(
        f"/api/v1/campaigns/{camp}/treasury/deposit",
        json={"char_id": "hero-p1", "hero_equipment_index": 0},
    )
    assert dep_zero.status_code == 400
    assert (
        mock_db["characters"]._coll.find_one({"char_id": "hero-p1"})["equipment"][0]["quantity"]
        == 0
    )
