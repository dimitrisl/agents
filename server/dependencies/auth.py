import datetime
import hashlib
import hmac
import time
from typing import Dict, Optional

import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from motor.motor_asyncio import AsyncIOMotorDatabase
from passlib.context import CryptContext
from pydantic import BaseModel

from backend.core.config_loader import set_user_ai_settings
from server.config import settings
from server.db_async import get_database
from server.secret_box import decrypt_secret

pwd_context = CryptContext(schemes=["pbkdf2_sha256"], deprecated="auto")
oauth2_scheme = OAuth2PasswordBearer(tokenUrl=f"{settings.API_V1_STR}/auth/login")

# Tracks recent authenticated activity (user_id / username -> unix timestamp)
ACTIVE_USER_TIMESTAMPS: Dict[str, float] = {}
ONLINE_TTL_SECONDS = 300.0
_MAX_ACTIVITY_ENTRIES = 2000


def _prune_activity_cache(now: float) -> None:
    cutoff = now - ONLINE_TTL_SECONDS
    stale = [k for k, ts in ACTIVE_USER_TIMESTAMPS.items() if ts < cutoff]
    for k in stale:
        ACTIVE_USER_TIMESTAMPS.pop(k, None)
    if len(ACTIVE_USER_TIMESTAMPS) > _MAX_ACTIVITY_ENTRIES:
        oldest = sorted(ACTIVE_USER_TIMESTAMPS.items(), key=lambda kv: kv[1])[
            : len(ACTIVE_USER_TIMESTAMPS) - _MAX_ACTIVITY_ENTRIES
        ]
        for k, _ in oldest:
            ACTIVE_USER_TIMESTAMPS.pop(k, None)


def record_user_activity(user_id: Optional[str], username: Optional[str] = None) -> None:
    now = time.time()
    if len(ACTIVE_USER_TIMESTAMPS) >= _MAX_ACTIVITY_ENTRIES:
        _prune_activity_cache(now)
    if user_id:
        ACTIVE_USER_TIMESTAMPS[user_id] = now
    if username:
        ACTIVE_USER_TIMESTAMPS[username] = now


def is_user_recently_active(user_id: Optional[str], username: Optional[str] = None) -> bool:
    now = time.time()
    if user_id and (now - ACTIVE_USER_TIMESTAMPS.get(user_id, 0.0)) <= ONLINE_TTL_SECONDS:
        return True
    if username and (now - ACTIVE_USER_TIMESTAMPS.get(username, 0.0)) <= ONLINE_TTL_SECONDS:
        return True
    return False


class TokenData(BaseModel):
    user_id: str
    username: str


def legacy_sha256_hash(password: str) -> str:
    return hashlib.sha256(password.encode("utf-8")).hexdigest()


def verify_password(plain_password: str, hashed_password: str) -> bool:
    if not hashed_password:
        return False
    # Check legacy sha256 hash first
    if hmac.compare_digest(hashed_password, legacy_sha256_hash(plain_password)):
        return True
    try:
        return pwd_context.verify(plain_password, hashed_password)
    except Exception:
        return False


def get_password_hash(password: str) -> str:
    return pwd_context.hash(password)


def create_access_token(data: dict, expires_delta: Optional[datetime.timedelta] = None) -> str:
    to_encode = data.copy()
    now = datetime.datetime.now(datetime.timezone.utc)
    if expires_delta:
        expire = now + expires_delta
    else:
        expire = now + datetime.timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    to_encode.update(
        {
            "exp": expire,
            "iat": now.timestamp(),
            "purpose": to_encode.get("purpose", "access"),
        }
    )
    encoded_jwt = jwt.encode(to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)
    return encoded_jwt


async def get_current_user_from_token(
    token: str, db: Optional[AsyncIOMotorDatabase] = None
) -> dict:
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    try:
        payload = jwt.decode(
            token,
            settings.SECRET_KEY,
            algorithms=[settings.ALGORITHM],
            options={"require": ["exp"]},
        )
        if payload.get("purpose") not in (None, "access"):
            raise credentials_exception
        user_id: str = payload.get("sub")
        username: str = payload.get("username")
        if user_id is None:
            raise credentials_exception
    except jwt.PyJWTError:
        raise credentials_exception

    if db is None:
        db = await get_database()

    user = await db["users"].find_one({"id": user_id})
    if user is None and username:
        user = await db["users"].find_one({"username": username})
    if user is None:
        raise credentials_exception

    # Reject tokens issued before user's created_at (prevents deleted user's JWT from authenticating re-registered username)
    token_iat = payload.get("iat")
    user_created_raw = user.get("created_at")
    if token_iat is not None and user_created_raw:
        try:
            if isinstance(user_created_raw, str):
                created_dt = datetime.datetime.fromisoformat(
                    user_created_raw.replace("Z", "+00:00")
                )
            elif isinstance(user_created_raw, datetime.datetime):
                created_dt = user_created_raw
            else:
                created_dt = None
            if created_dt is not None:
                if created_dt.tzinfo is None:
                    created_dt = created_dt.replace(tzinfo=datetime.timezone.utc)
                if float(token_iat) + 1.0 < created_dt.timestamp():
                    raise credentials_exception
        except HTTPException:
            raise
        except Exception:
            pass

    # Reject tokens issued before password change / admin reset (token_version revocation)
    try:
        token_tv = int(payload.get("tv") or 0)
        user_tv = int(user.get("token_version") or 0)
    except (TypeError, ValueError):
        raise credentials_exception
    if token_tv < user_tv:
        raise credentials_exception

    user_copy = dict(user)
    resolved_uid = user_copy.get("id") or (
        f"local_user_{user_copy['username']}" if user_copy.get("username") else user_id
    )
    user_copy["id"] = resolved_uid
    is_demo_user = bool(user_copy.get("is_demo", False)) or user_copy.get("password_hash") == "demo"
    has_password = False if is_demo_user else bool(user_copy.get("password_hash"))
    providers = []
    if has_password:
        providers.append("local")
    if user_copy.get("discord_id"):
        providers.append("discord")

    user_copy["is_demo"] = is_demo_user
    user_copy["has_password"] = has_password
    user_copy["must_change_password"] = bool(user_copy.get("must_change_password", False))
    user_copy["auth_providers"] = providers
    user_copy.pop("password_hash", None)

    record_user_activity(user_copy.get("id"), user_copy.get("username"))
    set_user_ai_settings(user_ai_context(user_copy.get("ai_settings")))
    return user_copy


def user_ai_context(stored: Optional[dict]) -> Optional[dict]:
    """User's stored ai_settings with their encrypted API keys decrypted for this request."""
    if not stored:
        return None
    context = {
        k: v for k, v in stored.items() if not k.endswith("_api_key_enc") and k != "api_keys_enc"
    }
    raw_enc_map = stored.get("api_keys_enc") if isinstance(stored.get("api_keys_enc"), dict) else {}
    api_keys: dict[str, Optional[str]] = {}
    for prov in ("gemini", "anthropic", "openai", "groq", "ollama", "custom"):
        enc_val = raw_enc_map.get(prov)
        if not enc_val and prov == "anthropic":
            enc_val = stored.get("anthropic_api_key_enc")
        if enc_val:
            dec = decrypt_secret(enc_val)
            if dec:
                api_keys[prov] = dec
    if "anthropic" not in api_keys:
        api_keys["anthropic"] = decrypt_secret(stored.get("anthropic_api_key_enc"))
    context["api_keys"] = api_keys
    return context


async def get_current_user(
    request: Request,
    token: str = Depends(oauth2_scheme),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> dict:
    user = await get_current_user_from_token(token, db)
    if user.get("must_change_password"):
        auth_prefix = f"{settings.API_V1_STR}/auth/"
        if not (request.url.path.startswith(auth_prefix) or request.url.path.startswith("/auth/")):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Password change required before continuing.",
            )
    return user


async def require_admin(
    current_user: dict = Depends(get_current_user),
    db: AsyncIOMotorDatabase = Depends(get_database),
) -> dict:
    """Verify admin status directly from the database (never from JWT claims)."""
    user_doc = await db["users"].find_one({"id": current_user["id"]})
    if not user_doc and current_user.get("username"):
        user_doc = await db["users"].find_one({"username": current_user["username"]})
    if not user_doc or not bool(user_doc.get("is_admin", False)):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin privileges required.",
        )
    user_doc = dict(user_doc)
    user_doc["id"] = user_doc.get("id") or current_user["id"]
    user_doc.pop("password_hash", None)
    return user_doc
