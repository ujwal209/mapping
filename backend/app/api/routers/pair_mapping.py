"""HTTP surface — thin wrapper over pair_mapping_service."""

from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from app.api.middleware.auth_rbac import AuthContext, get_auth_context
from app.db.store import store
from app.models.canonical import MappingSetVersion
from app.models.schemas import MappingApprovalRequest, MappingProposalRequest
from app.models.pair_mapping import (
    CreateSetFromTableSetRequest,
    FinalizeSetRequest,
    PairMappingSet,
    ReviewPairRequest,
    RunAIAllRequest,
    RunAIPairRequest,
    SetStatus
)
from app.services.pair_mapping_service import pair_mapping_service
from app.services.mapping_service import mapping_service
from app.services.project_service import project_service

router = APIRouter(tags=["Pair Mapping"])


@router.post("/mapping-sets/{project_id}/proposals", response_model=MappingSetVersion, status_code=201)
def propose_mapping_version(project_id: str, req: MappingProposalRequest, auth: AuthContext = Depends(get_auth_context)):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    return mapping_service.create_mapping_proposals(
        tenant_id=auth.tenant_id, project_id=project_id, source_dataset_id=req.source_dataset_id,
        target_dataset_id=req.target_dataset_id, custom_instructions=req.custom_instructions,
        use_ai=req.use_ai, model_name=req.model_name or "llama-3.3-70b-versatile", api_keys=req.api_keys,
        ontology_version_id=req.ontology_version_id,
    )


@router.post("/mapping-sets/{mapping_id}/versions/{version_tag}/approve", response_model=MappingSetVersion)
def approve_mapping_version(mapping_id: str, version_tag: str, req: MappingApprovalRequest, auth: AuthContext = Depends(get_auth_context)):
    mapping = store.get_mapping_set(auth.tenant_id, mapping_id)
    if not mapping or mapping.version_tag != version_tag:
        raise HTTPException(status_code=404, detail="Mapping version not found")
    project_service.require_workspace(auth.tenant_id, mapping.project_id, auth.user_id, auth.email)
    return mapping_service.approve_mapping_version(auth.tenant_id, mapping_id, auth.email or auth.user_id, req.comments)


def _authorized_set(set_id: str, auth: AuthContext) -> PairMappingSet:
    mapping = pair_mapping_service.get_set(auth.tenant_id, set_id)
    if not mapping:
        raise HTTPException(status_code=404, detail="Pair mapping set not found")
    project_service.require_workspace(auth.tenant_id, mapping.project_id, auth.user_id, auth.email)
    return mapping


@router.post(
    "/pair-mapping-sets",
    response_model=PairMappingSet,
    status_code=201,
    summary="Create a pair mapping set from a table-mapping set",
)
def create_set(
    req: CreateSetFromTableSetRequest,
    project_id: str = Query(...),
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    try:
        return pair_mapping_service.create_draft_from_table_set(
            tenant_id=auth.tenant_id,
            project_id=project_id,
            table_mapping_set_id=req.table_mapping_set_id,
            ontology_version_id=req.ontology_version_id,
            name=req.name,
            version_tag=req.version_tag,
            created_by=auth.user_id,
            approved_only=req.approved_only,
            selected_pairs=req.selected_pairs,
            sync_set_id=req.sync_set_id,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get(
    "/pair-mapping-sets",
    response_model=List[PairMappingSet],
    summary="List pair mapping sets",
)
def list_sets(
    project_id: Optional[str] = Query(default=None),
    table_mapping_set_id: str = Query(default=None),
    auth: AuthContext = Depends(get_auth_context),
):
    from app.services.project_service import project_service

    allowed_ids: Optional[List[str]] = None
    if auth.user_id and auth.user_id not in ("usr-developer", "usr-anonymous"):
        user_projects = project_service.list_projects(
            tenant_id=auth.tenant_id,
            user_id=auth.user_id,
            user_email=auth.email,
        )
        allowed_ids = [p.project_id for p in user_projects]

    eff_project_id = project_id
    if project_id and project_id != "proj-default":
        if allowed_ids is not None and project_id not in allowed_ids:
            return []
        eff_project_id = project_id
    else:
        eff_project_id = None

    return pair_mapping_service.list_sets(
        tenant_id=auth.tenant_id,
        project_id=eff_project_id,
        table_mapping_set_id=table_mapping_set_id,
        user_id=auth.user_id,
        allowed_project_ids=allowed_ids,
    )


@router.get(
    "/pair-mapping-sets/{set_id}",
    response_model=PairMappingSet,
    summary="Get a pair mapping set",
)
def get_set(set_id: str, auth: AuthContext = Depends(get_auth_context)):
    return _authorized_set(set_id, auth)


@router.delete(
    "/pair-mapping-sets/{set_id}",
    summary="Delete a pair mapping set",
)
def delete_set(set_id: str, auth: AuthContext = Depends(get_auth_context)):
    _authorized_set(set_id, auth)
    ok = pair_mapping_service.delete_set(auth.tenant_id, set_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Pair mapping set not found")
    return {"status": "DELETED", "set_id": set_id}


@router.post(
    "/pair-mapping-sets/{set_id}/pairs/{pair_id}/run-ai",
    response_model=PairMappingSet,
    summary="Run AI on one pair",
)
def run_ai_on_pair(
    set_id: str,
    pair_id: str,
    req: RunAIPairRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.run_ai_on_pair(
            tenant_id=auth.tenant_id,
            set_id=set_id,
            pair_id=pair_id,
            use_ai=req.use_ai,
            model_name=req.model_name,
            api_keys=req.api_keys,
            ontology_version_id=req.ontology_version_id,
            custom_instructions=req.custom_instructions,
            target_columns=req.target_columns,
            batch_size=req.batch_size, confidence_threshold=req.confidence_threshold, actor=auth.user_id,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post(
    "/pair-mapping-sets/{set_id}/run-ai-all",
    response_model=PairMappingSet,
    summary="Run AI on every pair in the set",
)
def run_ai_on_all(
    set_id: str,
    req: RunAIAllRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.run_ai_on_all_pairs(
            tenant_id=auth.tenant_id,
            set_id=set_id,
            use_ai=req.use_ai,
            model_name=req.model_name,
            api_keys=req.api_keys,
            ontology_version_id=req.ontology_version_id,
            batch_size=req.batch_size, confidence_threshold=req.confidence_threshold, actor=auth.user_id,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post(
    "/pair-mapping-sets/{set_id}/pairs/{pair_id}/review",
    response_model=PairMappingSet,
    summary="Apply reviewer adjustments to one pair",
)
def review_pair(
    set_id: str,
    pair_id: str,
    req: ReviewPairRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.apply_review_to_pair(
            tenant_id=auth.tenant_id,
            set_id=set_id,
            pair_id=pair_id,
            adjustments=[a.model_dump(exclude_unset=True) for a in req.adjustments],
            requires_masking=req.requires_masking,
            actor=auth.user_id,
            comments=req.comments,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.get("/pair-mapping-sets/{set_id}/key-checks")
def mapping_key_checks(set_id: str, auth: AuthContext = Depends(get_auth_context)):
    return pair_mapping_service.key_blockers(auth.tenant_id, _authorized_set(set_id, auth))


@router.get("/pair-mapping-sets/{set_id}/validation")
def mapping_validation(set_id: str, auth: AuthContext = Depends(get_auth_context)):
    return pair_mapping_service.mapping_validation(auth.tenant_id, _authorized_set(set_id, auth))


class BulkResolutionRequest(BaseModel):
    action: Literal["integer_keys", "uuid_keys", "dismiss_optional"]
    expected_updated_at: float
    expected_count: int = Field(gt=0)


@router.post("/pair-mapping-sets/{set_id}/bulk-resolution")
def resolve_mapping_columns(set_id: str, req: BulkResolutionRequest, auth: AuthContext = Depends(get_auth_context)):
    mapping = _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.apply_bulk_resolution(
            auth.tenant_id, mapping, req.action, req.expected_updated_at, req.expected_count, auth.user_id,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


class ClearPairMaskingRequest(BaseModel):
    pair_ids: List[str] = Field(min_length=1)
    expected_updated_at: float


@router.post("/pair-mapping-sets/{set_id}/clear-masking", response_model=PairMappingSet)
def clear_pair_masking(set_id: str, req: ClearPairMaskingRequest, auth: AuthContext = Depends(get_auth_context)):
    mapping = _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.clear_pair_masking(
            auth.tenant_id, mapping, req.pair_ids, req.expected_updated_at,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/pair-mapping-sets/{set_id}/reopen", response_model=PairMappingSet)
def reopen_mapping(set_id: str, auth: AuthContext = Depends(get_auth_context)):
    mapping = _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.reopen(auth.tenant_id, mapping)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post(
    "/pair-mapping-sets/{set_id}/finalize",
    response_model=PairMappingSet,
    summary="Approve & freeze the whole set",
)
def finalize_set(
    set_id: str,
    req: FinalizeSetRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.finalize_set(
            tenant_id=auth.tenant_id,
            set_id=set_id,
            actor=auth.user_id,
            comments=req.comments,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.put(
    "/pair-mapping-sets/{set_id}",
    response_model=PairMappingSet,
    summary="Save set metadata (name, version, per-pair rationale/masking)",
)
def update_set_metadata(
    set_id: str,
    body: dict,
    auth: AuthContext = Depends(get_auth_context),
):
    _authorized_set(set_id, auth)
    try:
        return pair_mapping_service.save_set_metadata(
            tenant_id=auth.tenant_id,
            set_id=set_id,
            name=body.get("name"),
            version_tag=body.get("version_tag"),
            pair_metadata=body.get("pairs"),
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
