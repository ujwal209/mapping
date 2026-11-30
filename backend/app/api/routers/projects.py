"""
Project, System, and Wave Endpoints.
Fulfills Section 5 of the PRD with detailed OpenAPI documentation.
"""

from fastapi import APIRouter, Depends, Header, Query
from pydantic import BaseModel
import re
from typing import List, Literal, Optional
from pymongo.errors import PyMongoError
from app.core.errors import ErrorCategory, PlatformException
from app.db.mongo import mongo_manager
from app.db.store import store
from app.models.schemas import ProjectCreateRequest, SystemRegisterRequest, CreateWaveRequest
from app.models.canonical import LifecycleState, Project, System, SystemKind, Wave
from app.services.project_service import project_service
from app.services.metadata_service import metadata_service
from app.api.middleware.auth_rbac import get_auth_context, AuthContext
from app.api.middleware.idempotency import idempotency_manager

router = APIRouter()


@router.post(
    "/projects",
    response_model=Project,
    status_code=201,
    summary="Create Migration Project",
    response_description="Created migration project with auto-provisioned DEV, TEST, and PROD environments",
)
def create_project(
    req: ProjectCreateRequest,
    auth: AuthContext = Depends(get_auth_context),
    idempotency_key: Optional[str] = Header(
        default=None,
        alias="Idempotency-Key",
        description="Optional client-generated UUID for exactly-once mutation semantics.",
    ),
):
    """
    **Create a new top-level migration project** (PRD Section 4 & 5).

    ### Workflow Details:
    1. Validates multi-tenant boundaries (`X-Tenant-Id`).
    2. Initializes project container with lifecycle state `ACTIVE`.
    3. Automatically provisions default environments (`DEV`, `TEST`, `PROD`).
    4. Persists the record to MongoDB collection `projects` (database: `mapping`).
    5. Returns the fully hydrated project model.

    ### Idempotency:
    - If `Idempotency-Key` is supplied and reused with the same payload, the original response is returned.
    - If reused with a different payload, HTTP 409 Conflict is raised.
    """
    if idempotency_key:
        cached = idempotency_manager.check_or_store(auth.tenant_id, idempotency_key, req.model_dump())
        if cached:
            return cached[1]

    proj = project_service.create_project(
        tenant_id=auth.tenant_id,
        name=req.name,
        description=req.description,
        owners=req.owners,
        created_by=auth.user_id,
        created_by_email=auth.email,
        domain=req.domain,
        methodology=req.methodology,
        source_ecosystem=req.source_ecosystem,
        target_ecosystem=req.target_ecosystem,
        estimated_volume=req.estimated_volume,
        target_cutover_date=req.target_cutover_date,
        compliance_framework=req.compliance_framework,
        data_classification=req.data_classification,
        planned_waves=req.planned_waves,
        rehearsal_strategy=req.rehearsal_strategy,
        durable=True,
    )

    if idempotency_key:
        idempotency_manager.record_response(auth.tenant_id, idempotency_key, req.model_dump(), 201, proj)

    return proj


@router.get(
    "/projects",
    response_model=List[Project],
    summary="List Migration Projects",
    response_description="List of all active and archived projects belonging to the authenticated user",
)
def list_projects(auth: AuthContext = Depends(get_auth_context)):
    """
    **Retrieve all migration projects** belonging to the authenticated user.
    Enforces strict user boundary isolation and multi-tenant boundary.
    """
    if not auth.email and (not auth.user_id or auth.user_id in ("usr-anonymous", "usr-developer")):
        return []

    return project_service.list_projects(
        tenant_id=auth.tenant_id,
        user_id=auth.user_id,
        user_email=auth.email,
    )


class ProjectPage(BaseModel):
    items: list[Project]
    total: int


@router.get("/projects/page", response_model=ProjectPage)
def browse_projects(
    page: int = Query(1, ge=1),
    size: int = Query(25, ge=10, le=100),
    search: str = Query("", max_length=120),
    status: Literal["CURRENT", "ACTIVE", "SUSPENDED", "ARCHIVED"] = "CURRENT",
    auth: AuthContext = Depends(get_auth_context),
):
    if not auth.email and auth.user_id in ("usr-anonymous", "usr-developer"):
        return ProjectPage(items=[], total=0)

    identities = [{"created_by": auth.user_id}]
    for value in filter(None, (auth.user_id, auth.email)):
        exact = re.compile(r"^" + re.escape(value) + r"$", re.IGNORECASE)
        identities.append({"owners": exact})
        if value == auth.email:
            identities.append({"created_by_email": exact})

    query = {
        "tenant_id": auth.tenant_id,
        "project_id": {"$ne": "proj-default"},
        "lifecycle_state": {"$ne": "ARCHIVED"} if status == "CURRENT" else status,
        "$and": [{"$or": identities}],
    }
    if search.strip():
        match = re.compile(re.escape(search.strip()), re.IGNORECASE)
        query["$and"].append({"$or": [{field: match} for field in ("name", "domain", "description", "project_id", "owners")]})

    collection = mongo_manager.get_collection("projects")
    if collection is None:
        raise PlatformException(
            code="PROJECT_STORAGE_UNAVAILABLE", message="Project storage is temporarily unavailable. Try again shortly.",
            status_code=503, retryable=True,
        )
    try:
        total = collection.count_documents(query)
        rows = collection.find(query, {"_id": 0}).sort([("created_at", -1), ("project_id", 1)]).skip((page - 1) * size).limit(size)
        return ProjectPage(items=[Project.model_validate(row) for row in rows], total=total)
    except PyMongoError as exc:
        raise PlatformException(
            code="PROJECT_LIST_UNAVAILABLE", message="Could not load projects. Try again.", status_code=503, retryable=True,
        ) from exc


@router.get(
    "/projects/{project_id}",
    response_model=Project,
    summary="Get Migration Project Details",
    response_description="Migration project details if caller is authorized",
)
def get_project(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    """
    Retrieve project details with authorization checks.
    """
    proj = project_service.get_project(auth.tenant_id, project_id)
    if not project_service.can_user_access_project(proj, auth.user_id, auth.email):
        raise PlatformException(
            code="ACCESS_DENIED",
            message="You do not have permission to access this project.",
            category=ErrorCategory.ACCESS_DENIED,
            status_code=403,
        )
    return proj


class ProjectUpdate(ProjectCreateRequest):
    name: str = ""
    lifecycle_state: Literal["ACTIVE", "SUSPENDED"] = "ACTIVE"


@router.patch("/projects/{project_id}", response_model=Project)
def update_project(project_id: str, req: ProjectUpdate, auth: AuthContext = Depends(get_auth_context)):
    project = get_project(project_id, auth)
    if project.lifecycle_state == LifecycleState.ARCHIVED:
        raise PlatformException(code="PROJECT_ARCHIVED", message="This project is archived.", status_code=409)
    updated = Project.model_validate({**project.model_dump(), **req.model_dump(exclude_unset=True)})
    return store.save_project(auth.tenant_id, updated, durable=True)


@router.delete("/projects/{project_id}", response_model=Project)
def archive_project(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    project = get_project(project_id, auth)
    archived = project.model_copy(update={"lifecycle_state": LifecycleState.ARCHIVED})
    return store.save_project(auth.tenant_id, archived, durable=True)


@router.post("/projects/{project_id}/restore", response_model=Project)
def restore_project(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    project = get_project(project_id, auth)
    if project.lifecycle_state == LifecycleState.ACTIVE:
        return project
    if project.lifecycle_state != LifecycleState.ARCHIVED:
        raise PlatformException(code="PROJECT_NOT_DELETED", message="Only deleted projects can be restored.", status_code=409)
    restored = project.model_copy(update={"lifecycle_state": LifecycleState.ACTIVE})
    return store.save_project(auth.tenant_id, restored, durable=True)


@router.get("/projects/{project_id}/overview", response_model=dict[str, int])
def get_project_overview(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    """Return counts without loading connector endpoints or ontology graphs."""
    get_project(project_id, auth)
    scope = {"tenant_id": auth.tenant_id, "project_id": project_id}
    systems = mongo_manager.get_collection("systems")
    ontologies = mongo_manager.get_collection("ontologies")
    try:
        if systems is not None and ontologies is not None:
            kinds = {
                row["_id"]: row["count"]
                for row in systems.aggregate([
                    {"$match": scope},
                    {"$group": {"_id": "$kind", "count": {"$sum": 1}}},
                ], maxTimeMS=2500)
            }
            ontology_count = ontologies.count_documents(scope, maxTimeMS=2500)
        else:
            kinds = {}
            for system in store.list_systems(auth.tenant_id, project_id=project_id):
                kinds[system.kind] = kinds.get(system.kind, 0) + 1
            ontology_count = len(store.list_ontologies(auth.tenant_id, project_id=project_id))
    except PyMongoError as exc:
        raise PlatformException(
            code="PROJECT_OVERVIEW_UNAVAILABLE",
            message="Project metrics are temporarily unavailable.",
            category=ErrorCategory.PLATFORM_RESOURCE,
            retryable=True,
            status_code=503,
        ) from exc
    return {
        "connectors": sum(kinds.values()),
        "sources": kinds.get(SystemKind.SOURCE, 0),
        "targets": kinds.get(SystemKind.TARGET, 0),
        "ontologies": ontology_count,
    }


@router.get("/projects/{project_id}/migration-activity")
def get_project_migration_activity(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    """Return compact run summaries. Logs, manifests, and diagnostic payloads stay on run pages."""
    get_project(project_id, auth)
    fields = ("run_id", "name", "state", "phase", "created_at", "rows_loaded", "rows_failed")
    scope = {"tenant_id": auth.tenant_id, "project_id": project_id}
    collection = mongo_manager.get_collection("migration_runs")
    try:
        if collection is not None:
            result = next(iter(collection.aggregate([
                {"$match": scope},
                {"$sort": {"created_at": -1, "run_id": 1}},
                {"$project": {"_id": 0, **dict.fromkeys(fields, 1)}},
                {"$facet": {
                    "recent": [{"$limit": 5}],
                    "states": [{"$group": {"_id": "$state", "total": {"$sum": 1}}}],
                }},
            ], maxTimeMS=2500)), {})
            return {"recent": result.get("recent", []),
                    "states": {row["_id"]: row["total"] for row in result.get("states", []) if row["_id"]}}
        runs = store.list_migration_runs(auth.tenant_id, project_id=project_id)
        states = {}
        for run in runs:
            states[run.state] = states.get(run.state, 0) + 1
        return {"recent": [{field: getattr(run, field) for field in fields} for run in runs[:5]], "states": states}
    except PyMongoError as exc:
        raise PlatformException(code="PROJECT_ACTIVITY_UNAVAILABLE", message="Migration activity is temporarily unavailable.",
                                retryable=True, status_code=503) from exc


@router.post(
    "/projects/{project_id}/systems",
    response_model=System,
    status_code=201,
    summary="Register Source or Target System",
    response_description="Registered logical system with assigned connector plugin type",
)
def register_system(
    project_id: str,
    req: SystemRegisterRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    **Register a logical source or target system for a project** (PRD Section 5).

    ### Supported System Kinds:
    - `SOURCE`: Legacy databases, CRM feeds, or cloud data stores.
    - `TARGET`: Destination systems (e.g. Microsoft Fabric OneLake, Dynamics 365 Dataverse, ERP databases).
    - `INTERMEDIATE`: Staging zones and data lakes.

    ### Pluggable Connectors:
    - `fabric` / `microsoft_fabric`: Microsoft Fabric OneLake Lakehouses & Delta tables.
    - `d365` / `dynamics_365`: Dynamics 365 CRM & Microsoft Dataverse.
    - `relational`: PostgreSQL, MySQL, Oracle, SQL Server.
    - `file`: S3, Azure Blob, CSV, Excel.
    - `memory`: High-speed in-memory simulation connector.
    """
    kind_enum = getattr(SystemKind, req.kind.upper(), SystemKind.SOURCE)
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    return metadata_service.register_system(
        tenant_id=auth.tenant_id,
        project_id=project_id,
        name=req.name,
        kind=kind_enum,
        connector_type=req.connector_type,
        classification=req.classification,
    )


@router.get(
    "/projects/{project_id}/systems",
    response_model=List[System],
    summary="List Registered Systems for Project",
    response_description="List of source and target systems registered under the specified project",
)
def list_systems(project_id: str, auth: AuthContext = Depends(get_auth_context)):
    """
    **List all source and target systems** associated with a specific migration project.
    """
    from app.db.store import store
    return store.list_systems(auth.tenant_id, project_id=project_id)


@router.post(
    "/waves",
    response_model=Wave,
    status_code=201,
    summary="Create Governed Delivery Wave",
    response_description="Created wave binding migration delivery scope, partitions, and dependencies",
)
def create_wave(
    req: CreateWaveRequest,
    project_id: str = Query(..., description="Project ID under which this wave is created"),
    auth: AuthContext = Depends(get_auth_context),
):
    """
    **Define a governed migration wave** (PRD Section 4 & 5).

    A wave represents a discrete delivery release unit (e.g., 'Wave 1: Enterprise Accounts', 'Wave 2: Historical Orders').
    Contains the dataset scope definitions, dependencies, and rollout criteria.
    """
    return project_service.create_wave(
        tenant_id=auth.tenant_id,
        project_id=project_id,
        name=req.name,
        scope_definition=req.scope_definition,
        dependencies=req.dependencies,
    )


@router.get(
    "/waves/{wave_id}",
    response_model=Wave,
    summary="Get Delivery Wave Details",
    response_description="Wave metadata and scope definition",
)
def get_wave(wave_id: str, auth: AuthContext = Depends(get_auth_context)):
    """
    **Retrieve details for a specific migration wave.**
    """
    return project_service.get_wave(auth.tenant_id, wave_id)
