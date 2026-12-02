"""
Migration API.

Endpoints for creating runs, approving the load gate, aborting,
signing off, and building the review context.
"""

from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from app.api.middleware.auth_rbac import AuthContext, get_auth_context
from app.models.migration import (
    LoadMode,
    MigrationLogEntry,
    MigrationManifest,
    MigrationRun,
    ReviewContext,
    ReviewMode,
)
from app.services.migration_service import migration_service
from app.services.migration_error_explanation import explain_migration_error
from app.services.pair_mapping_service import pair_mapping_service
from app.core.errors import PlatformException
from app.db.store import store
from app.core.security import compute_sha256

from app.services.project_service import project_service

router = APIRouter()


def _require_run(run_id: str, auth: AuthContext) -> MigrationRun:
    run = store.get_migration_run(auth.tenant_id, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    project_service.require_workspace(auth.tenant_id, run.project_id, auth.user_id, auth.email)
    return run

# ═══════════════════════════════════════════════════════════════
# Request bodies
# ═══════════════════════════════════════════════════════════════

class TableLoadOverride(BaseModel):
    source_table: str
    target_table: str
    load_mode: LoadMode = LoadMode.UPSERT
    primary_key_columns: Optional[List[str]] = None
    additional_unique_columns: Optional[List[str]] = Field(default=None, max_length=16)
    control_total_columns: Optional[List[str]] = None
    masking_columns: Optional[List[str]] = None

class CreateRunRequest(BaseModel):
    project_id: str
    pair_mapping_set_id: str
    included_pair_ids: Optional[List[str]] = None
    table_order: Optional[List[str]] = None
    batch_size: Optional[int] = Field(default=None, ge=100, le=50_000)
    review_mode: ReviewMode = ReviewMode.STANDARD
    table_load_overrides: List[TableLoadOverride] = Field(default_factory=list)
    policy_waivers: List[str] = Field(default_factory=list)
    actor: str = "system"

    # ── Human-facing identity (optional) ────────────────────
    # Sent by the "New migration" form. If omitted, the service
    # derives a fallback (e.g. "Source → Target").
    name: Optional[str] = None
    description: Optional[str] = None
    version_tag: Optional[str] = None

@router.post("/migrations/preflight", summary="Check migration configuration before creating a run")
def preview_migration_preflight(req: CreateRunRequest, auth: AuthContext = Depends(get_auth_context)):
    project_service.require_workspace(auth.tenant_id, req.project_id, auth.user_id, auth.email)
    mapping = pair_mapping_service.get_set(auth.tenant_id, req.pair_mapping_set_id)
    if not mapping or mapping.project_id != req.project_id:
        raise HTTPException(status_code=404, detail="Column mapping not found in this project.")
    findings = []
    load_order = []
    destination_check = None
    if mapping.status != "APPROVED":
        findings.append({"severity": "error", "code": "MAPPING_NOT_APPROVED", "fields": [],
                         "message": "This column mapping is still a draft.", "hint": "Approve it in Schema Mapping first."})
    try:
        configs = migration_service._build_table_configs(
            mapping, [item.model_dump(exclude_none=True) for item in req.table_load_overrides],
            req.included_pair_ids, findings=findings,
        )
        target = store.get_system(auth.tenant_id, mapping.target_system_id) if mapping.target_system_id else None
        if not any(item["severity"] == "error" for item in findings):
            manifest = MigrationManifest(
                project_id=req.project_id, target_system_id=mapping.target_system_id or "",
                table_load_configs=configs, table_order=req.table_order,
            )
            load_order = migration_service.preview_table_order(auth.tenant_id, manifest, mapping, target, findings)
            try:
                destination_check = migration_service.preview_destination_conflicts(auth.tenant_id, mapping, target, configs, findings)
            except Exception:
                findings.append({
                    "severity": "warning", "code": "DESTINATION_KEY_CHECK_UNAVAILABLE", "fields": [],
                    "message": "Destination key checks could not be completed.",
                    "hint": "Check the source and destination connections, then retry preflight.",
                })
        if target and str(target.connector_type).lower() == "supabase":
            for config in configs:
                if config.generated_integer_keys:
                    findings.append({
                        "severity": "warning", "code": "SUPABASE_IDENTITY_KEYS", "table": config.target_table,
                        "fields": config.generated_integer_keys,
                        "message": "Supabase can assign its own IDs for GENERATED ALWAYS identity columns during Append.",
                        "hint": "Review any foreign-key mappings that depend on these IDs.",
                    })
    except PlatformException as exc:
        findings.append({"severity": "error", "code": exc.code, "fields": exc.details.get("fields", []),
                         "table": exc.details.get("table"),
                         "message": exc.message, "hint": exc.remediation_hint})
    return {
        "ready": not any(item["severity"] == "error" for item in findings), "findings": findings,
        "load_order": load_order, "destination_check": destination_check,
    }


class ApproveLoadRequest(BaseModel):
    actor: str = Field(..., description="Reviewer email")
    comments: str = ""
    waivers_accepted: List[str] = Field(default_factory=list)

class AbortRequest(BaseModel):
    actor: str
    reason: str = ""

class SignoffRequest(BaseModel):
    actor: str
    comments: str = ""

class ActionRequest(BaseModel):
    actor: str = "system"

class RunTableBatchRequest(BaseModel):
    offset: int = 0
    batch_size: int = 500
    actor: str = "system"

# ═══════════════════════════════════════════════════════════════
# Endpoints
# ═══════════════════════════════════════════════════════════════

@router.post(
    "/migrations/draft",
    response_model=MigrationRun,
    status_code=201,
    summary="Create a migration draft",
)
def create_migration_draft(
    req: CreateRunRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Creates a migration draft with selected source, target, and tables
    without launching execution immediately.
    """
    project_service.require_workspace(auth.tenant_id, req.project_id, auth.user_id, auth.email)
    overrides = [
        o.model_dump(exclude_none=True) for o in req.table_load_overrides
    ]
    return migration_service.create_draft(
        tenant_id=auth.tenant_id,
        project_id=req.project_id,
        pair_mapping_set_id=req.pair_mapping_set_id,
        review_mode=req.review_mode.value,
        table_load_overrides=overrides,
        included_pair_ids=req.included_pair_ids,
        table_order=req.table_order,
        batch_size=req.batch_size,
        policy_waivers=req.policy_waivers,
        actor=req.actor,
        name=req.name,
        description=req.description,
        version_tag=req.version_tag or "1.0.0",
    )

@router.post(
    "/migrations",
    response_model=MigrationRun,
    status_code=201,
    summary="Start a migration run",
)
def create_migration(
    req: CreateRunRequest,
    batch_size: Optional[int] = Query(
        default=None,
        ge=100,
        le=50_000,
        description=(
            "Rows per read/write batch. Overrides MIGRATION_BATCH_SIZE "
            "for this run only. Defaults to 5000."
        ),
    ),
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Creates a run from an approved pair-mapping set.

    The run streams tables batch-by-batch (default 5,000 rows) so tables
    of tens of millions of rows can migrate without loading everything
    into memory at once.

    If the load gate is triggered (warnings, PII, destructive load, or
    STRICT mode), the run lands in `AWAITING_LOAD_REVIEW`. Otherwise it
    proceeds to load + reconcile and auto-signs-off when clean.
    """
    project_service.require_workspace(auth.tenant_id, req.project_id, auth.user_id, auth.email)
    # exclude_none=True prevents Optional[List[str]] fields that were
    # left unset (or explicitly null) from arriving at the service as
    # `{"primary_key_columns": None, ...}`.
    overrides = [
        o.model_dump(exclude_none=True) for o in req.table_load_overrides
    ]

    return migration_service.create_run(
        tenant_id=auth.tenant_id,
        project_id=req.project_id,
        pair_mapping_set_id=req.pair_mapping_set_id,
        review_mode=req.review_mode.value,
        table_load_overrides=overrides,
        included_pair_ids=req.included_pair_ids,
        table_order=req.table_order,
        batch_size=batch_size if batch_size is not None else req.batch_size,
        policy_waivers=req.policy_waivers,
        actor=req.actor,
        name=req.name,
        description=req.description,
        version_tag=req.version_tag or "1.0.0",
    )

@router.get(
    "/migrations",
    response_model=List[MigrationRun],
    summary="List migration runs",
)
def list_migrations(
    project_id: Optional[str] = None,
    state: Optional[str] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    List all runs for the tenant, newest first.

    Runs created before the `name` / `version_tag` fields existed are
    back-filled here (from the manifest or the parent pair-mapping set)
    so the UI always has something meaningful to render.
    """
    runs = store.list_migration_runs(
        auth.tenant_id, project_id=project_id, state=state
    )
    return [
        migration_service._backfill_run_identity(auth.tenant_id, r)
        for r in runs
    ]

@router.get(
    "/migrations/{run_id}",
    response_model=MigrationRun,
    response_model_exclude={"log_entries", "logged_status"},
    summary="Get migration run details",
)
def get_migration(
    run_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    run = _require_run(run_id, auth)
    return migration_service._backfill_run_identity(auth.tenant_id, run)


@router.get("/migrations/{run_id}/logs", summary="Read chronological migration diagnostics")
def get_migration_logs(
    run_id: str,
    page: int = Query(default=1, ge=1),
    size: int = Query(default=25, ge=1, le=100),
    level: Optional[Literal["INFO", "WARNING", "ERROR"]] = None,
    search: str = Query(default="", max_length=150),
    auth: AuthContext = Depends(get_auth_context),
):
    run = _require_run(run_id, auth)
    entries = list(run.log_entries)
    if not entries:
        entries.append(MigrationLogEntry(log_id=f"{run_id}-status", timestamp=run.completed_at or run.started_at or run.created_at,
                                         phase=run.phase.value, message=f"Current status · {run.state.replace('_', ' ').lower()}"))
    entries.extend(MigrationLogEntry(log_id=error.error_id, timestamp=error.timestamp, phase="DIAGNOSTICS", level="ERROR",
                                     message=error.error_category.replace("_", " ").capitalize(), table=error.target_table or error.table_name)
                   for error in run.error_records)
    query = search.strip().casefold()
    filtered = sorted((entry for entry in entries if (not level or entry.level == level)
                       and query in f"{entry.message} {entry.table or ''} {entry.phase}".casefold()),
                      key=lambda entry: entry.timestamp, reverse=True)
    offset = (page - 1) * size
    return {"items": filtered[offset:offset + size], "total": len(filtered), "dropped": run.dropped_log_entries}


@router.get("/migrations/{run_id}/quality", summary="Get validation and reconciliation evidence")
def get_quality_checks(run_id: str, auth: AuthContext = Depends(get_auth_context)):
    run = _require_run(run_id, auth)
    grouped: dict[tuple, dict] = {}
    for result in store.list_validations_for_run(auth.tenant_id, run_id):
        table = result.details.get("target_table")
        key = (table, result.rule_id, result.severity.value)
        summary = grouped.setdefault(key, {"table": table, "rule_id": result.rule_id,
                                           "severity": result.severity.value, "checked": 0, "failed": 0})
        summary["checked"] += result.total_records
        summary["failed"] += result.failed_count
    return {
        "validations": list(grouped.values()),
        "reconciliations": store.list_reconciliations_for_run(auth.tenant_id, run_id),
        "evidence_verified": compute_sha256(run.signed_evidence) == run.signoff.evidence_hash
        if run.signed_evidence is not None and run.signoff else None,
    }


@router.get("/migrations/{run_id}/validation-errors", summary="List failed migration validation checks")
def get_validation_errors(run_id: str, auth: AuthContext = Depends(get_auth_context)):
    _require_run(run_id, auth)
    return [
        {"id": result.result_id, "table": result.details.get("target_table"), "rule": result.rule_id,
         "severity": result.severity.value, "checked": result.total_records, "failed": result.failed_count,
         "fields": result.details.get("target_fields", []),
         "samples": [{"reason": sample.get("reason"), "fields": sample.get("failed_fields", [])}
                     for sample in result.sample_failures[:5]]}
        for result in store.list_validations_for_run(auth.tenant_id, run_id) if not result.passed
    ]


@router.get("/migrations/{run_id}/evidence", summary="Export the signed run evidence")
def get_signed_evidence(run_id: str, auth: AuthContext = Depends(get_auth_context)):
    run = _require_run(run_id, auth)
    if not run.signoff or run.signed_evidence is None:
        raise HTTPException(status_code=404, detail="Signed evidence is unavailable for this run")
    return {
        "signoff": run.signoff,
        "evidence": run.signed_evidence,
        "verified": compute_sha256(run.signed_evidence) == run.signoff.evidence_hash,
    }

@router.get(
    "/migrations/{run_id}/manifest",
    response_model=MigrationManifest,
    summary="Get the run's manifest",
)
def get_manifest(
    run_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    run = _require_run(run_id, auth)
    manifest = store.get_migration_manifest(auth.tenant_id, run.manifest_id)
    if not manifest:
        raise HTTPException(status_code=404, detail="Manifest not found")
    return manifest

@router.get(
    "/migrations/{run_id}/review-context",
    response_model=ReviewContext,
    summary="Get review context for the load gate",
)
def get_review_context(
    run_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Returns everything a reviewer needs to make the approve/abort
    decision: per-table row counts, warnings, masking flags, and the
    system's recommendation.
    """
    _require_run(run_id, auth)
    return migration_service.build_review_context(auth.tenant_id, run_id)

@router.post(
    "/migrations/{run_id}/approve-load",
    response_model=MigrationRun,
    summary="★ Gate A — approve target write",
)
def approve_load(
    run_id: str,
    req: ApproveLoadRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Reviewer approval of the load gate.

    Triggers the batched load and reconciliation phases for review.
    """
    _require_run(run_id, auth)
    return migration_service.approve_load(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=auth.email or auth.user_id,
        comments=req.comments,
        waivers_accepted=req.waivers_accepted,
    )

@router.post(
    "/migrations/{run_id}/abort",
    response_model=MigrationRun,
    summary="Abort the run before load",
)
def abort_migration(
    run_id: str,
    req: AbortRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Reviewer aborts the run at the load gate. Nothing is written to
    the target. Spool files and staging data are purged.
    """
    _require_run(run_id, auth)
    return migration_service.abort_load(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=auth.email or auth.user_id,
        reason=req.reason,
    )

@router.post(
    "/migrations/{run_id}/signoff",
    response_model=MigrationRun,
    summary="★ Gate B — sign off the completed run",
)
def signoff_migration(
    run_id: str,
    req: SignoffRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    """
    Business sign-off after reconciliation. Locks the evidence bundle
    hash, purges staging, and moves the run to `SIGNED_OFF`.
    """
    _require_run(run_id, auth)
    return migration_service.signoff(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=auth.email or auth.user_id,
        comments=req.comments,
    )

@router.post(
    "/migrations/{run_id}/start",
    response_model=MigrationRun,
    summary="Start or launch execution of a migration",
)
def start_migration(
    run_id: str,
    req: Optional[ActionRequest] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    _require_run(run_id, auth)
    actor = auth.email or auth.user_id
    return migration_service.start_draft_or_run(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=actor,
    )

@router.post(
    "/migrations/{run_id}/pause",
    response_model=MigrationRun,
    summary="Pause a running migration",
)
def pause_migration(
    run_id: str,
    req: Optional[ActionRequest] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    _require_run(run_id, auth)
    actor = auth.email or auth.user_id
    return migration_service.pause_run(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=actor,
    )

@router.post(
    "/migrations/{run_id}/resume",
    response_model=MigrationRun,
    summary="Resume a paused migration",
)
def resume_migration(
    run_id: str,
    req: Optional[ActionRequest] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    _require_run(run_id, auth)
    actor = auth.email or auth.user_id
    return migration_service.resume_run(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        actor=actor,
    )

@router.post(
    "/migrations/{run_id}/tables/{table_name}/run",
    response_model=MigrationRun,
    summary="Run an individual table migration independently",
)
def run_table_migration(
    run_id: str,
    table_name: str,
    req: Optional[ActionRequest] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    _require_run(run_id, auth)
    actor = auth.email or auth.user_id
    return migration_service.run_table(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        table_name=table_name,
        actor=actor,
    )

@router.post(
    "/migrations/{run_id}/tables/{table_name}/run-batch",
    summary="Execute an individual table migration",
)
def run_table_batch(
    run_id: str,
    table_name: str,
    req: RunTableBatchRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    _require_run(run_id, auth)
    return migration_service.run_table_batch(
        tenant_id=auth.tenant_id,
        run_id=run_id,
        table_name=table_name,
        offset=req.offset,
        batch_size=req.batch_size,
        actor=auth.email or auth.user_id,
    )

@router.get(
    "/migrations/{run_id}/errors",
    summary="Get captured diagnostic errors for a migration",
)
def get_migration_errors(
    run_id: str,
    table_name: Optional[str] = None,
    category: Optional[str] = None,
    auth: AuthContext = Depends(get_auth_context),
):
    run = store.get_migration_run(auth.tenant_id, run_id)
    if not run:
        raise HTTPException(status_code=404, detail="Run not found")
    errs = run.error_records or []
    if table_name:
        errs = [e for e in errs if e.table_name == table_name or e.target_table == table_name]
    if category:
        errs = [e for e in errs if e.error_category.upper() == category.upper()]
    return errs

class ExplainMigrationErrorRequest(BaseModel):
    error_id: Optional[str] = Field(default=None, max_length=100)


@router.post("/migrations/{run_id}/errors/explain")
def explain_error(run_id: str, req: ExplainMigrationErrorRequest, auth: AuthContext = Depends(get_auth_context)):
    run = _require_run(run_id, auth)
    if req.error_id is None:
        if run.error:
            return explain_migration_error(run.error)
    else:
        record = next((entry for entry in run.error_records if entry.error_id == req.error_id), None)
        if record:
            return explain_migration_error(record.error_message, record.error_category)
    raise HTTPException(status_code=404, detail="Migration error not found.")


class RetryMigrationRequest(BaseModel):
    use_target_identities: bool = False
    retry_foreign_keys: bool = False


@router.post("/migrations/{run_id}/retry", response_model=MigrationRun)
def retry_migration(run_id: str, req: RetryMigrationRequest, auth: AuthContext = Depends(get_auth_context)):
    run = _require_run(run_id, auth)
    return migration_service.retry_run(auth.tenant_id, run, auth.user_id, req.use_target_identities, req.retry_foreign_keys)


@router.delete(
    "/migrations/{run_id}",
    summary="Delete a migration run or draft",
)
def delete_migration(
    run_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    run = _require_run(run_id, auth)
    migration_service.delete_run(auth.tenant_id, run)
    return {"status": "DELETED", "run_id": run_id}
