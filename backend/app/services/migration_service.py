"""
Migration Service — the orchestrator.

Drives a run through phases, pausing at the two human gates.
Provides strict, transparent error capture and persistence for every table and batch.
"""

import json
import os
import re
import shutil
import sqlite3
import threading
import time
import uuid
from contextlib import closing, nullcontext
from contextvars import copy_context
from itertools import chain, islice
from typing import Any, Dict, Iterator, List, Optional

from app.core.errors import ErrorCategory, PlatformException
from app.core.logging import get_logger
from app.core.security import compute_sha256
from app.db.mongo import mongo_manager
from app.db.store import store
from app.models.canonical import (
    ArtifactStatus,
    Endpoint,
    ExceptionDisposition,
    RulePackageVersion,
    RuleSeverity,
    ValidationResult,
)
from app.models.migration import (
    LoadApproval,
    LoadMode,
    MigrationErrorRecord,
    MigrationLogEntry,
    MigrationManifest,
    MigrationPhase,
    MigrationRun,
    MigrationTableStatus,
    PreflightGate,
    ReviewContext,
    ReviewMode,
    SignoffRecord,
    TableLoadConfig,
    TablePreview,
)
from app.models.pair_mapping import SetStatus
from app.sdk.connectors.registry import connector_registry
from app.sdk.connectors.memory_connector import MemoryConnector
from app.sdk.connectors.supabase_connector import SupabaseConnector
from app.services.event_bus import event_bus
from app.services.audit_service import audit_service
from app.core.logging import correlation_id_ctx
from app.services.migration_dependencies import foreign_key_reference, observed_references, observed_unique_columns, ordered_tables
from app.services.pair_mapping_service import pair_mapping_service
from app.workers.load_worker import load_worker
from app.workers.reconcile_worker import reconcile_worker
from app.workers.transform_worker import transform_worker
from app.workers.validate_worker import validate_worker

logger = get_logger("migration_service")

COLLECTION_MANIFESTS = "migration_manifests"
COLLECTION_RUNS = "migration_runs"

DEFAULT_BATCH_SIZE = 5_000
SAMPLE_CACHE_ROWS = 200


def _spool_file_for(directory: str, config: TableLoadConfig) -> str:
    name = compute_sha256([config.source_table, config.target_table]) + ".jsonl"
    return os.path.join(directory, name)


def _table_controls(config: TableLoadConfig, database_generated: tuple[str, ...] = ()) -> list[dict]:
    table = config.target_table
    return [
        {"control_id": f"{table}:row-count", "type": "row_count", "target_table": table},
        {"control_id": f"{table}:hash-total", "type": "hash_total", "target_table": table,
         "numeric_fields": [field for field in config.numeric_columns if field not in database_generated]},
        *({"control_id": f"{table}:sum:{field}", "type": "sum", "field": field, "target_table": table}
          for field in config.control_total_columns if field not in database_generated),
    ]


def _identity_write_context(config: TableLoadConfig, pair: Any = None) -> dict:
    # Earlier manifests did not store this field. Recover it from the exact approved rules.
    generated = config.generated_integer_keys or [
        column.target_column for column in (pair.columns if pair else [])
        if column.transformation_rule == "generate_key_integer" and column.generation_keys
    ]
    return {"generated_integer_keys": generated, "primary_key_columns": config.primary_key_columns,
            "upsert_key_columns": config.upsert_key_columns}


def _identity_rejected(message: str) -> bool:
    return "428C9" in message and "GENERATED ALWAYS" in message


def _supabase_fk_rejected(message: str) -> bool:
    normalized = message.replace(chr(92) + '"', '"')
    return bool(re.search(r'Supabase (?:insert|upsert) failed \(409\):\s*\{\s*"code"\s*:\s*"23503"', normalized))


def _row_key(row: dict, columns: list[str]) -> str | None:
    values = [row.get(column) for column in columns]
    return compute_sha256([str(value) for value in values]) if all(value is not None for value in values) else None


class MigrationStopped(Exception):
    pass


class MigrationService:
    def __init__(self) -> None:
        self._staging_condition = threading.Condition()
        self._workers_lock = threading.Lock()
        self._workers: set[threading.Thread] = set()

    def _start_worker(self, task, *args) -> None:
        context = copy_context()

        def work():
            try:
                context.run(task, *args)
            finally:
                with self._workers_lock:
                    self._workers.discard(threading.current_thread())

        worker = threading.Thread(target=work, daemon=True)
        with self._workers_lock:
            self._workers.add(worker)
            worker.start()

    def drain_workers(self, timeout_seconds: float) -> None:
        deadline = time.monotonic() + timeout_seconds
        with self._workers_lock:
            workers = tuple(self._workers)
        for worker in workers:
            worker.join(max(0, deadline - time.monotonic()))
        if any(worker.is_alive() for worker in workers):
            logger.warning("Migration workers are still running at the shutdown deadline.")


    # ═════════════════════════════════════════════════════════
    # Persistence helper (ensures Mongo + in-memory stay synced)
    # ═════════════════════════════════════════════════════════
    def _persist_run(self, tenant_id: str, run: MigrationRun) -> None:
        status = f"{run.state}/{run.phase.value}"
        changed = status != run.logged_status
        if changed:
            level = "ERROR" if run.state == "FAILED" else "WARNING" if run.state in ("EXCEPTION_REVIEW", "AWAITING_LOAD_REVIEW") else "INFO"
            self._log_run(run, f"{run.state.replace('_', ' ').capitalize()} · {run.phase.value.replace('_', ' ').lower()}", level=level)
            run.logged_status = status
        store.save_migration_run(tenant_id, run)
        if changed:
            try:
                audit_service.log_event(
                    tenant_id, "migration-worker", "Migration state changed", run.run_id, correlation_id_ctx.get() or "",
                    metadata={"source": "worker", "project_id": run.project_id,
                              "state": run.state, "phase": run.phase.value, "resources": {"run_id": run.run_id}},
                )
            except Exception:
                logger.error("Could not record audit transition for %s", run.run_id)

        try:
            doc = run.model_dump(mode="json")
            mongo_manager.update_one(
                COLLECTION_RUNS,
                {"tenant_id": tenant_id, "run_id": run.run_id},
                {"$set": doc},
                upsert=True,
            )
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MigrationService] Mongo run sync warning: {e}")

    @staticmethod
    def _log_run(run: MigrationRun, message: str, *, level: str = "INFO", table: str | None = None) -> None:
        run.log_entries.append(MigrationLogEntry(phase=run.phase.value, level=level, message=message, table=table))
        if len(run.log_entries) > 1000:
            del run.log_entries[0]
            run.dropped_log_entries += 1

    # ═════════════════════════════════════════════════════════
    # Endpoint / connector resolution
    # ═════════════════════════════════════════════════════════
    def _endpoint_for_system(
        self, tenant_id: str, system_id: str
    ) -> Optional[Endpoint]:
        eps = getattr(store, "_endpoints", {}).get(tenant_id, {})
        for ep in eps.values():
            if ep.system_id == system_id:
                return ep

        doc = mongo_manager.find_one(
            "endpoints", {"tenant_id": tenant_id, "system_id": system_id}
        )
        if doc:
            try:
                doc.pop("_id", None)
                ep = Endpoint(**doc)
                store._endpoints.setdefault(tenant_id, {})[ep.endpoint_id] = ep
                return ep
            except Exception as e:  # noqa: BLE001
                logger.warning(
                    f"[MigrationService] Could not parse endpoint for "
                    f"system '{system_id}': {e}"
                )
        return None

    def _resolve_connector_for_system(self, tenant_id: str, system):
        if not system:
            raise RuntimeError("System object is None — check source/target system ID.")
        ep = self._endpoint_for_system(tenant_id, system.system_id)
        config = dict(ep.connection_params) if ep else {}
        config["endpoint_id"] = system.system_id

        return connector_registry.get_connector_with_persisted_data(
            connector_type=system.connector_type,
            endpoint_config=config,
            secret_ref=ep.secret_ref if ep else None,
            tenant_id=tenant_id,
            system_id=system.system_id,
        )

    def _read_source_rows(self, src_conn: Any, table_name: str, limit: int = 50000) -> List[Dict[str, Any]]:
        """
        Read rows from a connector, automatically trying both exact table name
        and schema-stripped name (e.g., 'public.inventory' -> 'inventory'), and
        raising clear errors instead of returning empty silently.
        """
        candidates = [table_name]
        if "." in table_name:
            candidates.append(table_name.split(".")[-1])

        last_err: Optional[Exception] = None
        for candidate in candidates:
            if hasattr(src_conn, "read_table"):
                try:
                    rows = src_conn.read_table(candidate, limit=limit)
                    if rows:
                        return rows
                except Exception as e:  # noqa: BLE001
                    last_err = e

            if hasattr(src_conn, "plan_extract"):
                try:
                    plan = src_conn.plan_extract({"dataset_name": candidate, "batch_size": limit})
                    extracted: List[Dict[str, Any]] = []
                    for part in plan:
                        for rec in src_conn.read_partition(part):
                            extracted.append(rec)
                    if extracted:
                        return extracted
                except Exception as e:  # noqa: BLE001
                    last_err = e

        # Check what tables actually exist on the source connector for a helpful error message
        available_names: List[str] = []
        try:
            available_names = [t.get("name", "") for t in (src_conn.list_tables() or [])]
        except Exception as e:  # noqa: BLE001
            if last_err is None:
                last_err = e

        if last_err:
            raise RuntimeError(f"Failed reading source table '{table_name}': {last_err}")

        avail_hint = (
            f" Available tables on source: {', '.join(available_names[:10])}"
            if available_names
            else " Source connector returned 0 available tables (check credentials/connection)."
        )
        raise RuntimeError(f"Source table '{table_name}' returned 0 rows.{avail_hint}")

    def _iter_table_rows(self, connector: Any, table: str, batch_size: int) -> Iterator[Dict[str, Any]]:
        partitions = connector.plan_extract({"dataset_name": table, "batch_size": batch_size})
        for partition in partitions:
            observed = 0
            for row in connector.read_partition(partition):
                observed += 1
                yield row
            if partition.row_count_estimate and observed != partition.row_count_estimate:
                raise RuntimeError(f"Extraction for {table} changed during partition {partition.partition_id}. Expected {partition.row_count_estimate} rows, received {observed}.")

    def _categorize_error(self, msg: str) -> str:
        msg_l = (msg or "").lower()
        if "428c9" in msg_l and "identity" in msg_l:
            return "IDENTITY_COLUMN"
        if "parent tables" in msg_l or "missing keys" in msg_l or "foreign key" in msg_l or "23503" in msg_l or "violates foreign key" in msg_l:
            return "FOREIGN_KEY"
        if "unique" in msg_l or "23505" in msg_l or "duplicate key" in msg_l:
            return "UNIQUE_CONSTRAINT"
        if "not null" in msg_l or "23502" in msg_l or "null value" in msg_l:
            return "NOT_NULL"
        if "permission denied" in msg_l or "42501" in msg_l:
            return "PERMISSION_DENIED"
        if "datatype" in msg_l or "type" in msg_l or "invalid input syntax" in msg_l:
            return "TYPE_MISMATCH"
        if "validation" in msg_l or "rule" in msg_l or "0 columns" in msg_l:
            return "VALIDATION"
        return "DATABASE_ERROR"

    def _record_error(
        self,
        run: MigrationRun,
        source_table: str,
        target_table: str,
        message: str,
        row_index: Optional[int] = None,
        raw_payload: Optional[Dict[str, Any]] = None,
    ) -> None:
        if len(run.error_records) >= 500:
            return
        run.error_records.append(
            MigrationErrorRecord(
                table_name=source_table,
                target_table=target_table,
                row_index=row_index,
                error_category=self._categorize_error(message),
                error_message=message,
                raw_payload=raw_payload,
            )
        )

    # ═════════════════════════════════════════════════════════
    # Identity backfill
    # ═════════════════════════════════════════════════════════
    def _backfill_run_identity(self, tenant_id: str, run: MigrationRun) -> MigrationRun:
        needs_name = not (run.name or "").strip()
        needs_version = not (run.version_tag or "").strip() or run.version_tag == "1.0.0"
        needs_desc = not (run.description or "").strip()

        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)

        if manifest:
            if not run.source_system_id:
                run.source_system_id = manifest.source_system_id
            if not run.target_system_id:
                run.target_system_id = manifest.target_system_id

        if run.source_system_id and not run.source_system_name:
            src = store.get_system(tenant_id, run.source_system_id)
            if src:
                run.source_system_name = src.name
                run.source_connector_type = src.connector_type

        if run.target_system_id and not run.target_system_name:
            tgt = store.get_system(tenant_id, run.target_system_id)
            if tgt:
                run.target_system_name = tgt.name
                run.target_connector_type = tgt.connector_type

        # Only populate table_statuses if completely empty so existing states (FAILED/COMPLETED) are preserved
        if not run.table_statuses and manifest and manifest.table_load_configs:
            is_done = run.state in ("COMPLETED", "SIGNED_OFF")
            run.table_statuses = [
                MigrationTableStatus(
                    source_table=cfg.source_table,
                    target_table=cfg.target_table,
                    load_mode=cfg.load_mode.value if hasattr(cfg.load_mode, "value") else str(cfg.load_mode),
                    state="COMPLETED" if is_done else ("LOADING" if run.state == "LOADING" else "PENDING"),
                    rows_loaded=run.rows_loaded if is_done and len(manifest.table_load_configs) == 1 else 0,
                    rows_failed=run.rows_failed if is_done and len(manifest.table_load_configs) == 1 else 0,
                )
                for cfg in manifest.table_load_configs
            ]

        if needs_name:
            if manifest and (manifest.name or "").strip():
                run.name = manifest.name.strip()
            elif manifest:
                src = store.get_system(tenant_id, manifest.source_system_id)
                tgt = store.get_system(tenant_id, manifest.target_system_id)
                if src and tgt:
                    run.name = f"{src.name} → {tgt.name}"
            if not run.name:
                pms = (
                    pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
                    if manifest
                    else None
                )
                if pms and (pms.name or "").strip():
                    run.name = pms.name.strip()
            if not run.name:
                run.name = f"Migration {run.run_id}"

        if needs_version:
            if manifest and (manifest.version_tag or "").strip():
                run.version_tag = manifest.version_tag.strip()
            else:
                pms = (
                    pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
                    if manifest
                    else None
                )
                if pms and (pms.version_tag or "").strip():
                    run.version_tag = pms.version_tag.strip()
                else:
                    run.version_tag = "1.0.0"

        if needs_desc:
            run.description = ""

        return run

    # ═════════════════════════════════════════════════════════
    # PHASE 1 — Create a run
    # ═════════════════════════════════════════════════════════
    def create_run(
        self,
        tenant_id: str,
        project_id: str,
        pair_mapping_set_id: str,
        review_mode: str = "STANDARD",
        table_load_overrides: Optional[List[Dict[str, Any]]] = None,
        policy_waivers: Optional[List[str]] = None,
        actor: str = "system",
        name: Optional[str] = None,
        description: Optional[str] = None,
        version_tag: str = "1.0.0",
        run_async: bool = True,
        included_pair_ids: Optional[List[str]] = None,
        batch_size: Optional[int] = None,
        table_order: Optional[List[str]] = None,
    ) -> MigrationRun:
        pms = pair_mapping_service.get_set(tenant_id, pair_mapping_set_id)
        if pms and pms.project_id != project_id:
            pms = None
        if (
            not pms
            or getattr(pms, "is_deleted", False)
            or str(getattr(pms, "status", "")).upper() == "DELETED"
        ):
            raise PlatformException(
                code="PAIR_MAPPING_SET_NOT_FOUND",
                message=f"Pair mapping set '{pair_mapping_set_id}' not found",
                category=ErrorCategory.NOT_FOUND,
                status_code=404,
            )
        if pms.status != "APPROVED":
            raise PlatformException(
                code="PAIR_MAPPING_SET_NOT_APPROVED",
                message="Pair mapping set must be APPROVED before migration.",
                category=ErrorCategory.INVALID_STATE,
                status_code=409,
            )

        src_sys = store.get_system(tenant_id, pms.source_system_id or "")
        tgt_sys = store.get_system(tenant_id, pms.target_system_id or "")

        resolved_name = (name or "").strip()
        if not resolved_name:
            if src_sys and tgt_sys:
                resolved_name = f"{src_sys.name} → {tgt_sys.name}"
            elif (pms.name or "").strip():
                resolved_name = pms.name.strip()
            else:
                resolved_name = "Untitled Migration"

        resolved_desc = (description or "").strip()
        resolved_version = (version_tag or "").strip() or (pms.version_tag or "1.0.0")

        table_configs = self._build_table_configs(pms, table_load_overrides, included_pair_ids)

        manifest = MigrationManifest(
            tenant_id=tenant_id,
            project_id=project_id,
            name=resolved_name,
            version_tag=resolved_version,
            pair_mapping_set_id=pms.set_id,
            mapping_content_hash=pms.content_hash,
            batch_size=batch_size,
            ontology_version_id=pms.ontology_version_id,
            source_system_id=pms.source_system_id or "",
            target_system_id=pms.target_system_id or "",
            source_system_name=src_sys.name if src_sys else "",
            target_system_name=tgt_sys.name if tgt_sys else "",
            source_connector_type=src_sys.connector_type if src_sys else "",
            target_connector_type=tgt_sys.connector_type if tgt_sys else "",
            table_load_configs=table_configs,
            table_order=table_order,
            review_mode=ReviewMode(review_mode.upper()),
            policy_waivers=policy_waivers or [],
            created_by=actor,
        )
        if tgt_sys:
            plan = self.preview_table_order(tenant_id, manifest, pms, tgt_sys, [])
            by_target = {cfg.target_table: cfg for cfg in table_configs}
            table_configs = manifest.table_load_configs = [by_target[item["table"]] for item in plan]
        elif table_order is not None:
            ordered_tables(table_configs, {}, table_order)

        self.screen_migration_start(tenant_id, manifest, pms)
        manifest.manifest_hash = compute_sha256(
            manifest.model_dump(mode="json", exclude={"manifest_hash"})
        )
        store.save_migration_manifest(tenant_id, manifest)

        table_statuses = [
            MigrationTableStatus(
                source_table=cfg.source_table,
                target_table=cfg.target_table,
                load_mode=cfg.load_mode.value if hasattr(cfg.load_mode, "value") else str(cfg.load_mode),
                state="PENDING",
                batch_size=1000,
            )
            for cfg in table_configs
        ]

        run = MigrationRun(
            manifest_id=manifest.manifest_id,
            project_id=project_id,
            tenant_id=tenant_id,
            name=resolved_name,
            description=resolved_desc,
            version_tag=resolved_version,
            source_system_id=manifest.source_system_id,
            target_system_id=manifest.target_system_id,
            source_system_name=manifest.source_system_name,
            target_system_name=manifest.target_system_name,
            source_connector_type=manifest.source_connector_type,
            target_connector_type=manifest.target_connector_type,
            state="QUEUED",
            phase=MigrationPhase.PREFLIGHT,
            tables_total=len(table_configs),
            table_statuses=table_statuses,
        )
        self._persist_run(tenant_id, run)

        if run_async:
            self._start_worker(self._execute_pipeline, tenant_id, run.run_id, manifest.manifest_id, actor)
        return run

    def _execute_pipeline(
        self, tenant_id: str, run_id: str, manifest_id: str, actor: str = "system"
    ) -> None:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            return
        manifest = store.get_migration_manifest(tenant_id, manifest_id)
        if not manifest:
            return

        run.state = "RUNNING"
        run.started_at = time.time()
        self._persist_run(tenant_id, run)

        try:
            self._run_preflight(tenant_id, run, manifest)
            if self._has_blocking_failure(run):
                run.state = "FAILED"
                failed_gates = [
                    g.name
                    for g in run.preflight_gates
                    if g.blocking and g.status == "FAILED"
                ]
                run.error = (
                    "Pre-flight gates failed: " + ", ".join(failed_gates)
                    if failed_gates
                    else "Pre-flight gates failed"
                )
                for fg in run.preflight_gates:
                    if fg.blocking and fg.status == "FAILED":
                        self._record_error(run, fg.name, "preflight", fg.message)
                self._persist_run(tenant_id, run)
                return

            self._run_extract_transform_validate(tenant_id, run, manifest)
            self._wait_at_staging_boundary(run, final=True)

            if manifest.review_mode == ReviewMode.REHEARSAL:
                run.state = "REHEARSED"
                run.phase = MigrationPhase.DONE
                run.completed_at = time.time()
                self._persist_run(tenant_id, run)
                self._cleanup_spool(run.run_id)
            elif self._should_halt_at_load_gate(run, manifest):
                run.state = "AWAITING_LOAD_REVIEW"
                run.phase = MigrationPhase.AWAITING_LOAD_REVIEW
                self._persist_run(tenant_id, run)
            else:
                self._run_load(tenant_id, run, manifest)
                self._run_reconcile(tenant_id, run, manifest)

                if run.state == "FAILED":
                    self._persist_run(tenant_id, run)
                    return

                self._complete_reconciled_run(tenant_id, run)

        except MigrationStopped:
            getattr(store, "_migration_conn_cache", {}).get(run.run_id, {}).pop("staging_active", None)
            self._cleanup_spool(run.run_id)
        except Exception as e:  # noqa: BLE001
            err_msg = str(e)
            logger.error(f"[MigrationService] Run failed: {err_msg}", exc_info=True)
            getattr(store, "_migration_conn_cache", {}).get(run.run_id, {}).pop("staging_active", None)
            run.state = "FAILED"
            run.error = err_msg
            self._record_error(run, "pipeline", "system", err_msg)
            self._persist_run(tenant_id, run)

    def create_draft(
        self,
        tenant_id: str,
        project_id: str,
        pair_mapping_set_id: str,
        review_mode: str = "STANDARD",
        table_load_overrides: Optional[List[Dict[str, Any]]] = None,
        policy_waivers: Optional[List[str]] = None,
        actor: str = "system",
        name: Optional[str] = None,
        description: Optional[str] = None,
        version_tag: str = "1.0.0",
        included_pair_ids: Optional[List[str]] = None,
        table_order: Optional[List[str]] = None,
        batch_size: Optional[int] = None,
    ) -> MigrationRun:
        pms = pair_mapping_service.get_set(tenant_id, pair_mapping_set_id)
        if pms and pms.project_id != project_id:
            pms = None
        if (
            not pms
            or getattr(pms, "is_deleted", False)
            or str(getattr(pms, "status", "")).upper() == "DELETED"
        ):
            raise PlatformException(
                code="PAIR_MAPPING_SET_NOT_FOUND",
                message=f"Pair mapping set '{pair_mapping_set_id}' not found",
                category=ErrorCategory.NOT_FOUND,
                status_code=404,
            )

        src_sys = store.get_system(tenant_id, pms.source_system_id or "")
        tgt_sys = store.get_system(tenant_id, pms.target_system_id or "")

        resolved_name = (name or "").strip()
        if not resolved_name:
            if src_sys and tgt_sys:
                resolved_name = f"{src_sys.name} → {tgt_sys.name}"
            elif (pms.name or "").strip():
                resolved_name = pms.name.strip()
            else:
                resolved_name = "Migration Draft"

        resolved_desc = (description or "").strip()
        resolved_version = (version_tag or "").strip() or (pms.version_tag or "1.0.0")

        table_configs = self._build_table_configs(pms, table_load_overrides, included_pair_ids)

        manifest = MigrationManifest(
            tenant_id=tenant_id,
            project_id=project_id,
            name=resolved_name,
            version_tag=resolved_version,
            pair_mapping_set_id=pms.set_id,
            mapping_content_hash=pms.content_hash,
            batch_size=batch_size,
            ontology_version_id=pms.ontology_version_id,
            source_system_id=pms.source_system_id or "",
            target_system_id=pms.target_system_id or "",
            source_system_name=src_sys.name if src_sys else "",
            target_system_name=tgt_sys.name if tgt_sys else "",
            source_connector_type=src_sys.connector_type if src_sys else "",
            target_connector_type=tgt_sys.connector_type if tgt_sys else "",
            table_load_configs=table_configs,
            table_order=table_order,
            review_mode=ReviewMode(review_mode.upper()),
            policy_waivers=policy_waivers or [],
            created_by=actor,
        )
        if tgt_sys:
            plan = self.preview_table_order(tenant_id, manifest, pms, tgt_sys, [])
            by_target = {cfg.target_table: cfg for cfg in table_configs}
            table_configs = manifest.table_load_configs = [by_target[item["table"]] for item in plan]
        elif table_order is not None:
            ordered_tables(table_configs, {}, table_order)

        manifest.manifest_hash = compute_sha256(
            manifest.model_dump(mode="json", exclude={"manifest_hash"})
        )
        store.save_migration_manifest(tenant_id, manifest)

        table_statuses = [
            MigrationTableStatus(
                source_table=cfg.source_table,
                target_table=cfg.target_table,
                load_mode=cfg.load_mode.value if hasattr(cfg.load_mode, "value") else str(cfg.load_mode),
                state="PENDING",
                batch_size=1000,
            )
            for cfg in table_configs
        ]

        run = MigrationRun(
            manifest_id=manifest.manifest_id,
            project_id=project_id,
            tenant_id=tenant_id,
            name=resolved_name,
            description=resolved_desc,
            version_tag=resolved_version,
            source_system_id=manifest.source_system_id,
            target_system_id=manifest.target_system_id,
            source_system_name=manifest.source_system_name,
            target_system_name=manifest.target_system_name,
            source_connector_type=manifest.source_connector_type,
            target_connector_type=manifest.target_connector_type,
            state="DRAFT",
            phase=MigrationPhase.PREFLIGHT,
            tables_total=len(table_configs),
            table_statuses=table_statuses,
        )
        self._persist_run(tenant_id, run)
        return run

    def start_draft_or_run(
        self,
        tenant_id: str,
        run_id: str,
        actor: str = "system",
        run_async: bool = True,
    ) -> MigrationRun:
        draft = store.get_migration_run(tenant_id, run_id)
        if draft and draft.state == "DRAFT":
            spec = store.get_migration_manifest(tenant_id, draft.manifest_id)
            if spec:
                approved = pair_mapping_service.get_approved_mapping(tenant_id, spec.pair_mapping_set_id, spec.mapping_content_hash)
                self.screen_migration_start(tenant_id, spec, approved)
                target = store.get_system(tenant_id, spec.target_system_id)
                self.preview_table_order(tenant_id, spec, approved, target, [])
        with self._staging_condition:
            run = store.get_migration_run(tenant_id, run_id)
            if not run:
                raise PlatformException(
                    code="RUN_NOT_FOUND", message="Migration run not found", status_code=404
                )
            manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
            if not manifest:
                raise PlatformException(
                    code="MANIFEST_NOT_FOUND", message="Manifest not found", status_code=404
                )

            if run.state != "DRAFT" or run.load_started_at or any(table.state == "LOADING" for table in run.table_statuses):
                raise PlatformException(code="INVALID_STATE", message="Only a fresh migration draft can be started.", status_code=409)

            run.state = "RUNNING"
            run.started_at = time.time()
            self._persist_run(tenant_id, run)

        if run_async:
            self._start_worker(self._execute_pipeline, tenant_id, run.run_id, manifest.manifest_id, actor)
        return run

    def retry_run(self, tenant_id: str, previous: MigrationRun, actor: str, use_target_identities: bool = False,
                  retry_foreign_keys: bool = False) -> MigrationRun:
        with self._staging_condition:
            latest = store.get_migration_run(tenant_id, previous.run_id)
            if not latest:
                raise PlatformException(code="RUN_NOT_FOUND", message="Migration run not found.", status_code=404)
            previous = latest
            if previous.retry_run_id:
                existing = store.get_migration_run(tenant_id, previous.retry_run_id)
                if existing:
                    return existing
                raise PlatformException(code="RETRY_EXISTS", message="A retry was already created for this attempt.", status_code=409)
            worker = getattr(store, "_migration_conn_cache", {}).get(previous.run_id, {})
            states = {"FAILED", "ABORTED", "PAUSED"}
            if retry_foreign_keys:
                states.add("EXCEPTION_REVIEW")
            if previous.state not in states or worker.get("staging_active") or worker.get("loading_active") or any(
                table.state == "LOADING" for table in previous.table_statuses
            ):
                raise PlatformException(code="INVALID_STATE", message="Resume a paused worker or wait for the current attempt to stop.", status_code=409)
            messages = [error.error_message for error in previous.error_records]
            messages.extend(previous.warnings)
            if previous.error:
                messages.append(previous.error)
            rejected_identity_batch = bool(previous.rows_failed and messages) and len(previous.error_records) < 500 and all(
                _identity_rejected(message) for message in messages
            )
            if not retry_foreign_keys and (previous.rows_loaded or any(table.rows_loaded for table in previous.table_statuses) or (
                (previous.load_started_at or any(table.write_started_at for table in previous.table_statuses))
                and not rejected_identity_batch
            )):
                raise PlatformException(code="RETRY_UNSAFE", message="Target writes may have committed. Verify the destination before starting another migration.", status_code=409)

            manifest = store.get_migration_manifest(tenant_id, previous.manifest_id)
            if not manifest:
                raise PlatformException(code="MANIFEST_NOT_FOUND", message="The migration configuration is unavailable.", status_code=404)
            if retry_foreign_keys:
                rejected = {}
                for error in previous.error_records:
                    rejected.setdefault(error.target_table, []).append(error.error_message)
                eligible = {
                    table.target_table for table in previous.table_statuses
                    if table.state == "FAILED" and table.rows_failed > 0 and not table.rows_loaded
                    and rejected.get(table.target_table)
                    and all(_supabase_fk_rejected(msg) for msg in rejected[table.target_table])
                }
                configs = [cfg for cfg in manifest.table_load_configs if cfg.target_table in eligible
                           and cfg.load_mode != LoadMode.REPLACE]
                if (not configs or use_target_identities or len(previous.error_records) >= 500
                        or manifest.target_connector_type.lower() != "supabase"):
                    raise PlatformException(
                        code="FOREIGN_KEY_RETRY_UNAVAILABLE",
                        message="No table has a confirmed foreign-key rejection with zero acknowledged writes.",
                        remediation_hint="Review the errors and confirm which tables can be safely loaded again.",
                        status_code=409,
                    )
                retry_targets = {cfg.target_table for cfg in configs}
                manifest = manifest.model_copy(update={
                    "manifest_id": f"man-{uuid.uuid4().hex[:12]}", "table_load_configs": configs,
                    "table_order": [table for table in manifest.table_order if table in retry_targets] if manifest.table_order else None,
                    "review_mode": ReviewMode.STRICT, "created_by": actor, "created_at": time.time(),
                })
                manifest.manifest_hash = compute_sha256(manifest.model_dump(mode="json", exclude={"manifest_hash"}))
                store.save_migration_manifest(tenant_id, manifest)
            if use_target_identities:
                if not rejected_identity_batch or manifest.target_connector_type.lower() != "supabase":
                    raise PlatformException(code="IDENTITY_RETRY_UNAVAILABLE", message="No confirmed Supabase identity rejection is available for this run.", status_code=409)
                requested: dict[str, set[str]] = {}
                for error in previous.error_records:
                    if not _identity_rejected(error.error_message):
                        continue
                    normalized = error.error_message.replace(chr(92) + '"', '"')
                    match = re.search(r'Column "([^"]+)" is an identity column defined as GENERATED ALWAYS', normalized)
                    if match:
                        requested.setdefault(error.target_table, set()).add(match[1])
                configs = []
                for cfg in manifest.table_load_configs:
                    columns = requested.get(cfg.target_table, set()) & set(cfg.primary_key_columns)
                    if columns and cfg.load_mode == LoadMode.REPLACE:
                        raise PlatformException(code="IDENTITY_RETRY_UNAVAILABLE", message="Create a reviewed Append migration for this replacement target.", status_code=409)
                    configs.append(cfg.model_copy(update={
                        "load_mode": LoadMode.APPEND, "generated_integer_keys": sorted(columns | set(cfg.generated_integer_keys)),
                    }) if columns else cfg)
                if configs == manifest.table_load_configs:
                    if not any(requested.get(cfg.target_table, set()) & set(cfg.generated_integer_keys) for cfg in configs):
                        raise PlatformException(code="IDENTITY_RETRY_UNAVAILABLE", message="The rejected identity column is outside the configured target keys.", status_code=409)
                manifest = manifest.model_copy(update={
                    "manifest_id": f"man-{uuid.uuid4().hex[:12]}", "table_load_configs": configs,
                    "review_mode": ReviewMode.STRICT, "created_by": actor, "created_at": time.time(),
                })
                manifest.manifest_hash = compute_sha256(manifest.model_dump(mode="json", exclude={"manifest_hash"}))
                store.save_migration_manifest(tenant_id, manifest)

            attempt = MigrationRun(
                tenant_id=tenant_id, manifest_id=manifest.manifest_id, project_id=previous.project_id,
                name=previous.name, description=previous.description, version_tag=previous.version_tag,
                source_system_id=previous.source_system_id, target_system_id=previous.target_system_id,
                source_system_name=previous.source_system_name, target_system_name=previous.target_system_name,
                source_connector_type=previous.source_connector_type, target_connector_type=previous.target_connector_type,
                tables_total=len(manifest.table_load_configs),
                table_statuses=[MigrationTableStatus(source_table=cfg.source_table, target_table=cfg.target_table,
                    load_mode=cfg.load_mode.value) for cfg in manifest.table_load_configs],
            )
            self._log_run(attempt, f"Retry of migration {previous.run_id}." if not retry_foreign_keys else
                          f"Foreign-key retry of {previous.run_id}: {', '.join(cfg.target_table for cfg in manifest.table_load_configs)}.")
            self._persist_run(tenant_id, attempt)
            previous.retry_run_id = attempt.run_id
            self._persist_run(tenant_id, previous)
            return self.start_draft_or_run(tenant_id, attempt.run_id, actor)

    def delete_run(self, tenant_id: str, run: MigrationRun) -> None:
        with self._staging_condition:
            worker = getattr(store, "_migration_conn_cache", {}).get(run.run_id, {})
            if run.state in {"RUNNING", "QUEUED", "LOADING", "RECONCILING"} or worker.get("staging_active") or worker.get("loading_active") or any(
                table.state == "LOADING" for table in run.table_statuses
            ):
                raise PlatformException(code="INVALID_STATE", message="Wait for the migration worker to stop before deleting the run.", status_code=409)
            store.delete_migration_run(tenant_id, run.run_id)
            self._cleanup_spool(run.run_id)
            getattr(store, "_migration_conn_cache", {}).pop(run.run_id, None)

    def pause_run(
        self,
        tenant_id: str,
        run_id: str,
        actor: str = "system",
    ) -> MigrationRun:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        with self._staging_condition:
            worker = getattr(store, "_migration_conn_cache", {}).get(run_id, {})
            if not ((run.state == "RUNNING" and worker.get("staging_active")) or
                    (run.state == "LOADING" and worker.get("loading_active"))):
                raise PlatformException(code="INVALID_STATE", message="Pause is available during staging or between destination batches.", status_code=409)
            run.state = "PAUSED"
            run.is_paused = True
            for ts in run.table_statuses:
                if ts.state == "EXTRACTING":
                    ts.state = "PAUSED"
            self._persist_run(tenant_id, run)
        return run

    def _wait_at_staging_boundary(self, run: MigrationRun, *, final: bool = False, loading: bool = False) -> None:
        with self._staging_condition:
            self._staging_condition.wait_for(lambda: not run.is_paused)
            if run.state == "ABORTED":
                raise MigrationStopped()
            if final:
                getattr(store, "_migration_conn_cache", {}).get(run.run_id, {}).pop("loading_active" if loading else "staging_active", None)

    def resume_run(
        self,
        tenant_id: str,
        run_id: str,
        actor: str = "system",
    ) -> MigrationRun:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
        if not manifest:
            raise PlatformException(code="MANIFEST_NOT_FOUND", message="Manifest not found", status_code=404)

        with self._staging_condition:
            if run.state != "PAUSED" or not run.is_paused:
                raise PlatformException(code="INVALID_STATE", message="Only a paused migration can be resumed.", status_code=409)
            worker = getattr(store, "_migration_conn_cache", {}).get(run_id, {})
            if not (worker.get("staging_active") or worker.get("loading_active")):
                raise PlatformException(code="CHECKPOINT_UNAVAILABLE", message="The worker is unavailable. Retry if no target writes committed.", status_code=409)
            run.state = "LOADING" if worker.get("loading_active") else "RUNNING"
            run.is_paused = False
            for ts in run.table_statuses:
                if ts.state == "PAUSED":
                    ts.state = "EXTRACTING"
            self._persist_run(tenant_id, run)
            self._staging_condition.notify_all()
        return run

    # ═════════════════════════════════════════════════════════
    # SINGLE-TABLE EXECUTION (Fail-Fast & Transparent Errors)
    # ═════════════════════════════════════════════════════════
    def run_table(
        self,
        tenant_id: str,
        run_id: str,
        table_name: str,
        actor: str = "system",
    ) -> MigrationRun:
        """Execute extraction, transformation, and load for one table with strict error capture."""
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
        if not manifest:
            raise PlatformException(code="MANIFEST_NOT_FOUND", message="Manifest not found", status_code=404)

        cfg = next(
            (c for c in manifest.table_load_configs if c.source_table == table_name or c.target_table == table_name),
            None,
        )
        if not cfg:
            raise PlatformException(
                code="TABLE_NOT_FOUND",
                message=f"Table '{table_name}' not configured in this migration",
                status_code=404,
            )

        ts = next(
            (s for s in run.table_statuses if s.source_table == cfg.source_table and s.target_table == cfg.target_table),
            None,
        )
        if not ts:
            ts = MigrationTableStatus(
                source_table=cfg.source_table,
                target_table=cfg.target_table,
                load_mode=cfg.load_mode.value if hasattr(cfg.load_mode, "value") else str(cfg.load_mode),
            )
            run.table_statuses.append(ts)

        with self._staging_condition:
            if not store.get_migration_run(tenant_id, run_id):
                raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
            if (ts.state == "COMPLETED" and ts.rows_loaded > 0):
                return run
            if run.state not in ("DRAFT", "PAUSED", "FAILED") or run.is_paused or ts.write_started_at or run.retry_run_id or any(
                table.state == "LOADING" for table in run.table_statuses
            ):
                raise PlatformException(code="INVALID_STATE", message="This table cannot be started or replayed in the current run.", status_code=409)

            ts.state = "LOADING"
            ts.error = None
            ts.started_at = time.time()
            self._persist_run(tenant_id, run)

        try:
            src_sys = store.get_system(tenant_id, manifest.source_system_id)
            tgt_sys = store.get_system(tenant_id, manifest.target_system_id)
            if not src_sys:
                raise RuntimeError(f"Source system '{manifest.source_system_id}' not found.")
            if not tgt_sys:
                raise RuntimeError(f"Target system '{manifest.target_system_id}' not found.")

            src_conn = self._resolve_connector_for_system(tenant_id, src_sys)
            tgt_conn = self._resolve_connector_for_system(tenant_id, tgt_sys)

            pms = pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
            if (not pms or pms.status != SetStatus.APPROVED
                    or (manifest.mapping_content_hash and pms.content_hash != manifest.mapping_content_hash)):
                raise RuntimeError(f"Pair mapping set '{manifest.pair_mapping_set_id}' not found.")

            pair = next(
                (p for p in pms.pairs if p.source_table == cfg.source_table and p.target_table == cfg.target_table),
                None,
            )
            if not pair:
                raise RuntimeError(
                    f"No table mapping pair found for '{cfg.source_table}' -> '{cfg.target_table}'."
                )

            rule_pkg = self._build_rule_package_from_pair(pair)
            transforms = (rule_pkg.compiled_plan or {}).get("transforms", {})
            if not transforms:
                raise RuntimeError(
                    f"Zero columns are mapped between '{cfg.source_table}' and '{cfg.target_table}'. "
                    "Open Schema Mapping and map at least one column before migrating."
                )

            # 1. Extract rows (raises descriptive error if 0 rows or connector failure)
            rows = list(islice(self._iter_table_rows(src_conn, cfg.source_table, 5000), 50001))
            if len(rows) > 50000:
                raise RuntimeError("Use Start migration to stage and migrate this table in batches.")
            if manifest.review_mode != ReviewMode.STANDARD or cfg.requires_masking or cfg.load_mode == LoadMode.REPLACE or cfg.upsert_key_columns:
                raise RuntimeError("Use Start migration to run this table through pre-load review.")

            ts.rows_total = len(rows)
            ts.rows_extracted = len(rows)
            run.rows_extracted += len(rows)

            # 2. Transform rows
            tres = transform_worker.execute_partition(
                tenant_id=tenant_id,
                run_id=run.run_id,
                partition_id=f"{cfg.source_table}-single",
                source_records=rows,
                rule_package=rule_pkg,
                mapping_version_id=manifest.manifest_id,
                source_system_name=src_sys.name,
                target_system_name=tgt_sys.name,
            )
            transformed = tres.get("transformed_records") or []
            if not transformed:
                raise RuntimeError(
                    f"Transformation produced 0 valid records from {len(rows)} source rows "
                    f"(mapped target columns: {', '.join(list(transforms.keys())[:8])})."
                )

            validation_results = validate_worker.execute_validations(run_id, transformed, self._build_validations_from_pair(pair))
            match_keys = cfg.upsert_key_columns or cfg.primary_key_columns
            staged_keys = {_row_key(row, match_keys) for row in transformed} if match_keys else set()
            if cfg.primary_key_columns:
                failed = len(transformed) - len(staged_keys - {None})
                validation_results.append(ValidationResult(run_id=run_id, rule_id="VAL-UNIQUE-KEY",
                    validation_level="Uniqueness", severity=RuleSeverity.ERROR, passed=not failed,
                    total_records=len(transformed), passed_count=len(transformed) - failed, failed_count=failed))
            if tres.get("failed_records"):
                validation_results.append(self._transform_failure_result(run_id, len(transformed), tres["failed_records"]))
            for validation in validation_results:
                validation.details["target_table"] = cfg.target_table
                validation.sample_failures = [{"reason": sample.get("reason"), "failed_fields": sample.get("failed_fields", [])}
                                              for sample in validation.sample_failures]
                store.add_validation_result(tenant_id, validation)
            if any(not result.passed for result in validation_results):
                raise RuntimeError("Table quality checks require review. Open Quality Checks to inspect the results.")

            ts.rows_transformed = len(transformed)
            run.rows_transformed += len(transformed)

            order, parents, foreign_keys = self._dependency_plan(tenant_id, manifest, pms, tgt_conn)
            pending = parents.get(cfg.target_table, set()) - {cfg.target_table}
            if manifest.table_order is not None:
                for previous in order:
                    if previous.target_table == cfg.target_table:
                        break
                    pending.add(previous.target_table)
            pending &= {table.target_table for table in run.table_statuses if table.state != "COMPLETED"}
            if pending:
                raise RuntimeError(f"Complete these earlier tables first: {', '.join(sorted(pending))}. Then retry {cfg.target_table}.")
            self._check_parent_keys(tgt_conn, cfg.target_table, transformed, foreign_keys.get(cfg.target_table, []))

            # 3. Load rows into destination connector
            run.load_started_at = run.load_started_at or time.time()
            ts.write_started_at = time.time()
            self._persist_run(tenant_id, run)
            w_res = load_worker.execute_load(
                target_connector=tgt_conn,
                target_dataset_name=cfg.target_table,
                records=transformed,
                idempotency_key=f"{run.run_id}:{cfg.target_table}:table",
                mode=cfg.load_mode.value.lower(),
                identity_context=_identity_write_context(cfg, pair),
            )

            ts.rows_loaded += w_res.accepted_records
            ts.rows_failed += w_res.rejected_records
            run.rows_loaded += w_res.accepted_records
            run.rows_failed += w_res.rejected_records

            if w_res.rejection_reasons:
                for idx_rj, rj in enumerate(w_res.rejection_reasons):
                    self._record_error(
                        run=run,
                        source_table=cfg.source_table,
                        target_table=cfg.target_table,
                        message=rj,
                        row_index=idx_rj + 1,
                        raw_payload=transformed[idx_rj] if idx_rj < len(transformed) else None,
                    )

            if w_res.accepted_records == 0:
                first_err = (
                    w_res.rejection_reasons[0]
                    if w_res.rejection_reasons
                    else (
                        f"Target connector '{tgt_sys.name}' ({tgt_sys.connector_type}) wrote 0 rows "
                        f"into '{cfg.target_table}'. Verify target table exists and columns match."
                    )
                )
                raise RuntimeError(f"Destination write failed: {first_err}")

            generated = tuple(w_res.database_generated_columns)
            if generated:
                staged_keys = {_row_key(row, cfg.primary_key_columns) for row in w_res.acknowledged_keys}
                if None in staged_keys or len(staged_keys) != w_res.accepted_records:
                    raise RuntimeError("Supabase did not return all generated target keys for reconciliation.")
            fields = tuple(field for field in transformed[0] if field not in generated)
            actual = self._iter_table_rows(tgt_conn, cfg.target_table, 5000)
            if staged_keys:
                actual = (row for row in actual if _row_key(row, cfg.primary_key_columns) in staged_keys)
            result, _ = reconcile_worker.execute_controls(
                tenant_id, run_id, ({field: row[field] for field in fields} for row in transformed),
                ({field: row[field] for field in fields} for row in actual),
                _table_controls(cfg, generated),
            )
            if w_res.rejected_records or any(not control.passed for control in result):
                raise RuntimeError("Target writes or reconciliation failed. Review the quality results before retrying.")

            ts.state = "COMPLETED"
            ts.error = None
            ts.completed_at = time.time()
            if ts.started_at:
                ts.duration_ms = (ts.completed_at - ts.started_at) * 1000

        except Exception as e:  # noqa: BLE001
            err_msg = str(e)
            logger.error(f"[MigrationService] run_table failed for {cfg.source_table}: {err_msg}", exc_info=True)
            ts.state = "FAILED"
            ts.error = err_msg
            ts.completed_at = time.time()
            if ts.started_at:
                ts.duration_ms = (ts.completed_at - ts.started_at) * 1000
            self._record_error(
                run=run,
                source_table=cfg.source_table,
                target_table=cfg.target_table,
                message=err_msg,
            )

        # Recompute overall run progress and state
        completed_count = sum(1 for s in run.table_statuses if s.state == "COMPLETED")
        failed_count = sum(1 for s in run.table_statuses if s.state == "FAILED")
        run.tables_completed = completed_count

        if completed_count == len(run.table_statuses) and len(run.table_statuses) > 0:
            run.state = "COMPLETED"
            run.phase = MigrationPhase.DONE
            run.completed_at = time.time()
        elif failed_count > 0 and completed_count == 0:
            run.state = "FAILED"
            run.error = ts.error
        elif completed_count > 0:
            run.state = "PAUSED"
        else:
            run.state = "DRAFT"

        self._persist_run(tenant_id, run)
        return run

    def run_table_batch(
        self,
        tenant_id: str,
        run_id: str,
        table_name: str,
        offset: int = 0,
        batch_size: int = 500,
        actor: str = "system",
    ) -> Dict[str, Any]:
        """Execute one table using the exact same pipeline as run_table (no offset kwarg)."""
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)

        existing_ts = next(
            (s for s in run.table_statuses if s.source_table == table_name or s.target_table == table_name),
            None,
        )
        if existing_ts and existing_ts.state == "COMPLETED" and existing_ts.rows_loaded > 0:
            return {
                "completed": True,
                "next_offset": existing_ts.rows_loaded,
                "batch_rows": 0,
                "loaded": 0,
                "failed": 0,
                "errors": [],
            }

        updated_run = self.run_table(
            tenant_id=tenant_id,
            run_id=run_id,
            table_name=table_name,
            actor=actor,
        )
        ts = next(
            (s for s in updated_run.table_statuses if s.source_table == table_name or s.target_table == table_name),
            None,
        )
        errors = [ts.error] if ts and ts.error else []

        return {
            "completed": True,
            "next_offset": ts.rows_extracted if ts else 0,
            "batch_rows": ts.rows_extracted if ts else 0,
            "loaded": ts.rows_loaded if ts else 0,
            "failed": ts.rows_failed if ts else 0,
            "errors": errors,
        }

    # ═════════════════════════════════════════════════════════
    # PHASE 2 — Pre-flight gates
    # ═════════════════════════════════════════════════════════
    def _probe_source_has_rows(
        self,
        connector,
        source_table: str,
        listed=None,
    ) -> tuple[bool, str]:
        try:
            if listed is None:
                listed = {t["name"]: t for t in connector.list_tables()}
        except Exception as e:  # noqa: BLE001
            return False, f"list_tables() failed: {e}"

        meta = listed.get(source_table)
        if meta is None and "." in source_table:
            meta = listed.get(source_table.split(".")[-1])
        if meta is None:
            return False, f"table '{source_table}' not found on source"

        reported = int(meta.get("row_count") or 0)
        if reported > 0:
            return True, f"'{source_table}' reports {reported} rows"

        try:
            probe = connector.read_table(meta["name"], limit=1)
        except Exception as e:  # noqa: BLE001
            return False, f"read_table('{source_table}') failed: {e}"

        if probe:
            return True, f"'{source_table}' returned data"

        return False, f"table '{source_table}' exists but has 0 rows"

    def _run_preflight(
        self,
        tenant_id: str,
        run: MigrationRun,
        manifest: MigrationManifest,
    ) -> None:
        run.phase = MigrationPhase.PREFLIGHT
        run.preflight_gates = []
        self._log_run(run, "Checking source access, mapping rules, and destination availability.")
        self._persist_run(tenant_id, run)

        src_sys = store.get_system(tenant_id, manifest.source_system_id)
        tgt_sys = store.get_system(tenant_id, manifest.target_system_id)

        src_conn = None
        tgt_conn = None

        if src_sys:
            try:
                src_conn = self._resolve_connector_for_system(tenant_id, src_sys)
            except Exception as e:  # noqa: BLE001
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_reachable",
                        status="FAILED",
                        message=f"Could not build source connector: {e}",
                        blocking=True,
                    )
                )

        if tgt_sys:
            try:
                tgt_conn = self._resolve_connector_for_system(tenant_id, tgt_sys)
            except Exception as e:  # noqa: BLE001
                run.preflight_gates.append(
                    PreflightGate(
                        name="target_reachable",
                        status="FAILED",
                        message=f"Could not build target connector: {e}",
                        blocking=True,
                    )
                )

        store._migration_conn_cache = getattr(store, "_migration_conn_cache", {})
        store._migration_conn_cache[run.run_id] = {
            "src": src_conn,
            "tgt": tgt_conn,
            "transformed": {},
            "spool": {},
        }

        if not src_sys:
            if not any(g.name == "source_reachable" for g in run.preflight_gates):
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_reachable",
                        status="FAILED",
                        message="Source system not found",
                        blocking=True,
                    )
                )
        elif src_conn is not None:
            try:
                health = src_conn.test_connection()
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_reachable",
                        status="PASSED" if health.get("status") == "SUCCESS" else "FAILED",
                        message=health.get("message", ""),
                        details=health,
                        blocking=True,
                    )
                )
            except Exception as e:  # noqa: BLE001
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_reachable",
                        status="FAILED",
                        message=str(e),
                        blocking=True,
                    )
                )

        if src_conn is not None and manifest.table_load_configs:
            missing: List[str] = []
            empty: List[str] = []
            try:
                source_catalog = {t["name"]: t for t in src_conn.list_tables()}
            except Exception:
                source_catalog = {}

            for cfg in manifest.table_load_configs:
                has_data, reason = self._probe_source_has_rows(src_conn, cfg.source_table, source_catalog)
                if has_data:
                    continue
                if "not found" in reason:
                    missing.append(f"{cfg.source_table} ({reason})")
                else:
                    empty.append(f"{cfg.source_table} ({reason})")

            if missing or empty:
                msgs = []
                if missing:
                    msgs.append("Missing: " + "; ".join(missing[:5]))
                if empty:
                    msgs.append("Empty: " + "; ".join(empty[:5]))
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_has_rows",
                        status="FAILED",
                        message=" | ".join(msgs),
                        details={"missing": missing, "empty": empty},
                        blocking=True,
                    )
                )
            else:
                run.preflight_gates.append(
                    PreflightGate(
                        name="source_has_rows",
                        status="PASSED",
                        message=f"All {len(manifest.table_load_configs)} source tables have data.",
                        blocking=True,
                    )
                )

        try:
            pms = pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
            if pms:
                empty_pairs: List[str] = []
                in_scope = {(cfg.source_table, cfg.target_table) for cfg in manifest.table_load_configs}
                for pair in pms.pairs:
                    if (pair.source_table, pair.target_table) not in in_scope:
                        continue
                    rule_pkg = self._build_rule_package_from_pair(pair)
                    if not (rule_pkg.compiled_plan or {}).get("transforms"):
                        empty_pairs.append(f"{pair.source_table} → {pair.target_table}")
                if empty_pairs:
                    run.preflight_gates.append(
                        PreflightGate(
                            name="mapping_has_columns",
                            status="FAILED",
                            message=f"{len(empty_pairs)} pair(s) have zero mapped columns: " + "; ".join(empty_pairs[:3]),
                            details={"empty_pairs": empty_pairs},
                            blocking=True,
                        )
                    )
                else:
                    run.preflight_gates.append(
                        PreflightGate(
                            name="mapping_has_columns",
                            status="PASSED",
                            message="Every pair maps at least one column.",
                            blocking=True,
                        )
                    )
        except Exception as e:  # noqa: BLE001
            run.preflight_gates.append(
                PreflightGate(
                    name="mapping_has_columns",
                    status="FAILED",
                    message=f"Could not inspect mapping set: {e}",
                    blocking=True,
                )
            )

        if not tgt_sys:
            if not any(g.name == "target_reachable" for g in run.preflight_gates):
                run.preflight_gates.append(
                    PreflightGate(
                        name="target_reachable",
                        status="FAILED",
                        message="Target system not found",
                        blocking=True,
                    )
                )
        elif tgt_conn is not None:
            self._log_run(run, "Checking destination connectivity and load mode.")
            self._persist_run(tenant_id, run)
            try:
                health = tgt_conn.test_connection()
                run.preflight_gates.append(
                    PreflightGate(
                        name="target_reachable",
                        status="PASSED" if health.get("status") == "SUCCESS" else "FAILED",
                        message=health.get("message", ""),
                        details=health,
                        blocking=True,
                    )
                )
            except Exception as e:  # noqa: BLE001
                run.preflight_gates.append(
                    PreflightGate(
                        name="target_reachable",
                        status="FAILED",
                        message=str(e),
                        blocking=True,
                    )
                )

        if tgt_conn is not None:
            try:
                target_tables = {t["name"]: t for t in tgt_conn.list_tables()}
                risky = []
                for cfg in manifest.table_load_configs:
                    t = target_tables.get(cfg.target_table)
                    if t and t.get("row_count", 0) > 0:
                        if cfg.load_mode == LoadMode.REPLACE:
                            risky.append(f"{cfg.target_table} ({t['row_count']} rows will be DELETED)")
                        elif cfg.load_mode == LoadMode.APPEND:
                            risky.append(f"{cfg.target_table} (may duplicate {t['row_count']} rows)")
                if risky:
                    run.preflight_gates.append(
                        PreflightGate(
                            name="target_state",
                            status="WARNING",
                            message="Some load modes will affect existing data: " + "; ".join(risky),
                            details={"risky_tables": risky},
                            blocking=False,
                        )
                    )
                    run.warnings.extend(risky)
                else:
                    run.preflight_gates.append(
                        PreflightGate(
                            name="target_state",
                            status="PASSED",
                            message="All target tables are empty or append-safe",
                            blocking=False,
                        )
                    )
            except Exception as e:  # noqa: BLE001
                logger.warning(f"Target state check failed: {e}")

        self._persist_run(tenant_id, run)

    def _has_blocking_failure(self, run: MigrationRun) -> bool:
        return any(g.blocking and g.status == "FAILED" for g in run.preflight_gates)

    # ═════════════════════════════════════════════════════════
    # PHASE 3–5 — Batched Extract + Transform + Validate
    # ═════════════════════════════════════════════════════════
    def _run_extract_transform_validate(
        self,
        tenant_id: str,
        run: MigrationRun,
        manifest: MigrationManifest,
    ) -> None:
        run.started_at = time.time()
        run.state = "RUNNING"
        self._persist_run(tenant_id, run)

        src_sys = store.get_system(tenant_id, manifest.source_system_id)
        tgt_sys = store.get_system(tenant_id, manifest.target_system_id)
        if not src_sys or not tgt_sys:
            raise RuntimeError("Source or target system disappeared mid-run")

        pms = pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
        if (not pms or pms.status != SetStatus.APPROVED or pms.project_id != manifest.project_id
                or (manifest.mapping_content_hash and pms.content_hash != manifest.mapping_content_hash)):
            raise RuntimeError("The migration requires an approved pair mapping set.")

        cache = getattr(store, "_migration_conn_cache", {}).get(run.run_id, {})
        src_conn = cache.get("src") or self._resolve_connector_for_system(tenant_id, src_sys)
        tgt_conn = cache.get("tgt") or self._resolve_connector_for_system(tenant_id, tgt_sys)

        store._migration_conn_cache = getattr(store, "_migration_conn_cache", {})
        store._migration_conn_cache.setdefault(run.run_id, {})
        store._migration_conn_cache[run.run_id].update(
            {
                "src": src_conn,
                "tgt": tgt_conn,
                "transformed": store._migration_conn_cache[run.run_id].get("transformed", {}),
                "spool": store._migration_conn_cache[run.run_id].get("spool", {}),
                "staging_active": True,
            }
        )

        BATCH_SIZE = manifest.batch_size or max(1, int(os.getenv("MIGRATION_BATCH_SIZE", str(DEFAULT_BATCH_SIZE))))
        spool_dir = os.path.join(os.getenv("MIGRATION_SPOOL_DIR", "/tmp/migration_spool"), run.run_id)
        os.makedirs(spool_dir, exist_ok=True)
        store._migration_conn_cache[run.run_id]["spool_dir"] = spool_dir

        total_rows_written = 0
        append_configs = [cfg for cfg in manifest.table_load_configs if cfg.load_mode == LoadMode.APPEND]
        destination_keys, destination_defaults = self._destination_key_groups(
            tenant_id, manifest.project_id, manifest.target_system_id, tgt_conn, append_configs,
        ) if append_configs and callable(getattr(tgt_conn, "has_matching_keys", None)) else ({}, {})

        for cfg in manifest.table_load_configs:
            pair = next(
                (p for p in pms.pairs if p.source_table == cfg.source_table and p.target_table == cfg.target_table),
                None,
            )
            if not pair:
                continue

            rule_pkg = self._build_rule_package_from_pair(pair)
            validation_rules = self._build_validations_from_pair(pair)
            if cfg.requires_masking and not cfg.masking_columns:
                raise RuntimeError(f"Select the columns to mask for {cfg.target_table} before staging.")
            rule_pkg.compiled_plan["masking_columns"] = cfg.masking_columns
            status = next((table for table in run.table_statuses
                           if (table.source_table, table.target_table) == (cfg.source_table, cfg.target_table)), None)
            if status:
                status.state = "EXTRACTING"
                status.started_at = time.time()

            run.phase = MigrationPhase.EXTRACT
            self._log_run(run, f"Reading source table {cfg.source_table} in batches of up to {BATCH_SIZE:,} rows.", table=cfg.target_table)
            self._persist_run(tenant_id, run)

            spool_path = _spool_file_for(spool_dir, cfg)
            preview_cache: List[Dict[str, Any]] = []
            transformed_count = 0
            source = self._iter_table_rows(src_conn, cfg.source_table, BATCH_SIZE)
            key_index = closing(sqlite3.connect(spool_path + ".keys")) if cfg.primary_key_columns else nullcontext(None)
            key_failures = 0
            with key_index as keys, open(spool_path + ".partial", "w", encoding="utf-8") as spool_file:
                if keys is not None:
                    keys.execute("CREATE TABLE IF NOT EXISTS staged_keys (value TEXT PRIMARY KEY)")
                    keys.execute("DELETE FROM staged_keys")
                while rows := list(islice(source, BATCH_SIZE)):
                    self._wait_at_staging_boundary(run)
                    _, count = self._transform_validate_spool_batch(
                        tenant_id=tenant_id, run=run, cfg=cfg, rule_pkg=rule_pkg,
                        validation_rules=validation_rules, src_sys=src_sys, tgt_sys=tgt_sys,
                        raw_batch=rows, spool_file=spool_file, preview_cache=preview_cache,
                    )
                    run.rows_extracted += len(rows)
                    run.rows_transformed += count
                    transformed_count += count
                    self._log_run(run, f"Staged {count:,} of {len(rows):,} extracted rows", table=cfg.target_table)
                    if status:
                        status.rows_extracted += len(rows)
                        status.rows_validated += count
                        status.rows_transformed += count
                    self._persist_run(tenant_id, run)
                spool_file.flush()
                os.fsync(spool_file.fileno())
                if keys is not None:
                    with open(spool_path + ".partial", encoding="utf-8") as staged_file:
                        for line in staged_file:
                            key = _row_key(json.loads(line), cfg.upsert_key_columns or cfg.primary_key_columns)
                            if key is None or keys.execute("INSERT OR IGNORE INTO staged_keys VALUES (?)", (key,)).rowcount == 0:
                                key_failures += 1
                    keys.commit()
            os.replace(spool_path + ".partial", spool_path)
            if not transformed_count:
                raise RuntimeError(f"No validated rows were staged for {cfg.source_table}.")
            if cfg.load_mode == LoadMode.APPEND and destination_keys.get(cfg.target_table):
                try:
                    with open(spool_path, encoding="utf-8") as staged:
                        sample = [json.loads(line) for line in islice(staged, 20)]
                    collision = self._append_key_conflict(
                        tgt_conn, cfg, sample, destination_keys[cfg.target_table], destination_defaults.get(cfg.target_table, {}),
                    )
                except Exception:
                    collision = ()
                    run.warnings.append(f"{cfg.target_table}: existing destination keys could not be verified. Check destination read permissions.")
                if collision:
                    fields = list(collision)
                    run.blocking_validation_failures += 1
                    message = (
                        f"{cfg.target_table}: Append conflicts with an existing ({', '.join(fields)}) key. "
                        "Exclude the table if it is already loaded, or review the unique-key mapping before retrying."
                    )
                    run.warnings.append(message)
                    self._log_run(run, message, table=cfg.target_table, level="ERROR")
                    store.add_validation_result(tenant_id, ValidationResult(
                        run_id=run.run_id, rule_id="VAL-DESTINATION-KEY", validation_level="Uniqueness",
                        severity=RuleSeverity.ERROR, passed=False, total_records=len(sample), failed_count=1,
                        details={"target_table": cfg.target_table, "target_fields": fields, "reason": message},
                    ))
            if cfg.primary_key_columns:
                store.add_validation_result(tenant_id, ValidationResult(
                    run_id=run.run_id, rule_id="VAL-UNIQUE-KEY", validation_level="Uniqueness",
                    severity=RuleSeverity.ERROR, passed=not key_failures, total_records=transformed_count,
                    failed_count=key_failures, passed_count=transformed_count - key_failures,
                    details={"target_table": cfg.target_table, "target_fields": cfg.upsert_key_columns or cfg.primary_key_columns},
                ))
                if key_failures:
                    run.blocking_validation_failures += key_failures
                    run.warnings.append(f"{cfg.target_table}: {key_failures} missing or duplicate key(s).")
                    self._log_run(run, f"{key_failures:,} missing or duplicate keys blocked loading", table=cfg.target_table, level="ERROR")

            store._migration_conn_cache[run.run_id]["spool"][cfg.target_table] = spool_path
            store._migration_conn_cache[run.run_id]["transformed"][cfg.target_table] = preview_cache[-SAMPLE_CACHE_ROWS:]

            if status:
                status.rows_total = status.rows_extracted
                status.state = "STAGED"
            total_rows_written += transformed_count
            self._persist_run(tenant_id, run)

        if total_rows_written == 0:
            raise RuntimeError(
                "Extract+transform produced zero rows across all tables. "
                "Check that the source connector has data and the mapping has matched columns."
            )

    def _transform_validate_spool_batch(
        self,
        tenant_id: str,
        run: MigrationRun,
        cfg: TableLoadConfig,
        rule_pkg: Any,
        validation_rules: List[Dict[str, Any]],
        src_sys: Any,
        tgt_sys: Any,
        raw_batch: List[Dict[str, Any]],
        spool_file: Any,
        preview_cache: List[Dict[str, Any]],
    ):
        if not raw_batch:
            return 0, 0

        run.phase = MigrationPhase.TRANSFORM
        transform_result = transform_worker.execute_partition(
            tenant_id=tenant_id,
            run_id=run.run_id,
            partition_id=f"{cfg.source_table}-{run.rows_extracted}",
            source_records=raw_batch,
            rule_package=rule_pkg,
            mapping_version_id=run.manifest_id,
            source_system_name=src_sys.name,
            target_system_name=tgt_sys.name,
        )
        transformed = transform_result.get("transformed_records") or []
        if not transformed:
            return 0, 0

        run.phase = MigrationPhase.VALIDATE
        try:
            val_results = validate_worker.execute_validations(
                run_id=run.run_id,
                records=transformed,
                validation_rules=validation_rules,
            )
            if transform_result.get("failed_records"):
                val_results.append(self._transform_failure_result(run.run_id, len(transformed), transform_result["failed_records"]))
            for vr in val_results:
                vr.details["target_table"] = cfg.target_table
                vr.sample_failures = [{"reason": sample.get("reason"), "failed_fields": sample.get("failed_fields", [])}
                                      for sample in vr.sample_failures]
                store.add_validation_result(tenant_id, vr)
                if not vr.passed and vr.severity in (
                    RuleSeverity.WARNING,
                    RuleSeverity.ERROR,
                    RuleSeverity.CRITICAL,
                ):
                    msg = f"{cfg.source_table}: {vr.rule_id} failed on {vr.failed_count} rows ({vr.severity.value})"
                    if vr.severity in (RuleSeverity.ERROR, RuleSeverity.CRITICAL):
                        run.blocking_validation_failures += vr.failed_count
                    if msg not in run.warnings:
                        run.warnings.append(msg)
                    self._log_run(run, f"{vr.rule_id} failed on {vr.failed_count:,} rows", table=cfg.target_table,
                                  level="WARNING" if vr.severity == RuleSeverity.WARNING else "ERROR")
        except Exception as e:
            raise RuntimeError(f"Quality checks could not complete for {cfg.source_table}: {e}") from e

        run.rows_validated += len(transformed)

        for rec in transformed:
            spool_file.write(json.dumps(rec, default=str) + "\n")
        spool_file.flush()

        preview_cache.extend(transformed)
        if len(preview_cache) > SAMPLE_CACHE_ROWS * 2:
            del preview_cache[: len(preview_cache) - SAMPLE_CACHE_ROWS]

        return len(transformed), len(transformed)

    @staticmethod
    def _transform_failure_result(run_id: str, total: int, failed: int) -> ValidationResult:
        return ValidationResult(run_id=run_id, rule_id="VAL-TRANSFORM", validation_level="Record",
                                severity=RuleSeverity.ERROR, passed=False, total_records=total,
                                passed_count=total - failed, failed_count=failed)

    def _should_halt_at_load_gate(
        self,
        run: MigrationRun,
        manifest: MigrationManifest,
    ) -> bool:
        if manifest.review_mode == ReviewMode.STRICT:
            return True
        if run.warnings:
            return True
        if any(cfg.requires_masking or cfg.load_mode == LoadMode.REPLACE or cfg.upsert_key_columns for cfg in manifest.table_load_configs):
            return True
        if any(g.name == "target_state" and g.status == "WARNING" for g in run.preflight_gates):
            return True
        return False

    def build_review_context(
        self, tenant_id: str, run_id: str
    ) -> ReviewContext:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(
                code="RUN_NOT_FOUND",
                message=f"Run '{run_id}' not found",
                category=ErrorCategory.NOT_FOUND,
                status_code=404,
            )
        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
        if not manifest:
            raise PlatformException(
                code="MANIFEST_NOT_FOUND",
                message="Manifest not found",
                category=ErrorCategory.NOT_FOUND,
                status_code=404,
            )

        cache = getattr(store, "_migration_conn_cache", {}).get(run_id, {})
        tgt_conn = cache.get("tgt")
        preview_by_table = cache.get("transformed", {})

        previews: List[TablePreview] = []
        total_src = 0
        total_tgt_before = 0
        total_tgt_after = 0
        total_cols = 0
        warnings: List[str] = []
        pii_count = 0

        if tgt_conn is None and run.state == "AWAITING_LOAD_REVIEW":
            target = store.get_system(tenant_id, manifest.target_system_id)
            if target:
                tgt_conn = self._resolve_connector_for_system(tenant_id, target)
        target_counts = {}
        if tgt_conn:
            try:
                target_counts = {table["name"]: table.get("row_count", 0) for table in tgt_conn.list_tables()}
            except Exception:
                warnings.append("Current target row counts are unavailable.")
        staged_counts = {(table.source_table, table.target_table): table.rows_transformed for table in run.table_statuses}

        for cfg in manifest.table_load_configs:
            before = target_counts.get(cfg.target_table, 0)
            src_rows = staged_counts.get((cfg.source_table, cfg.target_table)) or len(preview_by_table.get(cfg.target_table, []))
            col_count = len(cfg.include_column_map) or 1

            if cfg.load_mode == LoadMode.REPLACE:
                after = src_rows
            elif cfg.load_mode == LoadMode.APPEND:
                after = before + src_rows
            else:
                after = max(before, src_rows)

            table_warns = [w for w in run.warnings if w.startswith(cfg.source_table)]
            is_destructive = cfg.load_mode == LoadMode.REPLACE and before > 0

            previews.append(
                TablePreview(
                    source_table=cfg.source_table,
                    target_table=cfg.target_table,
                    load_mode=cfg.load_mode,
                    source_row_count=src_rows,
                    target_row_count_before=before,
                    target_row_count_after_estimate=after,
                    columns_mapped=col_count,
                    masked_columns=cfg.masking_columns,
                    warnings_count=len(table_warns),
                    warnings=table_warns,
                    is_destructive=is_destructive,
                )
            )

            total_src += src_rows
            total_tgt_before += before
            total_tgt_after += after
            total_cols += col_count
            warnings.extend(table_warns)
            if cfg.requires_masking:
                pii_count += 1

        if any(p.is_destructive for p in previews):
            rec = "REVIEW_REQUIRED"
            reason = "At least one table uses REPLACE with existing target data."
        elif pii_count > 0:
            rec = "REVIEW_REQUIRED"
            reason = f"{pii_count} table(s) contain PII data that will be masked."
        elif warnings:
            rec = "REVIEW_REQUIRED"
            reason = f"{len(warnings)} validation warning(s) detected."
        else:
            rec = "SAFE_TO_LOAD"
            reason = "All pre-flight gates passed and no warnings detected."

        return ReviewContext(
            run_id=run_id,
            phase=MigrationPhase.AWAITING_LOAD_REVIEW,
            total_source_rows=total_src,
            total_target_rows_before=total_tgt_before,
            total_target_rows_after_estimate=total_tgt_after,
            total_tables=len(manifest.table_load_configs),
            total_columns_mapped=total_cols,
            table_previews=previews,
            warning_count=len(warnings),
            warnings=warnings,
            pii_table_count=pii_count,
            preflight_gates=run.preflight_gates,
            recommendation=rec,
            recommendation_reason=reason,
        )

    def approve_load(
        self,
        tenant_id: str,
        run_id: str,
        actor: str,
        comments: str = "",
        waivers_accepted: Optional[List[str]] = None,
    ) -> MigrationRun:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        if run.state != "AWAITING_LOAD_REVIEW":
            raise PlatformException(
                code="INVALID_STATE",
                message=f"Run is in state '{run.state}', not AWAITING_LOAD_REVIEW",
                category=ErrorCategory.INVALID_STATE,
                status_code=409,
            )

        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
        if not manifest:
            raise PlatformException(code="MANIFEST_NOT_FOUND", message="Manifest not found", status_code=404)

        if run.blocking_validation_failures or any(not result.passed and result.severity in (RuleSeverity.ERROR, RuleSeverity.CRITICAL)
               for result in store.list_validations_for_run(tenant_id, run_id)):
            raise PlatformException(code="QUALITY_GATE_FAILED", message="Resolve blocking validation failures before approving the load.", status_code=409)
        if any(config.load_mode == LoadMode.REPLACE for config in manifest.table_load_configs):
            target = getattr(store, "_migration_conn_cache", {}).get(run_id, {}).get("tgt")
            if not isinstance(target, MemoryConnector):
                raise PlatformException(code="REPLACEMENT_CHECKPOINT_UNAVAILABLE", message="Replacing production data requires a full target recovery checkpoint. Use append or upsert for this run.", status_code=409)

        with self._staging_condition:
            if not store.get_migration_run(tenant_id, run_id) or run.state != "AWAITING_LOAD_REVIEW":
                raise PlatformException(code="INVALID_STATE", message="The migration is no longer awaiting load approval.", status_code=409)
            run.load_approval = LoadApproval(
                approved_by=actor,
                comments=comments,
                waivers_accepted=waivers_accepted or [],
            )
            run.state = "LOADING"
            run.phase = MigrationPhase.LOAD
            self._persist_run(tenant_id, run)

        def _execute_approved_load():
            try:
                self._run_load(tenant_id, run, manifest)
                self._run_reconcile(tenant_id, run, manifest)

                self._complete_reconciled_run(tenant_id, run)
            except MigrationStopped:
                self._cleanup_spool(run.run_id)
            except Exception as e:  # noqa: BLE001
                err_msg = str(e)
                logger.error(f"Load failed: {err_msg}", exc_info=True)
                run.state = "FAILED"
                run.error = err_msg
                self._record_error(run, "load", "destination", err_msg)
                self._persist_run(tenant_id, run)

        self._start_worker(_execute_approved_load)
        return run

    def abort_load(
        self,
        tenant_id: str,
        run_id: str,
        actor: str,
        reason: str = "",
    ) -> MigrationRun:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        with self._staging_condition:
            worker = getattr(store, "_migration_conn_cache", {}).get(run_id, {})
            active_pause = run.state == "PAUSED" and run.is_paused and (worker.get("staging_active") or worker.get("loading_active"))
            if run.state != "AWAITING_LOAD_REVIEW" and not active_pause:
                raise PlatformException(code="INVALID_STATE", message="Pause an active migration before stopping it.", status_code=409)
            run.state = "ABORTED"
            run.is_paused = False
            run.error = f"Stopped by {actor}: {reason}" if reason else f"Stopped by {actor}."
            run.completed_at = time.time()
            self._persist_run(tenant_id, run)
            if active_pause:
                self._staging_condition.notify_all()
                return run
        try:
            store.purge_transient_staging(tenant_id, run_id)
            self._cleanup_spool(run_id)
        except Exception:  # noqa: BLE001
            pass

        return run

    def _run_load(self, tenant_id: str, run: MigrationRun, manifest: MigrationManifest) -> None:
        with self._staging_condition:
            if not hasattr(store, "_migration_conn_cache"):
                store._migration_conn_cache = {}
            cache = store._migration_conn_cache.setdefault(run.run_id, {})
            cache["loading_active"] = True
        try:
            self._load_staged_rows(tenant_id, run, manifest)
            self._wait_at_staging_boundary(run, final=True, loading=True)
        finally:
            with self._staging_condition:
                cache.pop("loading_active", None)

    def preview_table_order(self, tenant_id, manifest, approved, target, findings):
        try:
            connector = self._resolve_connector_for_system(tenant_id, target) if target else None
        except Exception as exc:
            raise PlatformException(
                code="MIGRATION_DEPENDENCY_DISCOVERY_FAILED",
                message="The destination connector could not be opened to check table dependencies.",
                remediation_hint="Verify the destination connector configuration, then retry preflight.",
                status_code=422,
            ) from exc
        ordered, parents, _ = self._dependency_plan(tenant_id, manifest, approved, connector, findings=findings)
        selected = {cfg.target_table for cfg in ordered}
        for cfg in ordered:
            missing = sorted(parents.get(cfg.target_table, set()) - selected)
            if missing:
                findings.append({
                    "severity": "warning", "code": "PARENT_TABLE_OUTSIDE_RUN",
                    "table": cfg.target_table, "fields": [],
                    "message": f"{cfg.target_table} depends on tables outside this run: {', '.join(missing)}.",
                    "hint": "Include the parent tables or confirm their required keys already exist in the destination.",
                })
        return [
            {"table": cfg.target_table, "parents": sorted(parents.get(cfg.target_table, set()) & selected - {cfg.target_table})}
            for cfg in ordered
        ]

    @staticmethod
    def _masking_findings(configs):
        return [{
            "severity": "error", "code": "MASKING_COLUMNS_REQUIRED", "table": cfg.target_table, "fields": [],
            "message": f"{cfg.target_table} requires masking, but no columns are selected.",
            "hint": "Select the sensitive destination columns under Masking on this table, or approve explicit Mask rules in Schema Mapping.",
        } for cfg in configs if cfg.requires_masking and not cfg.masking_columns]

    def screen_migration_start(self, tenant_id, manifest, approved, findings=None):
        blocking = self._masking_findings(manifest.table_load_configs)
        if not approved or approved.status != SetStatus.APPROVED or approved.project_id != manifest.project_id:
            blocking.append({
                "severity": "error", "code": "MAPPING_NOT_APPROVED", "fields": [],
                "message": "The approved mapping for this run is unavailable.", "hint": "Approve the mapping and create a new run.",
            })
        systems = {}
        config_valid = not blocking
        for role, system_id in (("Source", manifest.source_system_id), ("Destination", manifest.target_system_id)):
            system = store.get_system(tenant_id, system_id) if system_id else None
            systems[role] = system
            if not config_valid:
                continue
            try:
                connector = self._resolve_connector_for_system(tenant_id, system) if system else None
                health = connector.test_connection() if connector else {}
                reachable = health.get("status") == "SUCCESS"
            except Exception:
                reachable = False
            if not reachable:
                blocking.append({
                    "severity": "error", "code": f"{role.upper()}_CONNECTION_UNAVAILABLE", "fields": [],
                    "message": f"{role} connection could not be verified.",
                    "hint": f"Open the {role.lower()} connector, check its credentials and connectivity, and rerun preflight.",
                })
            else:
                try:
                    catalog = getattr(connector, "schema_catalog", None)
                    list_schema = getattr(connector, "schema_tables", connector.list_tables)
                    tables = catalog()[0] if callable(catalog) else list_schema()
                    names = {table["name"] for table in tables}
                except Exception:
                    names = None
                    blocking.append({
                        "severity": "error", "code": f"{role.upper()}_SCHEMA_UNAVAILABLE", "fields": [],
                        "message": f"{role} table metadata could not be verified.",
                        "hint": f"Check schema visibility and metadata permissions on the {role.lower()} connector.",
                    })
                if names is not None:
                    for cfg in manifest.table_load_configs:
                        name = cfg.source_table if role == "Source" else cfg.target_table
                        local_name = name.rsplit(".", 1)[-1]
                        if name not in names and (role != "Source" or local_name not in names):
                            blocking.append({
                                "severity": "error", "code": f"{role.upper()}_TABLE_NOT_FOUND", "table": cfg.target_table, "fields": [],
                                "message": f"{role} table {name} is missing or hidden from this connector.",
                                "hint": "Check the table, schema, and connector permissions, or exclude this mapping pair.",
                            })
            if role == "Destination" and reachable and not isinstance(connector, MemoryConnector):
                for cfg in manifest.table_load_configs:
                    if cfg.load_mode == LoadMode.REPLACE:
                        blocking.append({
                            "severity": "error", "code": "REPLACE_UNSUPPORTED", "table": cfg.target_table, "fields": [],
                            "message": f"Replace is unavailable for {cfg.target_table} because the destination has no supported recovery checkpoint.",
                            "hint": "Choose Append or Upsert for this table.",
                        })
            if role == "Destination" and reachable:
                alternate = [cfg for cfg in manifest.table_load_configs if cfg.upsert_key_columns]
                rest = isinstance(connector, SupabaseConnector) and not connector.use_postgres_wire
                groups, _ = self._destination_key_groups(tenant_id, manifest.project_id, system_id, connector, []) if alternate and rest else ({}, {})
                for cfg in alternate:
                    known = any(set(key) == set(cfg.upsert_key_columns) for key in groups.get(cfg.target_table, ()))
                    if not rest or not known:
                        blocking.append({
                            "severity": "error", "code": "UPSERT_KEY_UNVERIFIED", "table": cfg.target_table,
                            "fields": cfg.upsert_key_columns,
                            "message": f"Cannot verify the alternate Upsert match key for {cfg.target_table}.",
                            "hint": "Use Supabase REST with a unique key discovered from PostgreSQL metadata or a recorded unique-constraint error. Otherwise use Append.",
                        })
        report = None
        if not blocking:
            try:
                report = self.preview_destination_conflicts(
                    tenant_id, approved, systems["Destination"], manifest.table_load_configs, blocking,
                )
            except Exception:
                blocking.append({
                    "severity": "error", "code": "DESTINATION_KEY_CHECK_UNAVAILABLE", "fields": [],
                    "message": "The destination key screening could not finish.",
                    "hint": "Check the connections and read permissions, then rerun preflight.",
                })
        if findings is not None:
            findings.extend(blocking)
        else:
            failure = next((issue for issue in blocking if issue["severity"] == "error"), None)
            if failure:
                raise PlatformException(
                    code=failure["code"], message=failure["message"], remediation_hint=failure.get("hint"),
                    details={"findings": blocking}, status_code=422,
                )
        return report

    def _destination_key_groups(self, tenant_id, project_id, target_id, connector, configs):
        groups = observed_unique_columns(store.list_migration_runs(tenant_id, project_id=project_id), target_id)
        catalog = getattr(connector, "schema_catalog", None)
        native = getattr(connector, "schema_constraints", None)
        tables = []
        try:
            if callable(catalog):
                tables, constraints = catalog()
            elif callable(native):
                constraints = native()
                tables = connector.list_tables()
            else:
                constraints = []
        except Exception:
            constraints = []
        defaults = {}
        for table in tables:
            values = {}
            for column in table.get("columns", []):
                default = column.get("default")
                if constraints is None and isinstance(default, (str, int, float, bool)):
                    values[column["name"]] = default
                elif isinstance(default, str):
                    literal = re.fullmatch(r"'((?:[^']|'')*)'(?:::[\w .\[\]]+)?", default)
                    if literal:
                        values[column["name"]] = literal[1].replace("''", "'")
                    elif re.fullmatch(r"-?\d+(?:\.\d+)?", default):
                        values[column["name"]] = default
            if values:
                defaults[table["name"]] = values
        for constraint in constraints or []:
            if constraint["kind"] in {"PRIMARY KEY", "UNIQUE"} and constraint["columns"]:
                groups.setdefault(constraint["table_name"], set()).add(tuple(constraint["columns"]))
        for cfg in configs:
            if cfg.primary_key_columns:
                groups.setdefault(cfg.target_table, set()).add(tuple(cfg.primary_key_columns))
            if cfg.additional_unique_columns:
                groups.setdefault(cfg.target_table, set()).add(tuple(cfg.additional_unique_columns))
        return groups, defaults

    @staticmethod
    def _append_key_conflict(connector, cfg, records, groups, defaults, deadline=None):
        for fields in sorted(groups):
            if set(fields) & set(cfg.generated_integer_keys):
                continue
            keys = [tuple(record.get(field, defaults.get(field)) for field in fields) for record in records]
            keys = [key for key in keys if all(value is not None for value in key)]
            if keys:
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError("Destination check budget exhausted")
                if connector.has_matching_keys(cfg.target_table, fields, keys):
                    return fields
        return ()

    def preview_destination_conflicts(self, tenant_id, mapping, target, configs, findings):
        candidates = [cfg for cfg in configs if cfg.load_mode == LoadMode.APPEND]
        checked = 0
        source = store.get_system(tenant_id, mapping.source_system_id) if mapping.source_system_id else None
        if not source or not target or not candidates:
            return {"checked_tables": 0, "append_tables": len(candidates), "sample_limit": 20}
        connector = self._resolve_connector_for_system(tenant_id, target)
        if not callable(getattr(connector, "has_matching_keys", None)):
            return {"checked_tables": 0, "append_tables": len(candidates), "sample_limit": 20}
        src_conn = self._resolve_connector_for_system(tenant_id, source)
        groups, defaults = self._destination_key_groups(tenant_id, mapping.project_id, target.system_id, connector, candidates)
        pairs = {(pair.source_table, pair.target_table): pair for pair in mapping.pairs}
        # Prioritize known secondary constraints, then bound both the source reads and destination probes.
        candidates.sort(key=lambda cfg: not any(tuple(cfg.primary_key_columns) != key for key in groups.get(cfg.target_table, ())))
        deadline = time.monotonic() + 12
        for cfg in candidates[:8]:
            if time.monotonic() >= deadline:
                break
            rule = self._build_rule_package_from_pair(pairs[(cfg.source_table, cfg.target_table)])
            rule.compiled_plan["masking_columns"] = cfg.masking_columns
            table_defaults = defaults.get(cfg.target_table, {})
            keys = {key for key in groups.get(cfg.target_table, ())
                    if set(key) <= (rule.compiled_plan["transforms"].keys() | table_defaults.keys())
                    and not set(key) & set(cfg.generated_integer_keys)}
            if not keys:
                continue
            try:
                rows = list(islice(src_conn.read_table(cfg.source_table, limit=20), 20))
                transformed = transform_worker.execute_partition(
                    tenant_id, "", "destination-preflight", rows, rule, "", record_lineage=False,
                )["transformed_records"]
                conflict = self._append_key_conflict(connector, cfg, transformed, keys, table_defaults, deadline)
            except Exception:
                findings.append({
                    "severity": "error", "code": "DESTINATION_KEY_CHECK_UNAVAILABLE",
                    "table": cfg.target_table, "fields": [],
                    "message": f"Could not verify existing destination keys for {cfg.target_table}.",
                    "hint": "Check source and target read permissions. Supabase row-level security can hide rows from a REST key.",
                })
                continue
            checked += 1
            if conflict:
                hint = (
                    "Exclude this table if it is already loaded, or use an empty destination. "
                    "If the rows should update existing records, revise the mapping to match a destination unique key "
                    "and verify that the chosen load mode uses it."
                )
                findings.append({
                    "severity": "error", "code": "DESTINATION_APPEND_CONFLICT", "table": cfg.target_table,
                    "fields": list(conflict), "message": f"Append would collide with an existing {cfg.target_table} key.",
                    "hint": hint,
                })
        return {"checked_tables": checked, "append_tables": len(candidates), "sample_limit": 20}

    def _dependency_plan(self, tenant_id, manifest, approved, connector, findings=None):
        references = observed_references(
            store.list_migration_runs(tenant_id, project_id=manifest.project_id), manifest.target_system_id,
        ) if manifest.target_system_id else {}
        parents = {cfg.target_table: set(cfg.depends_on) for cfg in manifest.table_load_configs}
        if approved:
            selected_pairs = {(cfg.source_table, cfg.target_table) for cfg in manifest.table_load_configs}
            for pair in approved.pairs:
                if (pair.source_table, pair.target_table) in selected_pairs:
                    parents[pair.target_table].update(pair.depends_on)
        for table, relations in references.items():
            parents.setdefault(table, set()).update(parent for parent, _ in relations)
        discover = getattr(connector, "migration_foreign_keys", None)
        hints = getattr(connector, "migration_dependency_hints", None)
        catalog = getattr(connector, "schema_constraints", None)
        foreign_keys = {}
        selected = {cfg.target_table for cfg in manifest.table_load_configs}
        try:
            for relation in discover() if callable(discover) else []:
                foreign_keys.setdefault(relation["child"], []).append(relation)
                if relation["parent_schema"] == getattr(connector, "schema", relation["parent_schema"]):
                    parents.setdefault(relation["child"], set()).add(relation["parent"])
                else:
                    parents.setdefault(relation["child"], set()).add(f"{relation['parent_schema']}.{relation['parent']}")
            complete = callable(discover) or isinstance(connector, MemoryConnector)
            if callable(hints):
                edges, complete = hints()
                for child, parent in edges:
                    parents.setdefault(child, set()).add(parent)
            elif not complete and callable(catalog):
                for constraint in catalog() or []:
                    if constraint["kind"] != "FOREIGN KEY":
                        continue
                    child = constraint["table_name"]
                    parent = constraint["referenced_table"]
                    namespace = constraint.get("table_schema")
                    target_namespace = constraint.get("referenced_schema")
                    if namespace and f"{namespace}.{child}" in selected:
                        child = f"{namespace}.{child}"
                    if target_namespace and (target_namespace != namespace or f"{target_namespace}.{parent}" in selected):
                        parent = f"{target_namespace}.{parent}"
                    parents.setdefault(child, set()).add(parent)
                complete = True
        except Exception as exc:
            raise PlatformException(
                code="MIGRATION_DEPENDENCY_DISCOVERY_FAILED",
                message="The destination's foreign-key metadata could not be read.",
                remediation_hint="Check the destination connection and its catalog permissions, then retry preflight.",
                status_code=422,
            ) from exc
        if findings is not None and not complete:
            findings.append({
                "severity": "warning", "code": "PARTIAL_DEPENDENCY_COVERAGE", "fields": [],
                "message": "The destination does not expose its full foreign-key catalog. Order was checked against available metadata and declared dependencies.",
                "hint": "For Supabase, add a PostgreSQL connection string to check composite foreign keys.",
            })
        return ordered_tables(manifest.table_load_configs, parents, manifest.table_order), parents, foreign_keys

    def _check_parent_keys(self, connector, table, records, references):
        for relation in references:
            if relation["parent"] == table and relation["parent_schema"] == getattr(connector, "schema", relation["parent_schema"]):
                continue  # Same-table rows can satisfy one another in the database statement.
            fields = relation["child_fields"]
            keys = set()
            for record in records:
                key = tuple(record.get(field) for field in fields)
                if all(value is not None for value in key):
                    keys.add(key)
                elif relation["match_type"] == "f" and any(value is not None for value in key):
                    raise RuntimeError(f"{table} has an incomplete foreign key ({', '.join(fields)}). Map all key fields or leave all of them empty.")
            if keys and connector.missing_parent_keys(relation, list(keys)):
                raise RuntimeError(
                    f"{table} was held before writing: parent {relation['parent_schema']}.{relation['parent']} is missing keys "
                    f"for ({', '.join(fields)}). Load the parent first and verify the child and parent key mappings."
                )


    def _load_staged_rows(
        self,
        tenant_id: str,
        run: MigrationRun,
        manifest: MigrationManifest,
    ) -> None:
        run.phase = MigrationPhase.LOAD
        run.state = "LOADING"
        self._persist_run(tenant_id, run)

        if not hasattr(store, "_migration_conn_cache"):
            store._migration_conn_cache = {}
        store._migration_conn_cache.setdefault(run.run_id, {})

        cache = store._migration_conn_cache[run.run_id]
        tgt_conn = cache.get("tgt")
        spool = cache.get("spool", {})

        if not tgt_conn:
            tgt_sys = store.get_system(tenant_id, manifest.target_system_id)
            if not tgt_sys:
                raise RuntimeError("Target system disappeared mid-run")
            tgt_conn = self._resolve_connector_for_system(tenant_id, tgt_sys)
            store._migration_conn_cache[run.run_id]["tgt"] = tgt_conn

        if any(config.load_mode == LoadMode.REPLACE for config in manifest.table_load_configs):
            if not isinstance(tgt_conn, MemoryConnector):
                raise RuntimeError("The target connector has no verified recovery checkpoint for replacement.")
            tgt_conn.begin_snapshot(run.run_id)

        BATCH_SIZE = manifest.batch_size or max(1, int(os.getenv("MIGRATION_BATCH_SIZE", str(DEFAULT_BATCH_SIZE))))
        spool_dir = cache.get("spool_dir") or os.path.join(
            os.getenv("MIGRATION_SPOOL_DIR", "/tmp/migration_spool"),
            run.run_id,
        )

        for cfg in manifest.table_load_configs:
            staged_path = spool.get(cfg.target_table) or _spool_file_for(spool_dir, cfg)
            if not os.path.isfile(staged_path):
                raise RuntimeError(f"Staged rows for {cfg.target_table} are unavailable. The service may have restarted. Retry the migration to stage the rows again.")

        approved = pair_mapping_service.get_approved_mapping(tenant_id, manifest.pair_mapping_set_id, manifest.mapping_content_hash)
        ordered, parents, references = self._dependency_plan(tenant_id, manifest, approved, tgt_conn)
        approved_pairs = {(pair.source_table, pair.target_table): pair for pair in approved.pairs} if approved else {}
        run.load_started_at = time.time()
        self._persist_run(tenant_id, run)
        failed_tables = set()
        for cfg in ordered:
            pair = approved_pairs.get((cfg.source_table, cfg.target_table))
            identity_context = _identity_write_context(cfg, pair)
            if identity_context["generated_integer_keys"] != cfg.generated_integer_keys:
                cfg = cfg.model_copy(update={"generated_integer_keys": identity_context["generated_integer_keys"]})
            self._wait_at_staging_boundary(run)
            spool_path = spool.get(cfg.target_table) or _spool_file_for(spool_dir, cfg)
            status = next((table for table in run.table_statuses
                           if (table.source_table, table.target_table) == (cfg.source_table, cfg.target_table)), None)
            loaded_before, failed_before = run.rows_loaded, run.rows_failed
            blocked = parents.get(cfg.target_table, set()) & failed_tables
            if blocked:
                message = f"{cfg.target_table} was held because parent tables failed: {', '.join(sorted(blocked))}. Resolve those errors and load the parent rows before retrying."
                self._record_error(run, cfg.source_table, cfg.target_table, message)
                self._log_run(run, message, table=cfg.target_table, level="ERROR")
                run.rows_failed += status.rows_validated if status and status.rows_validated else 1
                failed_tables.add(cfg.target_table)
                if status:
                    status.state = "FAILED"
                    status.error = message
                    status.rows_failed = status.rows_validated or 1
                self._persist_run(tenant_id, run)
                continue
            if status:
                status.state = "LOADING"
                status.batch_size = BATCH_SIZE
            self._log_run(run, f"Preparing {cfg.load_mode.value.lower()} into the destination.", table=cfg.target_table)
            self._persist_run(tenant_id, run)

            try:
                if references.get(cfg.target_table):
                    with open(spool_path, encoding="utf-8") as staged:
                        rows = (json.loads(line) for line in staged if line.strip())
                        while batch := list(islice(rows, BATCH_SIZE)):
                            self._wait_at_staging_boundary(run)
                            self._check_parent_keys(tgt_conn, cfg.target_table, batch, references[cfg.target_table])
            except RuntimeError as exc:
                message = str(exc)
                self._record_error(run, cfg.source_table, cfg.target_table, message)
                self._log_run(run, message, table=cfg.target_table, level="ERROR")
                run.rows_failed += status.rows_validated if status and status.rows_validated else 1
                failed_tables.add(cfg.target_table)
                if status:
                    status.state = "FAILED"
                    status.error = message
                    status.rows_failed = status.rows_validated or 1
                self._persist_run(tenant_id, run)
                continue

            if references.get(cfg.target_table):
                self._log_run(run, "Foreign-key checks passed for staged rows. Starting destination writes.", table=cfg.target_table)
                self._persist_run(tenant_id, run)

            if cfg.load_mode == LoadMode.REPLACE and hasattr(tgt_conn, "_tables"):
                tgt_conn._tables[cfg.target_table] = []

            idem_key = f"{run.run_id}:{cfg.target_table}"
            batch_index = 0
            batch: List[Dict[str, Any]] = []
            with open(spool_path, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if not line:
                        continue
                    batch.append(json.loads(line))
                    if len(batch) >= BATCH_SIZE:
                        self._wait_at_staging_boundary(run)
                        if status and not status.write_started_at:
                            status.write_started_at = time.time()
                        self._write_batch(
                            tgt_conn=tgt_conn,
                            config=cfg,
                            acknowledgement_path=spool_path + ".keys" if cfg.generated_integer_keys else None,
                            source_table=cfg.source_table,
                            target_table=cfg.target_table,
                            records=batch,
                            idem_key=f"{idem_key}:{batch_index}",
                            run=run,
                            load_mode=LoadMode.APPEND if cfg.load_mode == LoadMode.REPLACE and batch_index else cfg.load_mode,
                        )
                        batch_index += 1
                        batch = []
                        if status:
                            status.rows_loaded = run.rows_loaded - loaded_before
                            status.rows_failed = run.rows_failed - failed_before
                        self._persist_run(tenant_id, run)

                if batch:
                    self._wait_at_staging_boundary(run)
                    if status and not status.write_started_at:
                        status.write_started_at = time.time()
                    self._write_batch(
                        tgt_conn=tgt_conn,
                        config=cfg,
                        acknowledgement_path=spool_path + ".keys" if cfg.generated_integer_keys else None,
                        source_table=cfg.source_table,
                        target_table=cfg.target_table,
                        records=batch,
                        idem_key=f"{idem_key}:{batch_index}",
                        run=run,
                        load_mode=LoadMode.APPEND if cfg.load_mode == LoadMode.REPLACE and batch_index else cfg.load_mode,
                    )
            if status:
                status.rows_loaded = run.rows_loaded - loaded_before
                status.rows_failed = run.rows_failed - failed_before
                status.state = "FAILED" if status.rows_failed else "COMPLETED"
                status.completed_at = time.time()
                if status.started_at:
                    status.duration_ms = (status.completed_at - status.started_at) * 1000
            if run.rows_failed == failed_before:
                run.tables_completed += 1
            else:
                failed_tables.add(cfg.target_table)
            self._persist_run(tenant_id, run)

        self._wait_at_staging_boundary(run)
        if run.rows_loaded == 0 and run.rows_failed > 0:
            run.state = "FAILED"
            run.phase = MigrationPhase.LOAD
            if not run.error:
                detail = run.warnings[0] if run.warnings else "Check database constraints and schema."
                run.error = f"Target database rejected all writes ({run.rows_failed} rows failed): {detail}"

        self._persist_run(tenant_id, run)

    def _write_batch(
        self,
        tgt_conn: Any,
        source_table: str,
        target_table: str,
        records: List[Dict[str, Any]],
        idem_key: str,
        run: MigrationRun,
        load_mode: LoadMode,
        config: TableLoadConfig,
        acknowledgement_path: str | None,
    ) -> None:
        if not records:
            return
        try:
            res = load_worker.execute_load(
                target_connector=tgt_conn,
                target_dataset_name=target_table,
                records=records,
                idempotency_key=idem_key,
                mode=load_mode.value.lower(),
                identity_context=_identity_write_context(config),
                batch_size=len(records) if load_mode == LoadMode.REPLACE else 500,
            )
            if acknowledgement_path and res.acknowledged_keys:
                with closing(sqlite3.connect(acknowledgement_path)) as keys, keys:
                    keys.execute("CREATE TABLE IF NOT EXISTS acknowledged_keys (value TEXT PRIMARY KEY)")
                    keys.execute("CREATE TABLE IF NOT EXISTS generated_columns (name TEXT PRIMARY KEY)")
                    keys.executemany("INSERT OR IGNORE INTO acknowledged_keys VALUES (?)",
                                     ((key,) for row in res.acknowledged_keys
                                      if (key := _row_key(row, config.primary_key_columns)) is not None))
                    keys.executemany("INSERT OR IGNORE INTO generated_columns VALUES (?)",
                                     ((name,) for name in res.database_generated_columns))
            run.rows_loaded += res.accepted_records
            run.rows_failed += res.rejected_records
            self._log_run(run, f"Target acknowledged {res.accepted_records:,} rows, rejected {res.rejected_records:,}",
                          table=target_table, level="ERROR" if res.rejected_records else "INFO")
            if res.database_generated_columns:
                self._log_run(run, f"Supabase assigned identity values for {', '.join(res.database_generated_columns)}.",
                              table=target_table)
            if res.rejection_reasons:
                for idx_rj, rj in enumerate(res.rejection_reasons):
                    msg = f"[{target_table}] {rj}"
                    if msg not in run.warnings:
                        run.warnings.append(msg)
                    self._record_error(
                        run=run,
                        source_table=source_table,
                        target_table=target_table,
                        message=rj,
                        row_index=idx_rj + 1,
                        raw_payload=records[idx_rj] if idx_rj < len(records) else None,
                    )
                if not run.error and res.accepted_records == 0:
                    reason = res.rejection_reasons[0]
                    reference = foreign_key_reference(reason)
                    if reference:
                        parent, fields = reference
                        run.error = (
                            f"{target_table} was rejected because {parent} is missing a key required by "
                            f"({', '.join(fields)}). Load or fix the parent keys, then review a retry of the rejected tables."
                        )
                    else:
                        run.error = f"Database write failed for {target_table}: {reason}"
        except Exception as e:  # noqa: BLE001
            run.rows_failed += len(records)
            self._log_run(run, f"Target write failed for {len(records):,} rows", table=target_table, level="ERROR")
            err_msg = f"Database write failed for {target_table}: {e}"
            if err_msg not in run.warnings:
                run.warnings.append(err_msg)
            self._record_error(run, source_table, target_table, err_msg)
            if not run.error:
                run.error = err_msg

    def _cleanup_spool(self, run_id: str) -> None:
        cache = getattr(store, "_migration_conn_cache", {}).get(run_id, {})
        spool_dir = cache.get("spool_dir") or os.path.join(os.getenv("MIGRATION_SPOOL_DIR", "/tmp/migration_spool"), run_id)
        if re.fullmatch(r"run-[A-Za-z0-9-]+", run_id) and os.path.isdir(spool_dir):
            shutil.rmtree(spool_dir, ignore_errors=True)

    def _run_reconcile(
        self,
        tenant_id: str,
        run: MigrationRun,
        manifest: MigrationManifest,
    ) -> None:
        if run.state == "FAILED":
            return
        run.phase = MigrationPhase.RECONCILE
        run.state = "RECONCILING"
        self._persist_run(tenant_id, run)

        cache = getattr(store, "_migration_conn_cache", {}).get(run.run_id, {})
        tgt_conn = cache.get("tgt")
        if not tgt_conn:
            tgt_conn = self._resolve_connector_for_system(tenant_id, store.get_system(tenant_id, manifest.target_system_id))

        batch_size = manifest.batch_size or max(1, int(os.getenv("MIGRATION_BATCH_SIZE", str(DEFAULT_BATCH_SIZE))))
        spool_dir = cache.get("spool_dir") or os.path.join(os.getenv("MIGRATION_SPOOL_DIR", "/tmp/migration_spool"), run.run_id)
        for cfg in manifest.table_load_configs:
            self._log_run(run, "Comparing staged rows with destination rows.", table=cfg.target_table)
            self._persist_run(tenant_id, run)
            path = cache.get("spool", {}).get(cfg.target_table) or _spool_file_for(spool_dir, cfg)
            use_key_scope = cfg.primary_key_columns and cfg.load_mode != LoadMode.REPLACE
            key_index = closing(sqlite3.connect(path + ".keys")) if use_key_scope else nullcontext(None)
            with key_index as keys, open(path, encoding="utf-8") as spool_file:
                staged = (json.loads(line) for line in spool_file if line.strip())
                first = next(staged, None)
                generated = ()
                if keys is not None and keys.execute(
                    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'generated_columns'"
                ).fetchone():
                    generated = tuple(row[0] for row in keys.execute("SELECT name FROM generated_columns"))
                staged_rows = chain((first,), staged) if first is not None else ()
                fields = tuple(field for field in first if field not in generated) if first is not None else ()
                expected = ({field: row[field] for field in fields} for row in staged_rows)
                target = self._iter_table_rows(tgt_conn, cfg.target_table, batch_size)
                if keys is not None:
                    query = ("SELECT 1 FROM acknowledged_keys WHERE value = ?" if generated
                             else "SELECT 1 FROM staged_keys WHERE value = ?")
                    target = (row for row in target if keys.execute(query,
                              (_row_key(row, cfg.primary_key_columns),)).fetchone())
                projected = ({field: row[field] for field in fields} for row in target)
                results, _ = reconcile_worker.execute_controls(
                    tenant_id=tenant_id, run_id=run.run_id, source_records=expected, target_records=projected,
                    controls=_table_controls(cfg, generated),
                )
            for result in results:
                self._log_run(run, f"{result.control_id} {'passed' if result.passed else 'failed'}", table=cfg.target_table,
                              level="INFO" if result.passed else "ERROR")
                if not result.passed:
                    event_bus.publish(tenant_id, "migration.reconciliation.failed", {
                        "run_id": run.run_id, "control_id": result.control_id, "variance": result.variance,
                        "tolerance": result.tolerance, "evidence_ref": result.recon_result_id,
                    })

    def _complete_reconciled_run(self, tenant_id: str, run: MigrationRun) -> None:
        if run.state == "FAILED":
            return
        blocked = run.rows_failed or self._has_blocking_exceptions(tenant_id, run.run_id)
        run.state = "EXCEPTION_REVIEW" if blocked else "COMPLETED"
        run.phase = MigrationPhase.DONE
        run.completed_at = time.time()
        self._persist_run(tenant_id, run)
        event_bus.publish(tenant_id, "migration.run.reconciled", {
            "run_id": run.run_id, "project_id": run.project_id, "state": run.state,
            "rows_loaded": run.rows_loaded, "rows_failed": run.rows_failed,
        })

    def _has_blocking_exceptions(self, tenant_id: str, run_id: str) -> bool:
        exceptions = store.list_exceptions(tenant_id, run_id)
        return any(e.disposition == ExceptionDisposition.OPEN and e.severity in (RuleSeverity.ERROR, RuleSeverity.CRITICAL)
                   for e in exceptions)

    def signoff(
        self,
        tenant_id: str,
        run_id: str,
        actor: str,
        comments: str = "",
    ) -> MigrationRun:
        run = store.get_migration_run(tenant_id, run_id)
        if not run:
            raise PlatformException(code="RUN_NOT_FOUND", message="Run not found", status_code=404)
        if run.state not in ("COMPLETED", "EXCEPTION_REVIEW"):
            raise PlatformException(
                code="INVALID_STATE",
                message=f"Run is in state '{run.state}', not COMPLETED",
                category=ErrorCategory.INVALID_STATE,
                status_code=409,
            )

        results = store.list_reconciliations_for_run(tenant_id, run_id)
        if (not results or run.rows_failed or self._has_blocking_exceptions(tenant_id, run_id)
            or any(not result.passed and result.details.get("blocking", True) for result in results)):
            raise PlatformException(code="SIGNOFF_GATE_FAILED", message="Sign-off requires completed reconciliation and resolution of blocking failures.", status_code=409)

        manifest = store.get_migration_manifest(tenant_id, run.manifest_id)
        if not manifest or not manifest.manifest_hash:
            raise PlatformException(code="EVIDENCE_UNAVAILABLE", message="Sign-off requires a verifiable evidence package.", status_code=409)
        run.signed_evidence = {
            "run_id": run_id, "project_id": run.project_id, "manifest_id": run.manifest_id,
            "manifest_hash": manifest.manifest_hash, "mapping_set_id": manifest.pair_mapping_set_id,
            "ontology_version_id": manifest.ontology_version_id,
            "quality_policy_version": manifest.quality_policy_version,
            "rows_extracted": run.rows_extracted, "rows_loaded": run.rows_loaded,
            "load_approval": run.load_approval.model_dump(mode="json") if run.load_approval else None,
            "validations": [v.model_dump(mode="json", exclude={"sample_failures"})
                            for v in store.list_validations_for_run(tenant_id, run_id)],
            "reconciliations": [r.model_dump(mode="json") for r in results],
            "exceptions": [{"id": e.exception_id, "disposition": e.disposition.value, "severity": e.severity.value}
                           for e in store.list_exceptions(tenant_id, run_id)],
        }
        evidence_hash = compute_sha256(run.signed_evidence)

        run.signoff = SignoffRecord(
            actor=actor,
            comments=comments,
            evidence_hash=evidence_hash,
        )
        run.state = "SIGNED_OFF"
        run.phase = MigrationPhase.DONE
        run.completed_at = run.completed_at or time.time()
        self._persist_run(tenant_id, run)
        event_bus.publish(tenant_id, "migration.run.signed_off", {
            "run_id": run_id, "project_id": run.project_id, "evidence_hash": evidence_hash,
        })

        try:
            store.purge_transient_staging(tenant_id, run_id)
            self._cleanup_spool(run_id)
        except Exception:  # noqa: BLE001
            pass

        return run

    def _build_table_configs(
        self,
        pms: Any,
        overrides: Optional[List[Dict[str, Any]]],
        included_pair_ids: Optional[List[str]] = None,
        findings: Optional[List[Dict[str, Any]]] = None,
    ) -> List[TableLoadConfig]:
        selected = set(included_pair_ids) if included_pair_ids is not None else {pair.pair_id for pair in pms.pairs}
        if not selected or selected - {pair.pair_id for pair in pms.pairs}:
            raise PlatformException(code="INVALID_TABLE_SCOPE", message="Select table pairs from the approved mapping set.", status_code=422)
        override_map = {
            (o.get("source_table"), o.get("target_table")): o
            for o in (overrides or [])
        }
        configs: List[TableLoadConfig] = []
        for pair in pms.pairs:
            if pair.pair_id not in selected:
                continue
            key = (pair.source_table, pair.target_table)
            ovr = override_map.get(key) or {}

            col_map: Dict[str, str] = {}
            for c in pair.columns:
                if c.matched_source_column:
                    col_map[c.matched_source_column] = c.target_column

            target_dataset = store.get_dataset(pms.tenant_id, pair.target_dataset_id) if pair.target_dataset_id else None
            pk_cols = [field.name for field in target_dataset.fields if field.is_primary_key] if target_dataset else [column.target_column for column in pair.columns if column.target_primary_key]
            resolved_pk = ovr.get("primary_key_columns") if ovr.get("primary_key_columns") is not None else pk_cols
            resolved_masking = list(dict.fromkeys([
                *(c.target_column for c in pair.columns if c.transformation_rule == "mask"),
                *(ovr.get("masking_columns") or []),
            ]))
            resolved_load_mode = (ovr.get("load_mode") or "APPEND").upper()
            generated_keys = {column.target_column for column in pair.columns if column.transformation_rule == "generate_key_integer"}
            upsert_keys = list(dict.fromkeys(ovr.get("upsert_key_columns") or [])) if resolved_load_mode == "UPSERT" else []
            if upsert_keys and not generated_keys:
                raise PlatformException(
                    code="UPSERT_KEY_OVERRIDE_UNSUPPORTED", message=f"{pair.target_table} uses its destination primary key for Upsert.",
                    remediation_hint="Leave the alternate match key blank when the mapping supplies the destination primary key.",
                    status_code=422,
                )
            if generated_keys and resolved_load_mode != "APPEND" and not upsert_keys:
                raise PlatformException(
                    code="GENERATED_KEY_REQUIRES_APPEND",
                    message=f"Choose an alternate unique match key for {pair.target_table} to use Upsert with generated IDs.",
                    remediation_hint="Use Append or enter mapped columns from a destination unique constraint in Upsert match key.",
                    status_code=422,
                )
            if generated_keys - set(resolved_pk):
                raise PlatformException(code="GENERATED_KEY_VALIDATION_REQUIRED", message=f"Keep generated keys in primary-key validation for {pair.target_table}.", status_code=422)
            material_columns = {column.target_column for column in pair.columns
                                if column.matched_source_column or column.generation_keys or column.default_value not in (None, "")}
            if set(upsert_keys) - (material_columns - generated_keys) or set(upsert_keys) & set(resolved_masking):
                raise PlatformException(
                    code="INVALID_UPSERT_KEY", message=f"{pair.target_table}: Upsert needs mapped, unmasked match columns.",
                    remediation_hint="Map every column in the unique constraint, including any literal defaults. Generated IDs cannot be match columns.",
                    details={"table": pair.target_table, "fields": upsert_keys}, status_code=422,
                )
            additional_unique = list(dict.fromkeys(ovr.get("additional_unique_columns") or []))
            available_columns = {column.target_column for column in pair.columns}
            if target_dataset:
                available_columns.update(field.name for field in target_dataset.fields)
            if set(additional_unique) - (available_columns - generated_keys):
                raise PlatformException(
                    code="INVALID_ADDITIONAL_UNIQUE_KEY",
                    message=f"{pair.target_table}: an additional unique-key column is unavailable or database-generated.",
                    remediation_hint="Enter destination columns from one unique constraint. Each must have a mapped value or a literal database default.",
                    details={"table": pair.target_table, "fields": additional_unique}, status_code=422,
                )
            target_keys = set(pk_cols) | set(resolved_pk)
            unsafe_key_defaults = {column.target_column for column in pair.columns if column.target_column in target_keys and column.default_value}
            missing_keys = sorted((target_keys - material_columns) | unsafe_key_defaults)
            if missing_keys:
                message = f"{pair.target_table} is missing mappings for primary-key fields: {', '.join(missing_keys)}."
                hint = "Open Column Mapping and map the fields to unique source values or use an eligible generated key in Review and Approve. Approve the corrected mapping before migrating."
                if findings is None:
                    raise PlatformException(code="UNMAPPED_TARGET_KEY", message=message, status_code=422,
                                            details={"table": pair.target_table, "fields": missing_keys}, remediation_hint=hint)
                findings.append({"severity": "error", "code": "UNMAPPED_TARGET_KEY", "table": pair.target_table,
                                 "fields": missing_keys, "message": message, "hint": hint})
            if findings is not None:
                if not material_columns:
                    findings.append({"severity": "error", "code": "NO_MAPPED_FIELDS", "table": pair.target_table,
                                     "fields": [], "message": f"{pair.target_table} has no output fields configured.",
                                     "hint": "Map at least one field in Column Mapping or exclude this table."})
                required = sorted({field.name for field in target_dataset.fields if not field.nullable} - material_columns - set(missing_keys)) if target_dataset else []
                if required:
                    findings.append({"severity": "warning", "code": "REQUIRED_TARGET_FIELDS", "table": pair.target_table,
                                     "fields": required, "message": f"{pair.target_table} has required fields without mapped values.",
                                     "hint": "Check whether the target supplies database defaults. Otherwise map these columns or enter fallbacks."})
                if resolved_load_mode == "UPSERT" and not resolved_pk:
                    findings.append({"severity": "warning", "code": "UPSERT_WITHOUT_KEY", "table": pair.target_table,
                                     "fields": [], "message": f"{pair.target_table} has no discovered key for matching existing rows.",
                                     "hint": "Use Append if you only want inserts, or refresh target metadata and verify the primary key."})
            invalid_masks = sorted((set(resolved_masking) - material_columns) | (set(resolved_masking) & target_keys))
            if invalid_masks:
                issue = {
                    "severity": "error", "code": "INVALID_MASKING_FIELDS", "table": pair.target_table,
                    "fields": invalid_masks, "message": f"{pair.target_table} has columns that cannot be masked.",
                    "hint": "Remove unmapped and primary-key columns from Masking. If a column is masked by an approved rule, edit and reapprove its mapping.",
                }
                if findings is None:
                    raise PlatformException(
                        code=issue["code"], message=issue["message"], remediation_hint=issue["hint"],
                        details={"table": issue["table"], "fields": invalid_masks}, status_code=422,
                    )
                findings.append(issue)
            totals = ovr.get("control_total_columns")
            numeric_columns = [c.target_column for c in pair.columns if c.target_column in material_columns
                               and any(word in c.target_datatype.lower() for word in ("int", "numeric", "decimal", "money", "float", "double", "real"))]
            if totals is None:
                financial_terms = {"amount", "balance", "cost", "price", "quantity", "salary", "wages", "tax"}
                totals = [column for column in numeric_columns if financial_terms.intersection(column.lower().split("_"))]
            if set(totals) - material_columns:
                raise PlatformException(code="INVALID_CONTROL_FIELD", message="Control totals must reference mapped target columns.", status_code=422)

            configs.append(
                TableLoadConfig(
                    source_table=pair.source_table,
                    target_table=pair.target_table,
                    load_mode=LoadMode(resolved_load_mode),
                    primary_key_columns=resolved_pk,
                    additional_unique_columns=additional_unique,
                    upsert_key_columns=upsert_keys,
                    generated_integer_keys=sorted(generated_keys),
                    depends_on=pair.depends_on,
                    control_total_columns=list(dict.fromkeys(totals)),
                    numeric_columns=numeric_columns,
                    requires_masking=bool(pair.requires_masking or resolved_masking),
                    masking_columns=resolved_masking,
                    include_column_map=col_map,
                )
            )
        masking_findings = self._masking_findings(configs)
        if findings is not None:
            findings.extend(masking_findings)
        elif masking_findings:
            issue = masking_findings[0]
            raise PlatformException(
                code=issue["code"], message=issue["message"], remediation_hint=issue["hint"],
                details={"table": issue["table"]}, status_code=422,
            )
        if len({config.target_table for config in configs}) != len(configs):
            raise PlatformException(code="DUPLICATE_TARGET_TABLE", message="Choose one source table for each target table in this run.", status_code=422)
        if findings is not None:
            selected_targets = {cfg.target_table for cfg in configs}
            for cfg in configs:
                outside = sorted(set(cfg.depends_on) - selected_targets - {cfg.target_table})
                if outside:
                    findings.append({
                        "severity": "warning", "code": "PARENTS_OUTSIDE_SCOPE", "table": cfg.target_table,
                        "fields": [], "message": f"{cfg.target_table} depends on tables outside this run: {', '.join(outside)}.",
                        "hint": "Include those tables in the run, or verify the required parent keys already exist in the destination.",
                    })
        return ordered_tables(configs, {cfg.target_table: cfg.depends_on for cfg in configs})

    def _build_rule_package_from_pair(self, pair: Any) -> RulePackageVersion:
        transforms: Dict[str, Dict[str, Any]] = {}
        for c in (getattr(pair, "columns", None) or []):
            is_dict = isinstance(c, dict)
            src_col = (
                c.get("matched_source_column") or c.get("source_column") or c.get("source_col")
                if is_dict
                else (
                    getattr(c, "matched_source_column", None)
                    or getattr(c, "source_column", None)
                    or getattr(c, "source_col", None)
                )
            )
            tgt_col = (
                c.get("target_column") or c.get("target_col")
                if is_dict
                else (getattr(c, "target_column", None) or getattr(c, "target_col", None))
            )
            default_value = c.get("default_value") if is_dict else getattr(c, "default_value", None)
            additional_sources = c.get("additional_source_columns", []) if is_dict else getattr(c, "additional_source_columns", [])
            expression = c.get("transformation_expression") if is_dict else getattr(c, "transformation_expression", None)
            generation_keys = c.get("generation_keys", []) if is_dict else getattr(c, "generation_keys", [])
            if not tgt_col or (not src_col and not generation_keys and default_value in (None, "")):
                continue

            transforms[tgt_col] = {
                "op": (c.get("transformation_rule") if is_dict else getattr(c, "transformation_rule", None)) or "direct_cast",
                "source_cols": generation_keys or ([src_col, *additional_sources] if src_col else []),
                "generation_namespace": [getattr(pair, "source_dataset_id", ""), getattr(pair, "target_dataset_id", ""), tgt_col],
                "default": default_value,
                "target_type": (c.get("target_datatype") if is_dict else getattr(c, "target_datatype", None)) or "string",
                "custom_expression": expression,
            }

        if not transforms:
            for mc in (getattr(pair, "matched_columns", None) or []):
                src_c = (
                    mc.get("source_col") or mc.get("source_column")
                    if isinstance(mc, dict)
                    else (getattr(mc, "source_col", None) or getattr(mc, "source_column", None))
                )
                tgt_c = (
                    mc.get("target_col") or mc.get("target_column")
                    if isinstance(mc, dict)
                    else (getattr(mc, "target_col", None) or getattr(mc, "target_column", None))
                )
                if src_c and tgt_c:
                    transforms[tgt_c] = {
                        "op": "direct_cast",
                        "source_cols": [src_c],
                        "default": None,
                        "target_type": "string",
                    }

        return RulePackageVersion(
            project_id=pair.target_table,
            semantic_version="1.0.0",
            status=ArtifactStatus.APPROVED,
            compiled_plan={
                "source_dataset_id": getattr(pair, "source_dataset_id", ""),
                "target_dataset_id": getattr(pair, "target_dataset_id", ""),
                "transforms": transforms,
            },
            validations=[],
            reconciliations=[],
        )

    def _build_validations_from_pair(self, pair: Any) -> List[Dict[str, Any]]:
        rules: List[Dict[str, Any]] = []
        required_cols = [
            c.target_column
            for c in pair.columns
            if not c.target_nullable
        ]
        if required_cols:
            rules.append(
                {
                    "rule_id": "VAL-NOT-NULL",
                    "level": "Schema",
                    "severity": "ERROR",
                    "check": "not_null",
                    "target_fields": required_cols,
                }
            )
        email_cols = [
            c.target_column
            for c in pair.columns
            if "email" in c.target_column.lower() and c.matched_source_column
        ]
        if email_cols:
            rules.append(
                {
                    "rule_id": "VAL-EMAIL",
                    "level": "Record",
                    "severity": "WARNING",
                    "check": "email_format",
                    "target_fields": email_cols,
                }
            )
        return rules


migration_service = MigrationService()
