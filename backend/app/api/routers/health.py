from fastapi import APIRouter
from fastapi.responses import JSONResponse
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


@router.get("/ready")
def readiness_check():
    try:
        with timeout(2):
            database = mongo_manager.get_database()
            if database is not None:
                database.command("ping")
                return {"status": "ready"}
    except PyMongoError:
        pass
    return JSONResponse(status_code=503, content={"status": "unavailable", "dependency": "mongodb"})
