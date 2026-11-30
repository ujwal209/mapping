"""
Table Pair Matching Agent API.

Endpoints:
  POST   /table-pairs/propose              — propose pairs (persists as DRAFT)
  GET    /table-pairs                       — list all sets
  GET    /table-pairs/{set_id}              — single set
  PUT    /table-pairs/{set_id}              — direct-save pair edits (no approval gate)
  DELETE /table-pairs/{set_id}              — delete a draft
  POST   /table-pairs/{set_id}/review       — legacy (unused by UI)
"""

import json
from contextvars import copy_context
from queue import Empty, Queue
from threading import Thread
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.agents.table_matching_agent.service import (
    table_matching_agent_service,
)
from app.api.middleware.auth_rbac import get_auth_context, AuthContext
from app.db.store import store
from app.services.project_service import project_service
from app.services.pair_mapping_service import pair_mapping_service
from app.core.errors import PlatformException

router = APIRouter()


# ─────────────────────────────────────────────────────────────
# Request bodies
# ─────────────────────────────────────────────────────────────
class ProposePairsRequest(BaseModel):
    source_system_id: str
    target_system_id: str
    name: Optional[str] = None
    version_tag: str = "1.0.0"
    ontology_version_id: Optional[str] = None
    custom_instructions: Optional[str] = None
    use_ai: bool = True
    batch_size: int = Field(default=6, ge=1, le=12)
    model_name: Optional[str] = "openai/gpt-oss-120b"
    api_keys: Optional[List[str]] = None
    min_confidence: float = Field(default=0.5, ge=0.0, le=1.0)


class SavePairsRequest(BaseModel):
    pairs: List[Dict[str, Any]] = Field(default_factory=list)
    name: Optional[str] = None
    version_tag: Optional[str] = None


class TableDecisionItem(BaseModel):
    source_table: str
    target_table: str
    decision: str = Field(default="APPROVED")
    override_confidence: Optional[float] = Field(None, ge=0.0, le=1.0)
    override_requires_masking: Optional[bool] = None
    override_rationale: Optional[str] = None


class SubmitTableReviewRequest(BaseModel):
    decisions: List[TableDecisionItem] = Field(default_factory=list)
    actor: str = "lead-architect@company.com"
    comments: Optional[str] = "Approved after table review."


# ─────────────────────────────────────────────────────────────
# Endpoints
# ─────────────────────────────────────────────────────────────
@router.post(
    "/mapping-sets/{project_id}/table-pairs/propose",
    status_code=201,
    summary="Propose table pairs",
)
def propose_table_pairs(
    project_id: str,
    req: ProposePairsRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    try:
        return table_matching_agent_service.propose_pairs(
            tenant_id=auth.tenant_id,
            project_id=project_id,
            source_system_id=req.source_system_id,
            target_system_id=req.target_system_id,
            name=req.name,
            version_tag=req.version_tag,
            ontology_version_id=req.ontology_version_id,
            custom_instructions=req.custom_instructions,
            use_ai=req.use_ai,
            batch_size=req.batch_size,
            model_name=req.model_name or "openai/gpt-oss-120b",
            api_keys=req.api_keys,
            min_confidence=req.min_confidence,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post(
    "/mapping-sets/{project_id}/table-pairs/propose/stream",
    summary="Stream table pair proposal execution with real-time agent updates",
)
def propose_table_pairs_stream(
    project_id: str,
    req: ProposePairsRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    def event_stream():
        events = Queue()

        def report_progress(done: int, total: int) -> None:
            events.put({"type": "status", "stage": "evaluating",
                        "message": f"Evaluated {done} of {total} target tables.",
                        "progress": 15 + int((35 if req.use_ai else 80) * done / total)})

        def report_pairs(pairs: list) -> None:
            for pair in pairs:
                events.put({"type": "pair", "pair": pair})

        def run_matching() -> None:
            try:
                result = table_matching_agent_service.propose_pairs(
                    tenant_id=auth.tenant_id, project_id=project_id,
                    source_system_id=req.source_system_id, target_system_id=req.target_system_id,
                    name=req.name, version_tag=req.version_tag, ontology_version_id=req.ontology_version_id,
                    custom_instructions=req.custom_instructions, use_ai=req.use_ai,
                    model_name=req.model_name or "openai/gpt-oss-120b", api_keys=req.api_keys,
                    min_confidence=req.min_confidence, batch_size=req.batch_size, batch_progress=report_progress,
                    pair_progress=report_pairs,
                )
                pairs = result.get("pairs", [])
                if req.use_ai and pairs:
                    events.put({"type": "status", "stage": "columns", "progress": 55,
                                "message": "Checking columns against schema metadata, ontology, and document evidence."})
                    try:
                        draft = pair_mapping_service.create_draft_from_table_set(
                            auth.tenant_id, project_id, result["table_mapping_set_id"], created_by=auth.user_id)
                        for index, pair in enumerate(draft.pairs):
                            def report_columns(rules, used_model):
                                events.put({"type": "activity", "message": f"{pair.target_table} · {len(rules)} fields checked" + (" with AI" if used_model else " with matching rules"),
                                            "fields": [{"source": rule.matched_source_column, "target": rule.target_column,
                                                        "confidence": rule.confidence_score, "reason": rule.rationale}
                                                       for rule in rules if rule.matched_source_column][:3]})
                            try:
                                pair_mapping_service.run_ai_on_pair(
                                    auth.tenant_id, draft.set_id, pair.pair_id, actor=auth.user_id,
                                    api_keys=req.api_keys, custom_instructions=req.custom_instructions,
                                    model_name=req.model_name or "openai/gpt-oss-120b", batch_progress=report_columns)
                            except (ValueError, PlatformException):
                                events.put({"type": "activity", "message": f"{pair.target_table} · column analysis incomplete. Retry from Column Mapping."})
                            events.put({"type": "status", "stage": "columns", "progress": 55 + int(43 * (index + 1) / len(draft.pairs)),
                                        "message": f"Checked {index + 1} of {len(draft.pairs)} table pairs for column matches."})
                    except (ValueError, PlatformException):
                        events.put({"type": "activity", "message": "Column analysis could not start. Table proposals are ready for review."})
                events.put({"type": "complete", "progress": 100, "result": result,
                            "table_mapping_set_id": result["table_mapping_set_id"],
                            "message": f"Proposed {len(pairs)} table pairs for review."})
            except ValueError as exc:
                events.put({"type": "error", "message": str(exc)})
            except Exception:
                events.put({"type": "error", "message": "Table matching could not finish. Try again."})

        yield f"data: {json.dumps({'type': 'status', 'stage': 'init', 'message': 'Loading schema and ontology metadata…', 'progress': 10})}\n\n"
        Thread(target=copy_context().run, args=(run_matching,), daemon=True).start()
        while True:
            try:
                event = events.get(timeout=10)
            except Empty:
                yield ": keep-alive\n\n"
                continue
            yield f"data: {json.dumps(event)}\n\n"
            if event["type"] in ("complete", "error"):
                break

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get(
    "/mapping-sets/{project_id}/table-pairs",
    response_model=List[Dict[str, Any]],
    summary="List table mapping sets for a project",
)
def list_table_pairs(
    project_id: str,
    source_system_id: Optional[str] = Query(default=None),
    target_system_id: Optional[str] = Query(default=None),
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    sets = store.list_table_mapping_sets(
        auth.tenant_id,
        project_id=project_id,
        source_system_id=source_system_id,
        target_system_id=target_system_id,
    )
    return [s.model_dump(mode="json") for s in sets]


@router.get(
    "/mapping-sets/{project_id}/table-pairs/{set_id}",
    response_model=Dict[str, Any],
    summary="Get a single table mapping set",
)
def get_table_pairs(
    project_id: str,
    set_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    tms = store.get_table_mapping_set(auth.tenant_id, set_id)
    if not tms or tms.project_id != project_id:
        raise HTTPException(
            status_code=404, detail="Table mapping set not found"
        )
    return tms.model_dump(mode="json")


@router.put(
    "/mapping-sets/{project_id}/table-pairs/{set_id}",
    response_model=Dict[str, Any],
    summary="Save pair list directly (no approval gate)",
)
def save_table_pairs(
    project_id: str,
    set_id: str,
    req: SavePairsRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    tms = store.get_table_mapping_set(auth.tenant_id, set_id)
    if not tms or tms.project_id != project_id:
        raise HTTPException(status_code=404, detail="Table mapping set not found")
    try:
        return table_matching_agent_service.save_pairs(
            tenant_id=auth.tenant_id,
            project_id=project_id,
            table_mapping_set_id=set_id,
            pairs=req.pairs,
            name=req.name,
            version_tag=req.version_tag,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.post(
    "/mapping-sets/{project_id}/table-pairs/{set_id}/review",
    response_model=Dict[str, Any],
    summary="Legacy: submit review decisions (unused by UI)",
    deprecated=True,
)
def submit_table_review(
    project_id: str,
    set_id: str,
    req: SubmitTableReviewRequest,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    tms = store.get_table_mapping_set(auth.tenant_id, set_id)
    if not tms or tms.project_id != project_id:
        raise HTTPException(status_code=404, detail="Table mapping set not found")
    try:
        decisions_dicts = [d.model_dump() for d in req.decisions]
        return table_matching_agent_service.submit_review(
            tenant_id=auth.tenant_id,
            project_id=project_id,
            table_mapping_set_id=set_id,
            decisions=decisions_dicts,
            actor=req.actor,
            comments=req.comments,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=str(e))


class RenameTableMappingRequest(BaseModel):
    name: str = Field(min_length=1, max_length=160, pattern=r"\S")


@router.patch("/mapping-sets/{project_id}/table-pairs/{set_id}")
def rename_table_mapping(
    project_id: str, set_id: str, req: RenameTableMappingRequest, auth: AuthContext = Depends(get_auth_context),
):
    _workspace_table_set(auth.tenant_id, project_id, set_id, auth)
    return store.rename_table_mapping_set(auth.tenant_id, project_id, set_id, req.name.strip()).model_dump(mode="json")


@router.delete(
    "/mapping-sets/{project_id}/table-pairs/{set_id}",
    response_model=Dict[str, Any],
    summary="Delete a table mapping set",
)
def delete_table_pairs(
    project_id: str,
    set_id: str,
    auth: AuthContext = Depends(get_auth_context),
):
    project_service.require_workspace(auth.tenant_id, project_id, auth.user_id, auth.email)
    tms = store.get_table_mapping_set(auth.tenant_id, set_id)
    if not tms or tms.project_id != project_id:
        raise HTTPException(
            status_code=404, detail="Table mapping set not found"
        )
    if pair_mapping_service.list_sets(auth.tenant_id, project_id, table_mapping_set_id=set_id):
        raise HTTPException(status_code=409, detail="This table mapping has saved schema mappings. Delete those schema mappings first.")
    store.delete_table_mapping_set(auth.tenant_id, project_id, set_id)
    return {"status": "DELETED", "table_mapping_set_id": set_id}


class PairSelection(BaseModel):
    source_table: str = Field(min_length=1, max_length=500)
    target_table: str = Field(min_length=1, max_length=500)


class AnalyzePairsRequest(BaseModel):
    pairs: List[PairSelection] = Field(min_length=1, max_length=12)


def _workspace_table_set(tenant_id, project_id, set_id, auth):
    project_service.require_workspace(tenant_id, project_id, auth.user_id, auth.email)
    table_set = store.get_table_mapping_set(tenant_id, set_id)
    if not table_set or table_set.project_id != project_id:
        raise HTTPException(status_code=404, detail="Table mapping set not found")
    return table_set


@router.post("/mapping-sets/{project_id}/table-pairs/{set_id}/analyze")
def analyze_selected_pairs(project_id: str, set_id: str, req: AnalyzePairsRequest, auth: AuthContext = Depends(get_auth_context)):
    table_set = _workspace_table_set(auth.tenant_id, project_id, set_id, auth)
    try:
        keys = list(dict.fromkeys((item.source_table, item.target_table) for item in req.pairs))
        return table_matching_agent_service.analyze_pairs(auth.tenant_id, table_set, keys)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/mapping-sets/{project_id}/table-pairs/{set_id}/manual-pair", status_code=201)
def add_manual_pair(project_id: str, set_id: str, req: PairSelection, auth: AuthContext = Depends(get_auth_context)):
    table_set = _workspace_table_set(auth.tenant_id, project_id, set_id, auth)
    try:
        return table_matching_agent_service.add_manual_pair(auth.tenant_id, table_set, req.source_table, req.target_table)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
