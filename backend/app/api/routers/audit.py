"""Project-scoped access to recorded API activity and background migration transitions."""

from typing import Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, Field
from pymongo.errors import PyMongoError

from app.api.middleware.auth_rbac import get_auth_context, AuthContext
from app.core.errors import PlatformException
from app.core.security import Role
from app.db.mongo import mongo_manager
from app.models.canonical import AuditEvent
from app.services.project_service import project_service

router = APIRouter()


def audit_session(request: Request, auth: AuthContext = Depends(get_auth_context)) -> AuthContext:
    if not getattr(request.state, "audit_verified", False):
        if getattr(request.state, "bearer_session", False):
            raise PlatformException(code="LOGS_ACCESS_REQUIRED", message="This session does not have access to these logs.", status_code=403)
        raise PlatformException(code="AUDIT_SESSION_REQUIRED", message="Sign in to view these logs.", status_code=401)
    return auth


def audit_admin(auth: AuthContext = Depends(audit_session)) -> AuthContext:
    if auth.role != Role.ADMIN:
        raise PlatformException(code="AUDIT_ADMIN_REQUIRED", message="The audit log is restricted to administrators.", status_code=403)
    return auth


def _read_events(auth, correlation_id, project_id=None, method=None, outcome=None, page=1, size=50):
    scope = {"tenant_id": auth.tenant_id}
    if project_id:
        project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
        scope["metadata.project_id"] = project_id
    if correlation_id:
        scope["correlation_id"] = correlation_id
    if method:
        scope["metadata.method"] = method
    if outcome == "failed":
        scope["metadata.status"] = {"$gte": 400}
    elif outcome == "successful":
        scope["metadata.status"] = {"$lt": 400}
    collection = mongo_manager.get_collection("audit_events")
    if collection is None:
        raise PlatformException(code="AUDIT_STORAGE_UNAVAILABLE", message="Audit storage is unavailable.", status_code=503)
    try:
        cursor = collection.find(scope, {"_id": 0}).sort([("timestamp", -1), ("event_id", -1)])
        events = [AuditEvent.model_validate(row) for row in cursor.skip((page - 1) * size).limit(size + 1).max_time_ms(2500)]
        return {"items": events[:size], "has_more": len(events) > size}
    except PyMongoError as exc:
        raise PlatformException(code="AUDIT_STORAGE_UNAVAILABLE", message="Could not load audit activity.", status_code=503) from exc


@router.get("/audit/events", response_model=list[AuditEvent])
def query_audit_events(correlation_id: str | None = Query(None, max_length=128), auth: AuthContext = Depends(audit_admin)):
    return _read_events(auth, correlation_id, size=100)["items"]


@router.get("/audit/events/page")
def audit_page(
    project_id: str | None = Query(None, max_length=100),
    correlation_id: str | None = Query(None, max_length=128),
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] | None = None,
    outcome: Literal["failed", "successful"] | None = None,
    page: int = Query(1, ge=1, le=10000),
    size: int = Query(25, ge=1, le=100),
    auth: AuthContext = Depends(audit_admin),
):
    return _read_events(auth, correlation_id, project_id, method, outcome, page, size)


@router.get("/activity/me", include_in_schema=False)
@router.get("/logs")
def user_activity(page: int = Query(1, ge=1, le=10000), auth: AuthContext = Depends(audit_session)):
    collection = mongo_manager.get_collection("user_activity")
    if collection is None:
        raise PlatformException(code="ACTIVITY_STORAGE_UNAVAILABLE", message="Activity is temporarily unavailable.", status_code=503)
    try:
        rows = list(collection.find({"tenant_id": auth.tenant_id, "user_id": auth.user_id}, {
            "_id": 0, "activity_id": 1, "action": 1, "timestamp": 1, "status": 1,
        }).sort([("timestamp", -1), ("activity_id", -1)]).skip((page - 1) * 25).limit(26).max_time_ms(2500))
        return {"items": rows[:25], "has_more": len(rows) > 25}
    except PyMongoError as exc:
        raise PlatformException(code="ACTIVITY_STORAGE_UNAVAILABLE", message="Activity is temporarily unavailable.", status_code=503) from exc


class WorkspaceAction(BaseModel):
    project_id: str = Field(min_length=1, max_length=100)


@router.post("/workspace/project-switch", status_code=204)
def record_project_switch(body: WorkspaceAction, request: Request, auth: AuthContext = Depends(audit_session)):
    project_service.require_workspace(auth.tenant_id, body.project_id, auth.user_id, auth.email)
    request.state.audit_project_id = body.project_id


@router.post("/workspace/sign-out", status_code=204)
def record_sign_out(auth: AuthContext = Depends(audit_session)):
    return None
