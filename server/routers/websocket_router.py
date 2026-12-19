import asyncio
import json
import logging
from dataclasses import dataclass
from typing import Any, Dict, Iterable, List, Optional, Set

from fastapi import APIRouter, WebSocket, WebSocketDisconnect, status
from pydantic import ValidationError

from backend.services.vtt_service import VTTService
from server.db_async import get_database
from server.dependencies.auth import get_current_user_from_token

logger = logging.getLogger("PhyrexianForge.WebSocket")

router = APIRouter(tags=["WebSockets"])
vtt_service = VTTService()


@dataclass
class CampaignConnection:
    """One live socket plus who is sitting behind it.

    The identity is what makes targeted delivery possible: a whisper meant for a
    single hero must not travel down every other player's socket just to be
    filtered away in their browser.
    """

    websocket: WebSocket
    role: str = "player"
    character: Optional[str] = None
    user_id: Optional[str] = None

    @property
    def is_dm(self) -> bool:
        return self.role == "dm"

    def is_character(self, names: Set[str]) -> bool:
        if not self.character:
            return False
        return self.character.strip().lower() in names

    def is_user(self, user_ids: Set[str]) -> bool:
        if not self.user_id:
            return False
        return self.user_id in user_ids


class ConnectionManager:
    def __init__(self):
        # Maps campaign_id -> List of active connections
        self.active_connections: Dict[str, List[CampaignConnection]] = {}

    async def connect(
        self,
        campaign_id: str,
        websocket: WebSocket,
        role: str = "player",
        character: Optional[str] = None,
        user_id: Optional[str] = None,
    ) -> CampaignConnection:
        connection = CampaignConnection(
            websocket=websocket, role=role, character=character, user_id=user_id
        )
        self.active_connections.setdefault(campaign_id, []).append(connection)
        logger.info(
            f"WebSocket client connected to campaign channel '{campaign_id}' "
            f"(role={role}, character={character or '-'}, user_id={user_id or '-'})"
        )

        # Send presence_sync to the new connection
        online_chars = [
            conn.character
            for conn in self.active_connections[campaign_id]
            if isinstance(conn.character, str) and conn.character
        ]
        # Remove duplicates if a user has multiple tabs
        online_chars = list(set(online_chars))
        try:
            await websocket.send_json({"type": "presence_sync", "payload": online_chars})
        except Exception:
            pass

        # Broadcast online status to others
        if character:
            await self.broadcast(
                campaign_id,
                {
                    "type": "presence_update",
                    "payload": {"character": character, "status": "online"},
                },
            )

        return connection

    async def disconnect(self, campaign_id: str, websocket: WebSocket):
        connections = self.active_connections.get(campaign_id)
        if connections is not None:
            # Find the character of the disconnecting socket
            disconnecting_char = None
            for conn in connections:
                if conn.websocket is websocket:
                    disconnecting_char = conn.character
                    break

            self.active_connections[campaign_id] = [
                conn for conn in connections if conn.websocket is not websocket
            ]
            if not self.active_connections[campaign_id]:
                del self.active_connections[campaign_id]

            # Broadcast offline status
            if disconnecting_char:
                # Check if the character still has another active connection (e.g., multi-tab)
                is_still_online = any(
                    conn.character == disconnecting_char
                    for conn in self.active_connections.get(campaign_id, [])
                )

                if not is_still_online:
                    # Need to use await
                    await self.broadcast(
                        campaign_id,
                        {
                            "type": "presence_update",
                            "payload": {"character": disconnecting_char, "status": "offline"},
                        },
                    )

        logger.info(f"WebSocket client disconnected from campaign channel '{campaign_id}'")

    async def broadcast(
        self,
        campaign_id: str,
        message: dict,
        characters: Optional[Iterable[str]] = None,
        user_ids: Optional[Iterable[str]] = None,
        dm_only: bool = False,
        player_only: bool = False,
    ):
        """Fan a message out to a campaign room.

        `characters` restricts delivery to the named heroes. DM sockets always
        receive everything — the DM is the one running the table — while a socket
        that never announced a character only sees untargeted traffic.

        `user_ids` restricts delivery directly to the authenticated user IDs.

        `dm_only` is the one exception to "the DM sees everything": it means no
        player socket may see this at all.

        `player_only` sends only to non-DM sockets (e.g., redacted encounter updates).
        """
        connections = self.active_connections.get(campaign_id)
        if not connections:
            return

        targets: Optional[Set[str]] = None
        if characters is not None:
            targets = {name.strip().lower() for name in characters if name}

        target_uids: Optional[Set[str]] = None
        if user_ids is not None:
            target_uids = {str(uid) for uid in user_ids if uid}

        dead_connections: List[CampaignConnection] = []
        recipients: List[CampaignConnection] = []
        for connection in list(connections):
            if dm_only and not connection.is_dm:
                continue
            if player_only and connection.is_dm:
                continue

            # Check targeting (fail-closed when user_ids given without user_id & targets)
            if targets is not None or target_uids is not None:
                if not connection.is_dm:
                    if target_uids is not None:
                        if connection.user_id:
                            if not connection.is_user(target_uids):
                                continue
                        elif targets is None or not connection.is_character(targets):
                            continue
                    elif targets is not None:
                        if not connection.is_character(targets):
                            continue
            recipients.append(connection)

        async def _send(conn: CampaignConnection) -> None:
            try:
                await asyncio.wait_for(conn.websocket.send_json(message), timeout=5.0)
            except Exception as e:
                logger.warning(f"Error sending WebSocket message: {e}")
                dead_connections.append(conn)

        if recipients:
            await asyncio.gather(*(_send(c) for c in recipients))

        for connection in dead_connections:
            await self.disconnect(campaign_id, connection.websocket)

    async def broadcast_vtt_state(self, campaign_id: str, state: Any) -> None:
        """Concurrently send redacted/full vtt_sync payloads with send timeout & dead cleanup."""
        connections = list(self.active_connections.get(campaign_id) or [])
        if not connections:
            return
        state_dump = state.model_dump()
        dead_connections: List[CampaignConnection] = []

        async def _send_vtt(conn: CampaignConnection) -> None:
            payload = (
                state_dump
                if conn.is_dm
                else VTTService.redact_for_player(
                    state, player_character_name=conn.character
                ).model_dump()
            )
            try:
                await asyncio.wait_for(
                    conn.websocket.send_json({"type": "vtt_sync", "payload": payload}),
                    timeout=5.0,
                )
            except Exception as e:
                logger.warning(f"Error sending VTT WebSocket message: {e}")
                dead_connections.append(conn)

        await asyncio.gather(*(_send_vtt(c) for c in connections))
        for conn in dead_connections:
            await self.disconnect(campaign_id, conn.websocket)

    async def disconnect_user(self, user_id: str) -> None:
        """Closes and disconnects all active sockets for a specific user across all campaigns."""
        for campaign_id, connections in list(self.active_connections.items()):
            to_remove = [c for c in connections if c.user_id == user_id]
            for conn in to_remove:
                try:
                    await conn.websocket.close(code=status.WS_1008_POLICY_VIOLATION)
                except Exception:
                    pass
                await self.disconnect(campaign_id, conn.websocket)

    async def disconnect_campaign_member(
        self,
        campaign_id: str,
        user_id: Optional[str] = None,
        character_name: Optional[str] = None,
        owner_id: Optional[str] = None,
    ) -> None:
        """Close and disconnect sockets for a removed member/character in a campaign."""
        connections = self.active_connections.get(campaign_id)
        if not connections:
            return
        char_norm = character_name.strip().lower() if isinstance(character_name, str) else None
        to_remove = [
            c
            for c in list(connections)
            if (user_id and c.user_id == user_id)
            or (
                char_norm
                and isinstance(c.character, str)
                and c.character.strip().lower() == char_norm
                and (owner_id is None or c.user_id == owner_id)
            )
        ]
        for conn in to_remove:
            try:
                await conn.websocket.close(code=status.WS_1008_POLICY_VIOLATION)
            except Exception:
                pass
            await self.disconnect(campaign_id, conn.websocket)

    def get_online_user_ids(self) -> Set[str]:
        """Returns the set of user_ids that currently hold at least one open WebSocket."""
        uids: Set[str] = set()
        for connections in self.active_connections.values():
            for conn in connections:
                if conn.user_id:
                    uids.add(str(conn.user_id))
        return uids


manager = ConnectionManager()


@router.websocket("/ws/campaigns/{campaign_id}")
async def campaign_websocket_endpoint(
    websocket: WebSocket,
    campaign_id: str,
):
    await websocket.accept()

    # Wait for the first message to authenticate
    try:
        data = await asyncio.wait_for(websocket.receive_text(), timeout=5.0)
        payload = json.loads(data)
        if payload.get("type") != "auth":
            raise ValueError("First message must be auth")
        token = payload.get("token")
        raw_character = payload.get("character")
        character = (
            raw_character if isinstance(raw_character, str) and len(raw_character) <= 100 else None
        )
    except Exception as e:
        logger.warning(f"WebSocket auth frame failed: {e}")
        try:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        except Exception:
            pass
        return

    try:
        user = await get_current_user_from_token(token)
        if user.get("must_change_password"):
            raise ValueError("Password change required")
    except Exception as e:
        logger.warning(f"Unauthorized WebSocket connection attempt: {e}")
        try:
            await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        except Exception:
            pass
        return

    decoded_id = campaign_id

    db = await get_database()
    member = await db["campaign_members"].find_one(
        {"campaign_id": decoded_id, "user_id": user.get("id")}
    )

    if not member:
        logger.warning(f"User {user.get('id')} is not a member of campaign {decoded_id}")
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    # Use the role from the database, completely ignoring the `role` Query param
    db_role = member.get("role", "player")

    # Verify character ownership and campaign membership if provided
    verified_character = None
    if character:
        char_doc = await db["characters"].find_one(
            {"char_name": character, "owner_id": user.get("id"), "active_campaign": decoded_id}
        )
        if char_doc:
            verified_character = character
        else:
            logger.warning(
                f"User {user.get('id')} attempted to spoof character '{character}' in campaign {decoded_id}"
            )
            # We don't reject the connection, we just ignore the spoofed character
            # so they connect as a generic player/DM.

    try:
        await manager.connect(
            decoded_id,
            websocket,
            role=db_role,
            character=verified_character,
            user_id=user.get("id"),
        )
        user_id = user.get("id")
        last_ping_ts = 0.0
        while True:
            data = await websocket.receive_text()
            if len(data) > 65536:
                logger.warning("Oversized WebSocket frame dropped")
                continue
            try:
                payload = json.loads(data)
            except Exception as e:
                logger.error(f"Invalid JSON frame received on WebSocket: {e}")
                continue

            # The channel is server-authored: whispers, roll requests and results
            # all arrive through the REST endpoints, which persist them first.
            # A client frame is therefore never relayed to the room — it would let
            # any connected browser forge a message from the DM. Only the
            # heartbeat is answered, and only to the socket that sent it.
            if isinstance(payload, dict) and payload.get("type") == "ping":
                await websocket.send_json({"type": "pong"})
            elif isinstance(payload, dict) and payload.get("type") in (
                "vtt_token_move",
                "vtt_tokens_move_batch",
                "vtt_toggle",
                "vtt_add_token",
                "vtt_remove_token",
                "vtt_update_grid",
                "vtt_request_sync",
                "vtt_fog_toggle",
                "vtt_fog_reveal",
                "vtt_fog_hide",
                "vtt_fog_reveal_all",
                "vtt_fog_hide_all",
                "vtt_aoe_add",
                "vtt_aoe_remove",
                "vtt_aoe_clear",
                "vtt_annotation_add",
                "vtt_annotation_remove",
                "vtt_annotation_undo",
                "vtt_annotation_clear",
                "vtt_ping",
                "vibe_shift",
                "vtt_wall_add",
                "vtt_wall_remove",
                "vtt_door_toggle",
                "vtt_walls_clear",
                "vtt_lighting_config",
                "vtt_token_vision",
                "vtt_enemies_hide_all",
            ):
                # Handle VTT events
                try:
                    event_type = payload.get("type")
                    raw_vtt_payload = payload.get("payload")
                    vtt_payload = raw_vtt_payload if isinstance(raw_vtt_payload, dict) else {}
                    new_state = None
                    sender_label = verified_character or (
                        "DM" if db_role == "dm" else user.get("username") or "Adventurer"
                    )

                    if event_type == "vtt_request_sync":
                        sync_state = await vtt_service.get_vtt_state(db, decoded_id)
                        if sync_state:
                            payload_to_send = (
                                sync_state.model_dump()
                                if db_role == "dm"
                                else VTTService.redact_for_player(
                                    sync_state, player_character_name=verified_character
                                ).model_dump()
                            )
                            await websocket.send_json(
                                {"type": "vtt_sync", "payload": payload_to_send}
                            )
                    elif event_type == "vtt_ping":
                        now_ts = asyncio.get_running_loop().time()
                        if now_ts - last_ping_ts >= 0.4:
                            last_ping_ts = now_ts
                            ping_msg = await vtt_service.build_ping_for_campaign(
                                db, decoded_id, vtt_payload, sender_label
                            )
                            if ping_msg:
                                await manager.broadcast(
                                    decoded_id,
                                    {"type": "vtt_ping", "payload": ping_msg},
                                )
                    elif event_type == "vtt_aoe_add":
                        new_state = await vtt_service.add_aoe_template(
                            db, decoded_id, vtt_payload, user_id
                        )
                    elif event_type == "vtt_aoe_remove":
                        new_state = await vtt_service.remove_aoe_template(
                            db, decoded_id, vtt_payload.get("id"), db_role, user_id
                        )
                    elif event_type == "vtt_aoe_clear":
                        new_state = await vtt_service.clear_aoe_templates(
                            db, decoded_id, db_role, user_id
                        )
                    elif event_type == "vtt_annotation_add":
                        new_state = await vtt_service.add_annotation(
                            db, decoded_id, vtt_payload, user_id, sender_label
                        )
                    elif event_type == "vtt_annotation_remove":
                        new_state = await vtt_service.remove_annotation(
                            db, decoded_id, vtt_payload.get("id"), db_role, user_id
                        )
                    elif event_type == "vtt_annotation_undo":
                        new_state = await vtt_service.undo_annotation(
                            db, decoded_id, db_role, user_id
                        )
                    elif event_type == "vtt_annotation_clear":
                        new_state = await vtt_service.clear_annotations(
                            db, decoded_id, db_role, user_id
                        )
                    elif event_type == "vtt_token_move":
                        new_state = await vtt_service.move_token(
                            db,
                            decoded_id,
                            vtt_payload.get("token_id"),
                            vtt_payload.get("x", 0),
                            vtt_payload.get("y", 0),
                            db_role,
                            verified_character,
                        )
                    elif event_type == "vtt_token_vision":
                        new_state = await vtt_service.update_token_vision(
                            db,
                            decoded_id,
                            vtt_payload.get("token_id"),
                            vtt_payload,
                            db_role,
                            verified_character,
                        )
                    elif db_role == "dm":
                        # DM only actions
                        if event_type == "vibe_shift":
                            preset = await vtt_service.set_vibe_preset(
                                db, decoded_id, vtt_payload.get("preset")
                            )
                            await manager.broadcast(
                                decoded_id,
                                {"type": "vibe_shift", "payload": {"preset": preset}},
                            )
                        elif event_type == "vtt_wall_add":
                            new_state = await vtt_service.add_wall(db, decoded_id, vtt_payload)
                        elif event_type == "vtt_wall_remove":
                            new_state = await vtt_service.remove_wall(
                                db, decoded_id, vtt_payload.get("id")
                            )
                        elif event_type == "vtt_door_toggle":
                            new_state = await vtt_service.toggle_door(
                                db,
                                decoded_id,
                                vtt_payload.get("id"),
                                is_open=vtt_payload.get("is_open")
                                if isinstance(vtt_payload.get("is_open"), bool)
                                else None,
                            )
                        elif event_type == "vtt_walls_clear":
                            new_state = await vtt_service.clear_walls(db, decoded_id)
                        elif event_type == "vtt_lighting_config":
                            new_state = await vtt_service.set_lighting_config(
                                db,
                                decoded_id,
                                dynamic_lighting_enabled=vtt_payload.get(
                                    "dynamic_lighting_enabled"
                                ),
                                global_darkness=vtt_payload.get("global_darkness"),
                            )
                        elif event_type == "vtt_enemies_hide_all":
                            new_state = await vtt_service.set_all_enemies_hidden(
                                db, decoded_id, bool(vtt_payload.get("hidden", True))
                            )
                        elif event_type == "vtt_tokens_move_batch":
                            new_state = await vtt_service.move_tokens_batch(
                                db,
                                decoded_id,
                                vtt_payload.get("moves"),
                                db_role,
                            )
                        elif event_type == "vtt_toggle":
                            new_state = await vtt_service.toggle_vtt(
                                db, decoded_id, vtt_payload.get("is_active", False)
                            )
                        elif event_type == "vtt_add_token":
                            new_state = await vtt_service.add_token(
                                db, decoded_id, vtt_payload.get("token", {})
                            )
                        elif event_type == "vtt_remove_token":
                            new_state = await vtt_service.remove_token(
                                db, decoded_id, vtt_payload.get("token_id")
                            )
                        elif event_type == "vtt_update_grid":
                            new_state = await vtt_service.update_grid(
                                db, decoded_id, vtt_payload.get("grid", {})
                            )
                        elif event_type == "vtt_fog_toggle":
                            new_state = await vtt_service.toggle_fog(
                                db, decoded_id, vtt_payload.get("enabled", False)
                            )
                        elif event_type == "vtt_fog_reveal":
                            new_state = await vtt_service.reveal_fog(db, decoded_id, vtt_payload)
                        elif event_type == "vtt_fog_hide":
                            new_state = await vtt_service.hide_fog(db, decoded_id, vtt_payload)
                        elif event_type == "vtt_fog_reveal_all":
                            new_state = await vtt_service.reveal_all_fog(db, decoded_id)
                        elif event_type == "vtt_fog_hide_all":
                            new_state = await vtt_service.hide_all_fog(db, decoded_id)

                    if new_state:
                        await manager.broadcast_vtt_state(decoded_id, new_state)

                except ValidationError as e:
                    logger.warning(f"Invalid VTT schema payload: {e}")
                except Exception as e:
                    logger.error(f"Error processing VTT event: {e}")
            else:
                logger.debug(f"Ignoring unsolicited WebSocket frame: {payload}")
    except WebSocketDisconnect:
        pass  # Expected client disconnection
    finally:
        await manager.disconnect(decoded_id, websocket)
