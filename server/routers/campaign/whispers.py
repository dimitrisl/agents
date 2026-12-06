"""Campaign message feed, private whispers, and whisper moderation reports."""

import datetime
import re
import uuid
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, status
from motor.motor_asyncio import AsyncIOMotorDatabase

from backend.core.schemas import SuccessResponseSchema, WhisperReportCreateRequest
from server.db_async import get_database
from server.dependencies.auth import get_current_user
from server.dependencies.campaign import require_campaign_member
from server.routers.campaign.schemas import (
    CampaignMessagesResponse,
    WhisperRequest,
    WhisperResponse,
)
from server.routers.campaign.shared import _member_character_ids, _visible_roll_requests

router = APIRouter()


@router.get("/{name}/messages", response_model=CampaignMessagesResponse)
async def get_campaign_messages(
    name: str,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    whisper_filter: Dict[str, Any] = {"campaign_name": name, "archived_at": None}

    if member.get("role") == "player":
        my_char_ids: List[str] = list(_member_character_ids(member))
        my_char_names: List[str] = []

        for cid in list(my_char_ids):
            char_doc = await db["characters"].find_one({"char_id": cid})
            if char_doc and char_doc.get("char_name"):
                my_char_names.append(char_doc["char_name"])

        char_cursor = db["characters"].find(
            {"owner_id": current_user["id"], "active_campaign": name}
        )
        if hasattr(char_cursor, "__aiter__"):
            async for char_doc in char_cursor:
                cid = char_doc.get("char_id")
                cname = char_doc.get("char_name")
                if cid and cid not in my_char_ids:
                    my_char_ids.append(cid)
                if cname and cname not in my_char_names:
                    my_char_names.append(cname)

        player_conditions: List[Dict[str, Any]] = [
            {"recipient": "All"},
            {"sender_user_id": current_user["id"]},
            {"recipient_user_id": current_user["id"]},
        ]
        if my_char_ids:
            player_conditions.extend(
                [
                    {"sender_character_id": {"$in": my_char_ids}},
                    {"recipient_character_id": {"$in": my_char_ids}},
                ]
            )
        for cname in my_char_names:
            player_conditions.extend(
                [
                    {
                        "$and": [
                            {"sender": cname},
                            {"sender_user_id": None},
                            {"sender_character_id": None},
                        ]
                    },
                    {
                        "$and": [
                            {"recipient": cname},
                            {"recipient_user_id": None},
                            {"recipient_character_id": None},
                        ]
                    },
                ]
            )
        whisper_filter["$or"] = player_conditions

    cursor_w = db["campaign_whispers"].find(whisper_filter).sort("timestamp", -1).limit(100)
    all_whispers = []
    async for w in cursor_w:
        w.pop("_id", None)
        all_whispers.append(w)

    all_whispers.reverse()
    whispers = all_whispers

    # Compute sender_deleted and recipient_deleted flags
    uids = set()
    for w in whispers:
        if w.get("sender_user_id"):
            uids.add(w["sender_user_id"])
        if w.get("recipient_user_id"):
            uids.add(w["recipient_user_id"])

    existing_uids = set()
    if uids:
        cursor_u = db["users"].find({"id": {"$in": list(uids)}}, {"id": 1})
        if hasattr(cursor_u, "__aiter__"):
            async for u in cursor_u:
                existing_uids.add(u["id"])

    for w in whispers:
        w["sender_deleted"] = bool(
            w.get("sender_user_id") and w["sender_user_id"] not in existing_uids
        )
        w["recipient_deleted"] = bool(
            w.get("recipient_user_id") and w["recipient_user_id"] not in existing_uids
        )
        if isinstance(w.get("created_at"), datetime.datetime):
            w["created_at"] = w["created_at"].isoformat()
        if isinstance(w.get("archived_at"), datetime.datetime):
            w["archived_at"] = w["archived_at"].isoformat()

    cursor_r = (
        db["campaign_roll_requests"].find({"campaign_name": name}).sort("created_at", -1).limit(100)
    )
    roll_requests = []
    async for r in cursor_r:
        r.pop("_id", None)
        roll_requests.append(r)

    roll_requests.reverse()

    is_dm = member.get("role") == "dm"
    roll_logs: List[Dict[str, Any]] = []
    if not isinstance(db, dict) or "campaign_roll_logs" in db:
        roll_log_filter: Dict[str, Any] = {"campaign_name": name}
        if not is_dm:
            roll_log_filter["$or"] = [
                {"visibility": "public"},
                {"sender_user_id": current_user["id"]},
            ]
        cursor_logs = (
            db["campaign_roll_logs"].find(roll_log_filter).sort("created_at", -1).limit(100)
        )
        if hasattr(cursor_logs, "__aiter__"):
            try:
                async for rl in cursor_logs:
                    rl.pop("_id", None)
                    if isinstance(rl.get("created_at"), datetime.datetime):
                        rl["created_at"] = rl["created_at"].isoformat()
                    roll_logs.append(rl)
                roll_logs.reverse()
            except TypeError:
                roll_logs = []

    return {
        "campaign_name": camp["campaign_name"],
        "whispers": whispers,
        "roll_requests": _visible_roll_requests(
            roll_requests, is_dm, current_user_id=current_user["id"]
        ),
        "roll_logs": roll_logs,
    }


@router.post("/{name}/whisper", response_model=WhisperResponse)
async def send_whisper(
    name: str,
    payload: WhisperRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    sender_user_id = current_user["id"]
    sender_username = current_user.get("username")
    sender_character_id = None
    sender_character_name = None
    sender_name = "DM"

    if member.get("role") == "player":
        char_doc = None
        member_char_ids = _member_character_ids(member)
        if payload.sender_character_id:
            char_doc = await db["characters"].find_one(
                {
                    "char_id": payload.sender_character_id,
                    "owner_id": current_user["id"],
                    "active_campaign": name,
                }
            )
            if not char_doc and payload.sender_character_id in member_char_ids:
                candidate = await db["characters"].find_one(
                    {"char_id": payload.sender_character_id}
                )
                if candidate and candidate.get("owner_id") in (None, current_user["id"]):
                    char_doc = candidate
            if not char_doc:
                raise HTTPException(
                    status_code=403,
                    detail="You can only whisper as your own character in this campaign.",
                )
        elif member_char_ids:
            for cid in member_char_ids:
                char_doc = await db["characters"].find_one({"char_id": cid})
                if char_doc:
                    break

        if char_doc:
            sender_character_id = char_doc.get("char_id")
            sender_character_name = char_doc.get("char_name")
            sender_name = sender_character_name or sender_username or "Player"
        else:
            sender_name = sender_username or "Player"
    else:
        sender_name = "DM"

    recipient_user_id = None
    recipient_username = None
    recipient_character_id = None
    recipient_character_name = None

    if payload.recipient == "DM":
        recipient_user_id = camp.get("owner_id")
        if not recipient_user_id:
            dm_member = await db["campaign_members"].find_one({"campaign_id": name, "role": "dm"})
            if dm_member:
                recipient_user_id = dm_member.get("user_id")
        if recipient_user_id:
            u = await db["users"].find_one({"id": recipient_user_id})
            recipient_username = u.get("username") if u else None
    elif payload.recipient != "All":
        target_char = None
        if payload.recipient_character_id:
            target_char = await db["characters"].find_one(
                {"active_campaign": name, "char_id": payload.recipient_character_id}
            )
        if not target_char:
            target_char = await db["characters"].find_one(
                {"active_campaign": name, "char_name": payload.recipient}
            )
        if not target_char:
            target_char = await db["characters"].find_one(
                {
                    "active_campaign": name,
                    "char_name": {"$regex": f"^{re.escape(payload.recipient)}$", "$options": "i"},
                }
            )
        if target_char:
            recipient_character_id = target_char.get("char_id")
            recipient_character_name = target_char.get("char_name")
            recipient_user_id = target_char.get("owner_id")
            if recipient_user_id:
                u = await db["users"].find_one({"id": recipient_user_id})
                recipient_username = u.get("username") if u else None

    now_dt = datetime.datetime.now(datetime.timezone.utc)
    now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")

    resolved_recipient = recipient_character_name or payload.recipient

    new_whisper = {
        "id": str(uuid.uuid4()),
        "campaign_name": name,
        "sender": sender_name,
        "recipient": resolved_recipient,
        "message": payload.message,
        "timestamp": now_str,
        "sender_user_id": sender_user_id,
        "sender_username": sender_username,
        "sender_character_id": sender_character_id,
        "sender_character_name": sender_character_name,
        "recipient_user_id": recipient_user_id,
        "recipient_username": recipient_username,
        "recipient_character_id": recipient_character_id,
        "recipient_character_name": recipient_character_name,
        "created_at": now_dt,
        "archived_at": None,
        "has_open_report": False,
        "sender_deleted": False,
        "recipient_deleted": False,
    }

    db_whisper = new_whisper.copy()
    await db["campaign_whispers"].insert_one(db_whisper)

    from server.routers.websocket_router import manager

    audience = None
    if new_whisper["recipient"] != "All":
        audience = [new_whisper["recipient"], new_whisper["sender"]]

    target_uids = (
        [u for u in [sender_user_id, recipient_user_id] if u]
        if new_whisper["recipient"] != "All"
        else None
    )

    # Serialization-friendly dict for broadcast/response
    ws_whisper = new_whisper.copy()
    ws_whisper["created_at"] = now_dt.isoformat()

    await manager.broadcast(
        name,
        {"type": "whisper", "payload": ws_whisper},
        characters=audience,
        user_ids=target_uids,
    )

    return {
        "success": True,
        "message": f"Whisper sent to {new_whisper['recipient']}",
        "whisper": ws_whisper,
    }


@router.post("/{name}/whispers/{whisper_id}/report", response_model=SuccessResponseSchema)
async def report_whisper(
    name: str,
    whisper_id: str,
    payload: WhisperReportCreateRequest,
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
    member: dict = Depends(require_campaign_member()),
):
    if not payload.reason or not payload.reason.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Report reason cannot be empty.",
        )

    camp = await db["campaigns"].find_one({"campaign_name": name})
    if not camp:
        raise HTTPException(status_code=404, detail="Campaign not found")

    whisper = await db["campaign_whispers"].find_one({"campaign_name": name, "id": whisper_id})
    if not whisper:
        raise HTTPException(status_code=404, detail="Whisper not found")

    # Caller must be permitted to see the whisper
    is_dm = member.get("role") == "dm"
    is_sender = whisper.get("sender_user_id") == current_user["id"]
    is_recipient = whisper.get("recipient_user_id") == current_user["id"]
    is_public = whisper.get("recipient") == "All"

    # Legacy character name match fallback
    char_name = None
    if member.get("character_id"):
        char_doc = await db["characters"].find_one({"char_id": member["character_id"]})
        if char_doc:
            char_name = char_doc.get("char_name")
    is_legacy_match = bool(
        char_name and (whisper.get("sender") == char_name or whisper.get("recipient") == char_name)
    )

    if not (is_dm or is_sender or is_recipient or is_public or is_legacy_match):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Not authorized to report this whisper.",
        )

    existing_open = await db["whisper_reports"].find_one(
        {
            "campaign_name": name,
            "whisper_id": whisper_id,
            "reported_by_user_id": current_user["id"],
            "status": "open",
        }
    )
    if existing_open:
        return {"success": True, "message": "Whisper already reported."}

    report_id = str(uuid.uuid4())
    now = datetime.datetime.now(datetime.timezone.utc)
    report_doc = {
        "report_id": report_id,
        "whisper_id": whisper_id,
        "campaign_name": name,
        "reported_by_user_id": current_user["id"],
        "reported_by_username": current_user.get("username"),
        "reason": payload.reason.strip(),
        "created_at": now,
        "status": "open",
        "resolution_note": None,
        "resolved_at": None,
        "resolved_by_user_id": None,
    }
    await db["whisper_reports"].insert_one(report_doc)
    await db["campaign_whispers"].update_one(
        {"campaign_name": name, "id": whisper_id},
        {"$set": {"has_open_report": True}},
    )

    return {"success": True, "message": "Report submitted successfully."}
