"""Cross-submodule helpers shared by campaign sub-routers."""

import logging
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)


def _member_character_ids(member: Optional[dict]) -> List[str]:
    """Collect distinct character IDs tied to a campaign_members document."""
    if not member:
        return []
    ids: List[str] = []
    for cid in member.get("character_ids") or []:
        if cid and cid not in ids:
            ids.append(cid)
    single_id = member.get("character_id")
    if single_id and single_id not in ids:
        ids.append(single_id)
    return ids


def _visible_roll_requests(
    requests: List[Dict[str, Any]],
    is_dm: bool,
    current_user_id: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    History as this member is allowed to see it. Secret rolls are the DM's own
    knowledge, and targeted player roll requests are scoped to their owner.
    """
    if is_dm:
        return requests
    visible: List[Dict[str, Any]] = []
    for req in requests:
        if req.get("is_secret"):
            continue
        target_owner_id = req.get("target_owner_id")
        if current_user_id and target_owner_id and target_owner_id != current_user_id:
            continue
        visible.append(req)
    return visible


async def _load_campaign_homebrew(db: Any, campaign_name: str) -> List[Dict[str, Any]]:
    try:
        coll = db["homebrew_content"]
        cursor = coll.find({"campaign_id": campaign_name})
        if hasattr(cursor, "to_list"):
            docs = await cursor.to_list(length=500)
            return [d for d in docs if isinstance(d, dict)]
    except Exception as exc:
        logger.warning("Failed to load campaign homebrew for %s: %s", campaign_name, exc)
    return []
