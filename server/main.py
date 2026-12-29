import logging
import os
import sys
from contextlib import asynccontextmanager

import slowapi.middleware
from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from motor.motor_asyncio import AsyncIOMotorDatabase
from slowapi.errors import RateLimitExceeded

from server.config import settings
from server.db_async import close_mongo_connection, connect_to_mongo, get_database
from server.rate_limiter import (
    PhyrexianSlowAPIMiddleware,
    custom_find_route_handler,
    limiter,
    rate_limit_exceeded_handler,
)
from server.routers import (
    admin_router,
    assets_router,
    auth_router,
    bestiary_router,
    campaign_loot_router,
    campaign_router,
    character_router,
    chronicle_router,
    companions_router,
    dm_router,
    encounter_presets_router,
    forge_router,
    homebrew_router,
    maps_router,
    rules_router,
    session_router,
    settings_router,
    story_scenes_router,
    vtt_scenes_router,
    websocket_router,
)

# Configure logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("PhyrexianForge.Server")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Fail fast in real server runs if production booted without persistent JWT_SECRET_KEY.
    if "pytest" not in sys.modules:
        settings.validate_production_secrets()

    # Startup: Connect to MongoDB async
    logger.info("Initializing Phyrexian Forge FastAPI Backend Server...")
    os.makedirs(os.path.join("data", "portraits"), exist_ok=True)
    try:
        await connect_to_mongo()
        from backend.services.companion_catalog_seed import ensure_companion_catalog_seeded

        await ensure_companion_catalog_seeded(await get_database())
    except Exception as e:
        logger.error(f"Failed during async MongoDB connection initialization: {e}")
    yield
    # Shutdown: Close connection
    logger.info("Shutting down Phyrexian Forge FastAPI Backend Server...")
    try:
        await close_mongo_connection()
    except Exception as e:
        logger.error(f"Failed during async MongoDB connection shutdown: {e}")


# Patch slowapi route handler lookup for nested FastAPI routers
slowapi.middleware._find_route_handler = custom_find_route_handler

app = FastAPI(
    title=settings.PROJECT_NAME,
    version=settings.VERSION,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    lifespan=lifespan,
)

# SlowAPI Rate Limiting setup
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, rate_limit_exceeded_handler)
app.add_middleware(PhyrexianSlowAPIMiddleware)

# CORS Configuration for Angular frontend (outermost middleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Include Routers
app.include_router(auth_router.router, prefix=settings.API_V1_STR)
app.include_router(admin_router.router, prefix=settings.API_V1_STR)
app.include_router(character_router.router, prefix=settings.API_V1_STR)
app.include_router(companions_router.router, prefix=settings.API_V1_STR)
app.include_router(forge_router.router, prefix=settings.API_V1_STR)
app.include_router(campaign_router.router, prefix=settings.API_V1_STR)
app.include_router(homebrew_router.router, prefix=settings.API_V1_STR)
app.include_router(dm_router.router, prefix=settings.API_V1_STR)
app.include_router(bestiary_router.router, prefix=settings.API_V1_STR)
app.include_router(rules_router.router, prefix=settings.API_V1_STR)
app.include_router(session_router.router, prefix=settings.API_V1_STR)
app.include_router(settings_router.router, prefix=settings.API_V1_STR)
app.include_router(assets_router.router, prefix=settings.API_V1_STR)
app.include_router(story_scenes_router.router, prefix=settings.API_V1_STR)
app.include_router(encounter_presets_router.router, prefix=settings.API_V1_STR)
app.include_router(campaign_loot_router.router, prefix=settings.API_V1_STR)
app.include_router(chronicle_router.router, prefix=settings.API_V1_STR)
app.include_router(vtt_scenes_router.router, prefix=settings.API_V1_STR)
app.include_router(maps_router.router, prefix=settings.API_V1_STR)
app.include_router(websocket_router.router)

# Expose effective mount prefix on included router objects for test suite introspection
for _r in app.routes:
    if hasattr(_r, "original_router") and hasattr(_r, "include_context"):
        _prefix = f"{getattr(_r.include_context, 'prefix', '')}{getattr(_r.original_router, 'prefix', '')}"
        if _prefix:
            _r.path = _prefix

os.makedirs(os.path.join("data", "portraits"), exist_ok=True)

# Mount portrait images directory
app.mount(
    f"{settings.API_V1_STR}/portraits",
    StaticFiles(directory=os.path.join("data", "portraits")),
    name="portraits",
)


@app.get("/")
async def root():
    return {
        "status": "online",
        "system": settings.PROJECT_NAME,
        "version": settings.VERSION,
        "docs": "/docs",
    }


@app.get(f"{settings.API_V1_STR}/health", tags=["Health"])
@limiter.exempt
async def health_check(db: AsyncIOMotorDatabase = Depends(get_database)):
    """Liveness and database connectivity probe for container/orchestrator healthchecks."""
    try:
        await db.command("ping")
        return {
            "status": "healthy",
            "database": "ok",
            "version": settings.VERSION,
        }
    except Exception as exc:
        logger.warning("Healthcheck database ping failed: %s", exc)
        return JSONResponse(
            status_code=503,
            content={
                "status": "unhealthy",
                "database": "unreachable",
                "version": settings.VERSION,
            },
        )


def main():
    import uvicorn

    settings.validate_production_secrets()
    uvicorn.run("server.main:app", host="0.0.0.0", port=8000, reload=True)


if __name__ == "__main__":
    main()
