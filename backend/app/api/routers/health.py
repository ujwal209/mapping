from fastapi import APIRouter
from fastapi.responses import JSONResponse, Response
from pymongo import timeout
from pymongo.errors import PyMongoError

from app.db.mongo import mongo_manager
from datetime import datetime, timezone
import platform
import sys

router = APIRouter()


@router.get("/health")
def health_check():
    return {
        "status": "healthy",
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "python_version": sys.version,
        "platform": platform.platform(),
    }


@router.head("/health", include_in_schema=False)
def health_head():
    return Response(status_code=200)


def _mongo_ready() -> bool:
    try:
        with timeout(2):
            database = mongo_manager.get_database()
            if database is not None:
                database.command("ping")
                return True
    except PyMongoError:
        pass
    return False


@router.get("/ready")
def readiness_check():
    if _mongo_ready():
        return {"status": "ready"}
    return JSONResponse(status_code=503, content={"status": "unavailable", "dependency": "mongodb"})


@router.head("/ready", include_in_schema=False)
def readiness_head():
    return Response(status_code=200 if _mongo_ready() else 503)
