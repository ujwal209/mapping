import asyncio
import time
import uuid

from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.logging import get_logger
from app.services.audit_service import audit_service
from app.db.mongo import mongo_manager

logger = get_logger("request_audit")


def _record_personal_activity(auth, action, status):
    collection = mongo_manager.get_collection("user_activity")
    if collection is None:
        return
    collection.insert_one({
        "tenant_id": auth.tenant_id, "user_id": auth.user_id, "activity_id": uuid.uuid4().hex,
        "action": action, "timestamp": time.time(), "status": status,
    })


async def record_api_action(request, response):
    status_code = response.status_code
    streaming = "text/event-stream" in response.headers.get("Content-Type", "")
    prefix = settings.API_V1_STR
    path = request.url.path
    if not path.startswith(prefix + "/") or request.method in {"HEAD", "OPTIONS"}:
        return True
    route = request.scope.get("route")
    pattern = getattr(route, "path", "")
    if not pattern or path in {prefix + "/health", prefix + "/ready"} or (status_code < 400 and path in {prefix + "/audit/events", prefix + "/audit/events/page", prefix + "/logs", prefix + "/activity/me"}):
        return True

    auth = getattr(request.state, "audit_auth", None)
    verified = bool(getattr(request.state, "audit_verified", False))
    params = request.path_params
    # Capture canonical IDs only. Route templates prevent tokens, row values and search strings entering the log.
    resource = {key: value for key, value in params.items() if (key.endswith("_id") or key == "table_name")
                and isinstance(value, str) and value.isascii() and value.replace("-", "").replace("_", "").isalnum() and len(value) <= 100}
    projects = getattr(request.state, "audit_projects", [])
    project_id = resource.get("project_id") or getattr(request.state, "audit_project_id", None) or (projects[0] if len(projects) == 1 else None)
    metadata = {
        "method": request.method, "status": status_code, "resources": resource,
        "source": "api", "project_id": project_id, "streaming": streaming,
    }
    name = getattr(route, "name", "request")
    writes = [
        run_in_threadpool(
            audit_service.log_event,
            auth.tenant_id if verified and auth else "tenant-default",
            auth.user_id if verified and auth else "unverified",
            f"{request.method} {getattr(route, 'name', 'request')}",
            pattern.removeprefix(prefix), response.headers.get("X-Correlation-Id", "")[:128],
            metadata=metadata,
        ),
    ]
    if verified and auth and (request.method in {"POST", "PATCH", "PUT", "DELETE"} or name == "verify_email_get"):
        writes.append(run_in_threadpool(_record_personal_activity, auth, name, status_code))
    results = await asyncio.gather(*writes, return_exceptions=True)
    if len(results) > 1 and isinstance(results[1], Exception):
        logger.error("Could not record personal activity for %s", name)
    if isinstance(results[0], Exception):
        logger.error("Could not persist audit record for %s %s (%d)", request.method, pattern, status_code)
        return False
    return True
