"""Startup checks and restart recovery for the single-instance Render service."""

import os
import tempfile
import time
from pathlib import Path

from app.core.config import settings
from app.core.logging import logger
from app.db.mongo import mongo_manager


def prepare_production() -> None:
    spool = Path(os.environ.get("MIGRATION_SPOOL_DIR", "/tmp/migration_spool"))
    try:
        spool.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryFile(dir=spool):
            pass
    except OSError as exc:
        raise RuntimeError("Migration staging directory is not writable. Check MIGRATION_SPOOL_DIR.") from exc

    if not settings.RECOVER_INTERRUPTED_MIGRATIONS:
        return
    runs = mongo_manager.get_collection("migration_runs")
    if runs is None:
        raise RuntimeError("MongoDB is required for migration restart recovery. Check database access on Render.")

    interrupted_states = ["QUEUED", "RUNNING", "LOADING", "RECONCILING"]
    interrupted_tables = ["EXTRACTING", "TRANSFORMING", "VALIDATING", "LOADING", "PAUSED"]
    message = "The backend restarted before this migration finished. Retry if no rows were written, or verify the destination before replaying."
    now = time.time()
    result = runs.update_many({
        "$or": [{"state": {"$in": interrupted_states}}, {"is_paused": True}, {"table_statuses.state": "LOADING"}],
    }, [{"$set": {
        "state": "FAILED", "is_paused": False, "can_resume": False, "completed_at": now, "error": message,
        "load_started_at": {"$ifNull": ["$load_started_at", {"$cond": [
            {"$in": ["$state", ["LOADING", "RECONCILING"]]}, now, None,
        ]}]},
        "table_statuses": {"$map": {
            "input": {"$ifNull": ["$table_statuses", []]}, "as": "table",
            "in": {"$cond": [
                {"$in": ["$$table.state", interrupted_tables]},
                {"$mergeObjects": ["$$table", {"state": "FAILED", "error": message, "completed_at": now}]},
                "$$table",
            ]},
        }},
    }}])
    if result.modified_count:
        logger.warning("Marked %d interrupted migrations after restart.", result.modified_count)
