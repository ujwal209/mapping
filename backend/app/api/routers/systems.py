"""
Endpoints, Pluggable Connectors, and Systems API.
Fulfills Section 5, Section 8, and TA-008 (Zero Secret Leakage).
"""

import time
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field

from app.api.middleware.auth_rbac import AuthContext, get_auth_context
from app.core.config import settings
from app.core.errors import ErrorCategory, PlatformException
from app.core.security import mask_secret
from app.db.mongo import mongo_manager
from app.db.store import store
from app.models.canonical import (
    Dataset,
    Endpoint,
    FieldDefinition,
    System,
    SystemKind,
)
from app.models.schemas import (
    ApiIntakeRequest,
    DirectSystemCreateRequest,
    DirectSystemUpdateRequest,
    DiscoveredTableItem,
    EndpointCreateRequest,
    EndpointTestResponse,
    PreConnectPreviewRequest,
    PreConnectTestRequest,
    PreConnectTestResponse,
    SheetIntakeRequest,
    SystemResponseItem,
)
from app.services.discovery_service import discovery_service
from app.services.metadata_service import metadata_service
from app.services.project_service import project_service
from app.sdk.connectors.registry import connector_registry

router = APIRouter()

_SECRET_HINTS = ("secret", "key", "token", "password", "pass")


def _mask_config(config: Dict[str, Any]) -> Dict[str, Any]:
    return {
        k: mask_secret(str(v)) if any(h in k.lower() for h in _SECRET_HINTS) else v
        for k, v in (config or {}).items()
    }


def _endpoint_for_system(tenant_id: str, system_id: str) -> Optional[Endpoint]:
    eps = store._endpoints.get(tenant_id, {})
    for ep in eps.values():
        if ep.system_id == system_id:
            return ep
    doc = mongo_manager.find_one(
        "endpoints", {"tenant_id": tenant_id, "system_id": system_id}
    )
    if doc:
        try:
            ep = Endpoint(**doc)
            store._endpoints.setdefault(tenant_id, {})[ep.endpoint_id] = ep
            return ep
        except Exception:
            pass
    return None


def _is_owned_by_user(
    system: System,
    ep: Optional[Endpoint],
    auth: AuthContext,
    allowed_project_ids: Optional[set[str]] = None,
) -> bool:
    """Strictly verify whether the connector belongs to the requesting user."""
    user_id = (auth.user_id or "").strip()
    user_email = (auth.email or "").strip().lower()

    if not user_id and not user_email:
        return True

    params = (ep.connection_params if ep else {}) or {}
    owner_id = (
        getattr(system, "created_by", None)
        or params.get("_created_by")
        or ""
    ).strip()
    owner_email = (
        getattr(system, "created_by_email", None)
        or params.get("_created_by_email")
        or ""
    ).strip().lower()

    # If explicit creator metadata exists, enforce strict match
    if owner_id or owner_email:
        if user_id and owner_id and owner_id == user_id:
            return True
        if user_email and owner_email and owner_email == user_email:
            return True
        return False

    # Legacy records without creator fields: check if user owns the parent project
    if system.project_id:
        if allowed_project_ids is not None:
            return system.project_id in allowed_project_ids
        user_projects = store.list_projects(
            auth.tenant_id, user_id=auth.user_id, user_email=auth.email
        )
        return any(p.project_id == system.project_id for p in user_projects)

    return False


def _browser_system(system_id: str, auth: AuthContext) -> System:
    system = store.get_system(auth.tenant_id, system_id)
    if not system or not _is_owned_by_user(system, _endpoint_for_system(auth.tenant_id, system_id), auth):
        raise PlatformException(code="SYSTEM_NOT_FOUND", message="Connector was not found.", status_code=404)
    return system


def _resolve_connector(tenant_id: str, system: System):
    ep = _endpoint_for_system(tenant_id, system.system_id)
    config = dict(ep.connection_params) if ep else {}
    config["endpoint_id"] = system.system_id

    if system.connector_type.lower() in ("mongodb", "mongo"):
        if not config.get("database") and not config.get("db") and not config.get("db_name"):
            config["database"] = settings.DB_NAME or "mapping"
        if not config.get("uri") and not config.get("connection_string"):
            config["uri"] = settings.resolved_mongo_uri or settings.MONGODB_URI or ""

    return connector_registry.get_connector_with_persisted_data(
        connector_type=system.connector_type,
        endpoint_config=config,
        secret_ref=ep.secret_ref if ep else None,
        tenant_id=tenant_id,
        system_id=system.system_id,
    )


def _persist_rows_for_table(
    tenant_id: str,
    system_id: str,
    table_name: str,
    records: List[Dict[str, Any]],
) -> None:
    try:
        mongo_manager.upsert_document(
            "dataset_rows",
            {
                "tenant_id": tenant_id,
                "system_id": system_id,
                "table_name": table_name,
            },
            {
                "tenant_id": tenant_id,
                "system_id": system_id,
                "table_name": table_name,
                "rows": records[:5000],
                "row_count": len(records),
                "saved_at": time.time(),
            },
        )
    except Exception:
        pass


def _check_name_unique(
    tenant_id: str,
    name: str,
    project_id: Optional[str],
    exclude_system_id: Optional[str] = None,
) -> None:
    cleaned = (name or "").strip()
    if not cleaned:
        raise PlatformException(
            code="INVALID_SYSTEM_NAME",
            message="Connector name cannot be empty.",
            category=ErrorCategory.VALIDATION_FAILED,
            status_code=400,
        )

    existing = store.list_systems(tenant_id, project_id=project_id) or []
    lowered = cleaned.lower()
    for other in existing:
        if exclude_system_id and other.system_id == exclude_system_id:
            continue
        if (other.name or "").strip().lower() == lowered:
            raise PlatformException(
                code="SYSTEM_NAME_ALREADY_EXISTS",
                message=f"A connector named '{cleaned}' already exists. Choose a unique name.",
                category=ErrorCategory.CONFLICT,
                status_code=409,
                details={"name": cleaned, "existing_system_id": other.system_id},
            )


# -------------------------------------------------------------
# Pre-Connect Ping & Discovery (TA-008)
# -------------------------------------------------------------
@router.post(
    "/systems/test-pre-connect",
    response_model=PreConnectTestResponse,
    summary="Ping and Inspect Remote Database Before Connecting",
)
def test_pre_connect(
    req: PreConnectTestRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    return _test_connector(req, auth)


@router.post("/systems/{system_id}/ping", response_model=PreConnectTestResponse)
def ping_saved_connector(system_id: str, req: PreConnectTestRequest, auth: AuthContext = Depends(get_auth_context)):
    system = _browser_system(system_id, auth)
    endpoint = _endpoint_for_system(auth.tenant_id, system_id)
    same_adapter = system.connector_type.lower() == req.connector_type.strip().lower()
    config = dict(endpoint.connection_params) if endpoint and same_adapter else {}
    config.update(req.connection_config)
    return _test_connector(
        req.model_copy(update={"connection_config": config, "discover_tables": False, "sample_tables": False}), auth,
        secret_ref=endpoint.secret_ref if endpoint and same_adapter else None,
        expose_config=False,
    )


def _test_connector(req: PreConnectTestRequest, auth: AuthContext, *, secret_ref=None, expose_config=True):
    c_type = (req.connector_type or "memory").lower().strip()
    config = dict(req.connection_config or {})
    config.setdefault("endpoint_id", f"preconnect-{auth.tenant_id}-{c_type}")
    masked = _mask_config(config) if expose_config else {}

    try:
        connector = connector_registry.get_connector(
            connector_type=c_type,
            endpoint_config=config,
            secret_ref=secret_ref,
        )
        ping = getattr(connector, "ping_connection", None)
        health = ping() if not req.discover_tables and callable(ping) else connector.test_connection()
    except Exception as e:  # noqa: BLE001
        return PreConnectTestResponse(
            status="FAILED",
            latency_ms=0.0,
            message=f"Connector initialization error: {e}" if expose_config else "Could not initialize this connector.",
            capabilities=[],
            discovered_tables=[],
            masked_config=masked,
        )

    if health.get("status") != "SUCCESS":
        return PreConnectTestResponse(
            status="FAILED",
            latency_ms=float(health.get("latency_ms", 0.0)),
            message=health.get("message", f"Connection to {c_type} failed.") if expose_config else
            "Connection failed. Check the saved endpoint, credentials, and database access.",
            capabilities=health.get("capabilities", []),
            discovered_tables=[],
            masked_config=masked,
        )

    try:
        tables = connector.list_tables() if req.discover_tables else []
    except Exception as e:  # noqa: BLE001
        return PreConnectTestResponse(
            status="FAILED",
            latency_ms=float(health.get("latency_ms", 0.0)),
            message=f"Connected, but schema/table discovery failed: {e}",
            capabilities=health.get("capabilities", []),
            discovered_tables=[],
            masked_config=masked,
        )

    discovered: List[DiscoveredTableItem] = []
    SAMPLE_LIMIT = 25
    SAMPLE_TABLES_MAX = 5

    for idx, t in enumerate(tables[:250]):
        name = t.get("name", "table")
        sample_rows = []
        if req.sample_tables and idx < SAMPLE_TABLES_MAX:
            try:
                if hasattr(connector, "read_rows"):
                    sample_rows = connector.read_rows(name, offset=0, limit=SAMPLE_LIMIT)
                else:
                    sample_rows = connector.read_table(name, limit=SAMPLE_LIMIT)
            except Exception:  # noqa: BLE001
                sample_rows = []
        discovered.append(
            DiscoveredTableItem(
                name=name,
                row_count=int(t.get("row_count", 0)),
                column_count=len(t.get("columns", [])),
                columns=[
                    {
                        "name": c.get("name"),
                        "datatype": c.get("datatype"),
                        "is_pk": str(bool(c.get("is_pk"))),
                    }
                    for c in t.get("columns", [])
                ],
                sample_records=sample_rows,
            )
        )

    conn_warning = health.get("warning")
    last_err = getattr(connector, "last_error", None)
    if not conn_warning and last_err and ("403" in last_err or "permission denied" in last_err or "42501" in last_err):
        conn_warning = (
            f"Connected to database catalog, but read access was denied ({last_err}). "
            "In Supabase, execute in SQL Editor: "
            "GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role; "
            "GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;"
        )

    return PreConnectTestResponse(
        status="SUCCESS",
        latency_ms=float(health.get("latency_ms", 0.0)),
        message=health.get("message", f"Connected to {c_type}"),
        warning=conn_warning,
        capabilities=health.get("capabilities", []),
        discovered_tables=discovered,
        masked_config=masked,
    )


@router.post(
    "/systems/test-pre-connect/preview",
    response_model=Dict[str, Any],
    summary="Fetch paginated live rows for a specific table before connecting",
)
def preview_preconnect_table(
    req: PreConnectPreviewRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    c_type = (req.connector_type or "memory").lower().strip()
    config = dict(req.connection_config or {})
    config.setdefault("endpoint_id", f"preview-{auth.tenant_id}-{c_type}")

    table_name = (req.table_name or "").strip()
    if not table_name:
        raise PlatformException(
            code="INVALID_TABLE_NAME",
            message="Table name is required for preview.",
            category=ErrorCategory.VALIDATION_FAILED,
            status_code=400,
        )

    offset = max(0, int(req.offset or 0))
    limit = max(1, min(int(req.limit or 25), 200))

    try:
        connector = connector_registry.get_connector(
            connector_type=c_type,
            endpoint_config=config,
        )
        if hasattr(connector, "read_rows"):
            rows = connector.read_rows(table_name, offset=offset, limit=limit)
        else:
            all_rows = connector.read_table(table_name, limit=offset + limit)
            rows = all_rows[offset : offset + limit]

        total = None
        try:
            tbls = connector.list_tables()
            for t in tbls:
                if t.get("name") == table_name:
                    total = int(t.get("row_count", 0))
                    break
        except Exception:
            pass

        warning = None
        if len(rows) == 0:
            last_err = getattr(connector, "last_error", None)
            jwt_role = getattr(connector, "jwt_role", None)
            if last_err and ("403" in last_err or "permission denied" in last_err or "42501" in last_err):
                warning = (
                    f"0 records returned due to database permissions: {last_err}.\n\n"
                    "In Supabase, execute in your Supabase SQL Editor:\n"
                    "GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;\n"
                    "GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;\n"
                    "GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;\n"
                    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;"
                )
            elif jwt_role == "anon":
                warning = (
                    "0 records returned. Your Supabase connector is using the public 'anon' key. "
                    "In Supabase, Row Level Security (RLS) is enabled by default on tables, which blocks read access for anon keys. "
                    "To view records, edit this connector and use the 'service_role' key (found in Supabase Dashboard -> Project Settings -> API) "
                    "or connect via a direct PostgreSQL connection string."
                )
            elif last_err:
                warning = f"0 records returned: {last_err}"

        return {
            "table_name": table_name,
            "rows": rows,
            "offset": offset,
            "limit": limit,
            "total": total,
            "has_more": len(rows) == limit and (total is None or (offset + len(rows)) < total),
            "warning": warning,
        }
    except PlatformException:
        raise
    except Exception as e:
        raise PlatformException(
            code="PREVIEW_TABLE_FAILED",
            message=f"Failed to read rows from '{table_name}': {e}",
            category=ErrorCategory.PLATFORM_RESOURCE,
            status_code=400,
        )


# -------------------------------------------------------------
# Systems Catalog & Lifecycle (Scoped to Project + Creator)
# -------------------------------------------------------------
@router.get(
    "/systems",
    response_model=List[SystemResponseItem],
    summary="List Registered Enterprise Systems Created by User",
)
def list_systems(
    project_id: Optional[str] = Query(
        default=None,
        description="Project ID filter. Only returns connectors created by the current user.",
    ),
    auth: AuthContext = Depends(get_auth_context),
):
    user_projects = store.list_projects(
        auth.tenant_id, user_id=auth.user_id, user_email=auth.email
    )
    allowed_project_ids = {p.project_id for p in user_projects}

    effective_project_id = (project_id or "").strip()
    if effective_project_id:
        if effective_project_id not in allowed_project_ids:
            return []
    elif user_projects:
        effective_project_id = user_projects[0].project_id
    else:
        return []

    systems = store.list_systems(
        auth.tenant_id, project_id=effective_project_id
    )
    endpoints = store.get_endpoints_for_systems(
        auth.tenant_id, {system.system_id for system in systems}
    )
    out: List[SystemResponseItem] = []
    for s in systems:
        ep = endpoints.get(s.system_id)
        if not _is_owned_by_user(s, ep, auth, allowed_project_ids):
            continue
        config_summary = _mask_config(ep.connection_params) if ep else {}
        out.append(
            SystemResponseItem(
                system_id=s.system_id,
                project_id=s.project_id,
                name=s.name,
                kind=s.kind.value if hasattr(s.kind, "value") else str(s.kind),
                adapter_type=s.connector_type,
                connector_type=s.connector_type,
                classification=s.classification,
                purpose=getattr(s, "purpose", None),
                environment=getattr(s, "environment", "Production"),
                created_at=s.created_at,
                config_summary=config_summary,
            )
        )
    return out


@router.post(
    "/systems",
    response_model=SystemResponseItem,
    status_code=201,
    summary="Register Enterprise System and Connector Configuration",
)
def register_system(
    req: DirectSystemCreateRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    project_id = (req.project_id or "").strip()
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)

    _check_name_unique(auth.tenant_id, req.name, project_id)

    connector_type = (req.adapter_type or req.connector_type or "memory").lower().strip()
    kind_str = (req.kind or "SOURCE").upper().strip()
    kind_enum = getattr(SystemKind, kind_str, SystemKind.SOURCE)

    system_obj = System(
        project_id=project_id,
        name=req.name.strip(),
        kind=kind_enum,
        connector_type=connector_type,
        classification=req.classification or "CONFIDENTIAL",
        purpose=req.purpose,
        environment=req.environment or "Production",
    )
    if hasattr(system_obj, "created_by"):
        system_obj.created_by = auth.user_id
    if hasattr(system_obj, "created_by_email"):
        system_obj.created_by_email = auth.email

    saved_system = store.save_system(auth.tenant_id, system_obj)

    cfg = dict(req.connection_config or {})
    cfg["endpoint_id"] = saved_system.system_id
    if auth.user_id:
        cfg["_created_by"] = auth.user_id
    if auth.email:
        cfg["_created_by_email"] = auth.email

    ep = Endpoint(
        system_id=saved_system.system_id,
        environment_id=f"env-{system_obj.environment.lower()}",
        name=f"{req.name}-Endpoint",
        connection_params=cfg,
    )
    store.save_endpoint(auth.tenant_id, ep)

    config_summary = _mask_config(cfg)

    if req.initial_tables:
        connector = _resolve_connector(auth.tenant_id, saved_system)
        for tbl in req.initial_tables:
            tbl_name = tbl.get("name", "table_1")
            cols = tbl.get("columns", [])
            records = tbl.get("sample_records", []) or []

            if records:
                try:
                    connector.write_records(tbl_name, records, mode="replace")
                except Exception:
                    pass
                _persist_rows_for_table(
                    auth.tenant_id, saved_system.system_id, tbl_name, records
                )
            else:
                try:
                    if hasattr(connector, "_tables"):
                        connector._tables.setdefault(tbl_name, [])
                except Exception:
                    pass
                _persist_rows_for_table(
                    auth.tenant_id, saved_system.system_id, tbl_name, []
                )

            fields = [
                FieldDefinition(
                    dataset_id="temp",
                    name=c.get("name", f"col_{i}"),
                    datatype=c.get("datatype", "string"),
                    ordinal=i + 1,
                    is_primary_key=bool(c.get("is_pk", i == 0)),
                )
                for i, c in enumerate(cols)
            ]
            try:
                ds = metadata_service.register_dataset(
                    tenant_id=auth.tenant_id,
                    system_id=saved_system.system_id,
                    physical_name=tbl_name,
                    fields=fields,
                )
                if records:
                    try:
                        discovery_service.profile_records(
                            tenant_id=auth.tenant_id,
                            dataset_id=ds.dataset_id,
                            records=records,
                        )
                    except Exception:
                        pass
            except Exception:
                pass

    return SystemResponseItem(
        system_id=saved_system.system_id,
        project_id=saved_system.project_id,
        name=saved_system.name,
        kind=saved_system.kind.value if hasattr(saved_system.kind, "value") else str(saved_system.kind),
        adapter_type=saved_system.connector_type,
        connector_type=saved_system.connector_type,
        classification=saved_system.classification,
        purpose=saved_system.purpose,
        environment=saved_system.environment,
        created_at=saved_system.created_at,
        config_summary=config_summary,
    )


@router.get(
    "/systems/{system_id}",
    response_model=SystemResponseItem,
    summary="Get System Details",
)
def get_system(system_id: str, auth: AuthContext = Depends(get_auth_context)):
    s = store.get_system(auth.tenant_id, system_id)
    if not s:
        raise PlatformException(
            code="SYSTEM_NOT_FOUND",
            message=f"System '{system_id}' was not found",
            category=ErrorCategory.NOT_FOUND,
            status_code=404,
        )
    ep = _endpoint_for_system(auth.tenant_id, system_id)
    if not _is_owned_by_user(s, ep, auth):
        raise PlatformException(
            code="SYSTEM_NOT_FOUND",
            message=f"System '{system_id}' was not found",
            category=ErrorCategory.NOT_FOUND,
            status_code=404,
        )
    return SystemResponseItem(
        system_id=s.system_id,
        project_id=s.project_id,
        name=s.name,
        kind=s.kind.value if hasattr(s.kind, "value") else str(s.kind),
        adapter_type=s.connector_type,
        connector_type=s.connector_type,
        classification=s.classification,
        purpose=getattr(s, "purpose", None),
        environment=getattr(s, "environment", "Production"),
        created_at=s.created_at,
        config_summary=_mask_config(ep.connection_params) if ep else {},
    )


@router.put(
    "/systems/{system_id}",
    response_model=SystemResponseItem,
    summary="Update System / Connector Configuration",
)
def update_system(
    system_id: str,
    req: DirectSystemUpdateRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    s = store.get_system(auth.tenant_id, system_id)
    ep = _endpoint_for_system(auth.tenant_id, system_id)
    if not s or not _is_owned_by_user(s, ep, auth):
        raise PlatformException(
            code="SYSTEM_NOT_FOUND",
            message=f"System '{system_id}' was not found",
            category=ErrorCategory.NOT_FOUND,
            status_code=404,
        )

    if req.name is not None:
        new_name = req.name.strip()
        if not new_name:
            raise PlatformException(
                code="INVALID_SYSTEM_NAME",
                message="Connector name cannot be empty.",
                category=ErrorCategory.VALIDATION_FAILED,
                status_code=400,
            )
        _check_name_unique(
            auth.tenant_id,
            new_name,
            s.project_id,
            exclude_system_id=s.system_id,
        )
        s.name = new_name

    if req.kind is not None:
        kind_enum = getattr(SystemKind, req.kind.upper(), None)
        if kind_enum:
            s.kind = kind_enum
    if req.classification is not None:
        s.classification = req.classification
    if req.purpose is not None:
        s.purpose = req.purpose
    if req.environment is not None:
        s.environment = req.environment

    switched_connector = False
    if req.connector_type is not None or req.adapter_type is not None:
        new_ct = (req.connector_type or req.adapter_type or "").lower().strip()
        if new_ct and new_ct != s.connector_type:
            s.connector_type = new_ct
            switched_connector = True

    store.save_system(auth.tenant_id, s)

    if ep is None:
        ep = Endpoint(
            system_id=system_id,
            environment_id=f"env-{(s.environment or 'production').lower()}",
            name=f"{s.name}-Endpoint",
            connection_params={"endpoint_id": system_id},
        )

    if req.connection_config:
        merged = dict(ep.connection_params or {})
        for k, v in req.connection_config.items():
            merged[k] = v
        merged["endpoint_id"] = system_id
        if auth.user_id:
            merged["_created_by"] = auth.user_id
        if auth.email:
            merged["_created_by_email"] = auth.email
        ep.connection_params = merged
    if req.secret_ref is not None:
        ep.secret_ref = req.secret_ref or None
    if req.environment is not None:
        ep.environment_id = f"env-{req.environment.lower()}"

    store.save_endpoint(auth.tenant_id, ep)

    if switched_connector:
        try:
            mongo_manager.delete_many(
                "dataset_rows",
                {"tenant_id": auth.tenant_id, "system_id": system_id},
            )
            mongo_manager.delete_many(
                "datasets",
                {"tenant_id": auth.tenant_id, "system_id": system_id},
            )
        except Exception:
            pass

    return SystemResponseItem(
        system_id=s.system_id,
        project_id=s.project_id,
        name=s.name,
        kind=s.kind.value if hasattr(s.kind, "value") else str(s.kind),
        adapter_type=s.connector_type,
        connector_type=s.connector_type,
        classification=s.classification,
        purpose=s.purpose,
        environment=s.environment,
        created_at=s.created_at,
        config_summary=_mask_config(ep.connection_params),
    )


@router.delete(
    "/systems/{system_id}",
    response_model=Dict[str, Any],
    summary="Delete Connected System",
)
def delete_system(system_id: str, auth: AuthContext = Depends(get_auth_context)):
    s = store.get_system(auth.tenant_id, system_id)
    ep = _endpoint_for_system(auth.tenant_id, system_id)
    if not s or not _is_owned_by_user(s, ep, auth):
        raise PlatformException(
            code="SYSTEM_NOT_FOUND",
            message=f"System '{system_id}' was not found",
            category=ErrorCategory.NOT_FOUND,
            status_code=404,
        )
    with store._lock:
        if system_id in store._systems.get(auth.tenant_id, {}):
            del store._systems[auth.tenant_id][system_id]

        mongo_manager.delete_one("systems", {"tenant_id": auth.tenant_id, "system_id": system_id})
        mongo_manager.delete_many("endpoints", {"tenant_id": auth.tenant_id, "system_id": system_id})
        mongo_manager.delete_many("datasets", {"tenant_id": auth.tenant_id, "system_id": system_id})
        mongo_manager.delete_many("dataset_rows", {"tenant_id": auth.tenant_id, "system_id": system_id})
    return {"status": "DELETED", "system_id": system_id}


@router.get(
    "/systems/{system_id}/tables",
    response_model=Dict[str, Any],
    summary="Paginated table list",
)
def list_tables_paginated(
    system_id: str,
    q: str = Query(default=""),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=500),
    auth: AuthContext = Depends(get_auth_context),
):
    s = _browser_system(system_id, auth)

    connector = _resolve_connector(auth.tenant_id, s)
    try:
        all_tables = connector.list_tables()
    except Exception as e:
        raise PlatformException(
            code="LIST_TABLES_FAILED",
            message=f"Connector list_tables failed: {e}",
            category=ErrorCategory.PLATFORM_RESOURCE,
            status_code=502,
        )

    if q.strip():
        ql = q.strip().lower()
        all_tables = [t for t in all_tables if ql in (t.get("name") or "").lower()]

    total = len(all_tables)
    page = all_tables[offset : offset + limit]

    tables_out = [
        {
            "name": t.get("name"),
            "row_count": int(t.get("row_count") or 0),
            "column_count": len(t.get("columns") or []),
        }
        for t in page
    ]

    return {
        "system_id": system_id,
        "tables": tables_out,
        "total": total,
        "offset": offset,
        "limit": limit,
        "query": q,
    }


def _schema_metadata(connector):
    try:
        read_catalog = getattr(connector, "schema_catalog", None)
        if read_catalog:
            tables, declared = read_catalog()
        else:
            read_tables = getattr(connector, "schema_tables", connector.list_tables)
            read_constraints = getattr(connector, "schema_constraints", None)
            tables = read_tables()
            declared = read_constraints() if read_constraints else None
    except Exception as exc:
        raise PlatformException(
            code="SCHEMA_DISCOVERY_FAILED",
            message="The connector could not read schema metadata. Check the connection and catalog permissions.",
            category=ErrorCategory.PLATFORM_RESOURCE,
            status_code=502,
        ) from exc

    by_identity = {(t.get("database"), t.get("table_name", t["name"])): t["name"] for t in tables}
    tables_by_name = {t["name"]: {**t, "constraints": []} for t in tables}
    for item in declared or []:
        schema, raw_name = item.get("table_schema"), item["table_name"]
        name = by_identity.get((schema, raw_name), raw_name if schema is None else None)
        if name not in tables_by_name:
            continue
        constraint = {key: value for key, value in item.items() if key not in (
            "table_schema", "table_name", "column_name", "referenced_column",
        )}
        parent = item.get("referenced_table")
        if parent:
            parent_schema = item.get("referenced_schema")
            constraint["referenced_table"] = by_identity.get(
                (parent_schema, parent), f"{parent_schema}.{parent}" if parent_schema else parent,
            )
        tables_by_name[name]["constraints"].append(constraint)

    coverage = "catalog" if declared is not None else "unavailable"
    if getattr(connector, "name", None) == "supabase" and declared is None:
        coverage = "openapi"
    if getattr(connector, "name", None) == "relational":
        coverage = "sqlite"

    for table in tables_by_name.values():
        columns = table.get("columns") or []
        constraints = table["constraints"]
        if coverage in {"openapi", "sqlite"}:
            primary = sorted((c for c in columns if c.get("is_pk") is True), key=lambda c: c.get("pk_position", 0))
            if primary:
                constraints.insert(0, {"kind": "PRIMARY KEY", "columns": [c["name"] for c in primary]})
        for column in columns:
            constraints.extend(column.get("references") or [])
        # SQLite permits REFERENCES parent without an explicit column list.
        for constraint in constraints:
            refs = constraint.get("referenced_columns") or []
            if refs and all(field is None for field in refs):
                parent = tables_by_name.get(constraint["referenced_table"], {})
                pk = sorted((c for c in parent.get("columns", []) if c.get("pk_position")), key=lambda c: c["pk_position"])
                if len(pk) == len(refs):
                    constraint["referenced_columns"] = [c["name"] for c in pk]
    return tables_by_name, coverage


@router.get("/systems/{system_id}/schema-graph", summary="Get table and foreign-key metadata for a connector")
def get_schema_graph(system_id: str, auth: AuthContext = Depends(get_auth_context)):
    system = _browser_system(system_id, auth)
    tables, coverage = _schema_metadata(_resolve_connector(auth.tenant_id, system))
    return {
        "coverage": coverage,
        "tables": [
            {"name": t["name"], "column_count": len(t.get("columns") or [])}
            for t in tables.values()
        ],
        "relationships": [
            {**constraint, "table": t["name"]}
            for t in tables.values()
            for constraint in t["constraints"]
            if constraint["kind"] == "FOREIGN KEY" and constraint.get("referenced_table")
        ],
    }


@router.get("/systems/{system_id}/tables/{table_name}", summary="Get schema for a single table")
def get_table_schema(system_id: str, table_name: str, auth: AuthContext = Depends(get_auth_context)):
    system = _browser_system(system_id, auth)
    tables, coverage = _schema_metadata(_resolve_connector(auth.tenant_id, system))
    table = tables.get(table_name)
    if not table:
        raise PlatformException(
            code="TABLE_NOT_FOUND", message=f"Table '{table_name}' not found in connector",
            category=ErrorCategory.NOT_FOUND, status_code=404,
        )
    columns = [
        {**c, "is_pk": c.get("is_pk") in (True, "true", "True")}
        for c in table.get("columns") or []
    ]
    return {
        "system_id": system_id, "name": table_name,
        "row_count": int(table.get("row_count") or 0), "column_count": len(columns),
        "columns": columns, "constraints": table["constraints"], "coverage": coverage,
        "definition": table.get("definition"),
    }


class TruncateTableRequest(BaseModel):
    confirmation: str = Field(min_length=1, max_length=512)


@router.post("/systems/{system_id}/tables/{table_name}/truncate", summary="Remove all rows from one connector table")
def truncate_connector_table(
    system_id: str, table_name: str, req: TruncateTableRequest, auth: AuthContext = Depends(get_auth_context),
):
    system = _browser_system(system_id, auth)
    if req.confirmation != table_name:
        raise PlatformException(code="TABLE_CONFIRMATION_REQUIRED", message="Confirm the exact table name.", status_code=422)
    connector = _resolve_connector(auth.tenant_id, system)
    truncate = getattr(connector, "truncate_table", None)
    if not callable(truncate):
        raise PlatformException(code="TRUNCATE_UNSUPPORTED", message="This connector does not support table truncation.", status_code=422)
    try:
        truncate(table_name)
    except LookupError as exc:
        raise PlatformException(code="TABLE_NOT_FOUND", message=str(exc), status_code=404) from exc
    except NotImplementedError as exc:
        raise PlatformException(code="TRUNCATE_UNSUPPORTED", message=str(exc), status_code=422) from exc
    except Exception as exc:
        raise PlatformException(
            code="TRUNCATE_FAILED", message="The database rejected the truncate request. Check table permissions and foreign-key dependencies.",
            status_code=409,
        ) from exc
    return {"system_id": system_id, "table_name": table_name, "status": "TRUNCATED"}


@router.get(
    "/systems/{system_id}/tables/{table_name}/preview",
    response_model=Dict[str, Any],
    summary="Paginated row preview for a single table",
)
def preview_table_rows(
    system_id: str,
    table_name: str,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=500),
    include_total: bool = True,
    cursor: str | None = Query(default=None, max_length=128),
    auth: AuthContext = Depends(get_auth_context),
):
    s = _browser_system(system_id, auth)

    connector = _resolve_connector(auth.tenant_id, s)

    total: Optional[int] = None
    if include_total:
        try:
            listed = next((t for t in connector.list_tables() if t.get("name") == table_name), None)
            if listed is not None:
                total = int(listed.get("row_count") or 0)
        except Exception:
            pass

    reader = getattr(connector, "read_rows", None)
    browse = getattr(connector, "browse_rows", None)
    next_cursor = None
    if not callable(reader) and offset + limit > 5000:
        raise PlatformException(
            code="CONNECTOR_PAGE_LIMIT",
            message="This adapter supports browsing only the first 5,000 records. Use a connector with native pagination for deeper pages.",
            status_code=422,
        )
    try:
        if callable(browse):
            rows_out, next_cursor = browse(table_name, offset, limit, cursor)
        elif callable(reader):
            rows_out = reader(table_name, offset=offset, limit=limit + 1)
        else:
            all_rows = connector.read_table(table_name, limit=min(offset + limit + 1, 5000))
            rows_out = all_rows[offset : offset + limit + 1]
    except Exception as e:
        raise PlatformException(
            code="READ_TABLE_FAILED",
            message=f"Connector read_table failed: {e}",
            category=ErrorCategory.PLATFORM_RESOURCE,
            status_code=502,
        )

    has_more = len(rows_out) > limit
    rows_out = rows_out[:limit]

    warning = None
    if len(rows_out) == 0:
        last_err = getattr(connector, "last_error", None)
        jwt_role = getattr(connector, "jwt_role", None)
        c_type = (getattr(s, "type", "") or getattr(s, "connector_type", "") or "").lower()
        if last_err and ("403" in last_err or "permission denied" in last_err or "42501" in last_err):
            warning = (
                f"0 records returned due to database permissions: {last_err}.\n\n"
                "In Supabase, execute in your Supabase SQL Editor:\n"
                "GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;\n"
                "GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;\n"
                "GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;\n"
                "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;"
            )
        elif jwt_role == "anon":
            warning = (
                "0 records returned. Your Supabase connector is using the public 'anon' key. "
                "In Supabase, Row Level Security (RLS) is enabled by default on tables, which blocks read access for anon keys. "
                "To view records, edit this connector and use the 'service_role' key (found in Supabase Dashboard -> Project Settings -> API) "
                "or connect via a direct PostgreSQL connection string."
            )
        elif last_err:
            warning = f"0 records returned: {last_err}"

    return {
        "system_id": system_id,
        "table": table_name,
        "rows": rows_out,
        "offset": offset,
        "limit": limit,
        "total": total,
        "has_more": has_more,
        "next_cursor": next_cursor,
        "warning": warning,
    }
