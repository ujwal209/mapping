from types import SimpleNamespace
from decimal import Decimal

import pytest


def test_preflight_names_missing_target_key(monkeypatch):
    from types import SimpleNamespace
    from app.models.pair_mapping import ColumnRule, PairBlock, PairMappingSet
    from app.services import migration_service as migration
    from app.core.errors import PlatformException

    pair = PairBlock(pair_id="pair", source_table="source", target_table="mara", target_dataset_id="target",
                     columns=[ColumnRule(target_column="description", matched_source_column="description")])
    mapping = PairMappingSet(pairs=[pair])
    monkeypatch.setattr(migration.store, "get_dataset", lambda *_: SimpleNamespace(fields=[
        SimpleNamespace(name="id", is_primary_key=True, nullable=False),
    ]))
    findings = []
    migration.migration_service._build_table_configs(mapping, None, ["pair"], findings=findings)
    assert findings[0]["fields"] == ["id"] and findings[0]["severity"] == "error"
    with pytest.raises(PlatformException, match="mara is missing mappings for primary-key fields: id"):
        migration.migration_service._build_table_configs(mapping, None, ["pair"])

from app.core.errors import PlatformException
from app.models.migration import MigrationManifest, MigrationRun, TableLoadConfig
from app.models.pair_mapping import ColumnRule, PairBlock, PairMappingSet, SetStatus
from app.sdk.connectors.memory_connector import MemoryConnector
from app.services import migration_service as migration


def test_masking_preflight_and_draft_start_block_before_worker(monkeypatch):
    service = migration.MigrationService()
    pair = PairBlock(pair_id="vendor", source_table="vendors", target_table="lfa1", requires_masking=True, columns=[
        ColumnRule(target_column="contact_email", matched_source_column="email"),
    ])
    mapping = PairMappingSet(project_id="project", status=SetStatus.APPROVED, pairs=[pair])
    findings = []
    configs = service._build_table_configs(mapping, None, findings=findings)
    assert any(issue["code"] == "MASKING_COLUMNS_REQUIRED" and issue["table"] == "lfa1" for issue in findings)
    with pytest.raises(PlatformException, match="lfa1 requires masking"):
        service._build_table_configs(mapping, None)
    fixed = service._build_table_configs(mapping, [{
        "source_table": "vendors", "target_table": "lfa1", "masking_columns": ["contact_email"],
    }])
    assert fixed[0].masking_columns == ["contact_email"]

    manifest = MigrationManifest(project_id="project", table_load_configs=configs)
    draft = MigrationRun(state="DRAFT", manifest_id=manifest.manifest_id)
    monkeypatch.setattr(migration.store, "get_migration_run", lambda *_: draft)
    monkeypatch.setattr(migration.store, "get_migration_manifest", lambda *_: manifest)
    monkeypatch.setattr(migration.pair_mapping_service, "get_approved_mapping", lambda *_: mapping)
    monkeypatch.setattr(service, "_start_worker", lambda *_: pytest.fail("The worker must not start"))
    with pytest.raises(PlatformException, match="lfa1 requires masking"):
        service.start_draft_or_run("tenant", draft.run_id)
    assert draft.state == "DRAFT"


def test_preflight_keeps_dependency_order_when_masking_blocks_start(monkeypatch):
    from app.api.routers import migrations

    mapping = PairMappingSet(project_id="project", status=SetStatus.APPROVED)
    configs = [
        TableLoadConfig(source_table="child", target_table="child", depends_on=["parent"], requires_masking=True),
        TableLoadConfig(source_table="parent", target_table="parent"),
    ]
    monkeypatch.setattr(migrations.project_service, "require_workspace", lambda *_: None)
    monkeypatch.setattr(migrations.pair_mapping_service, "get_set", lambda *_: mapping)
    monkeypatch.setattr(migrations.migration_service, "_build_table_configs", lambda *_, **__: configs)
    req = migrations.CreateRunRequest(project_id="project", pair_mapping_set_id=mapping.set_id)
    auth = SimpleNamespace(tenant_id="tenant", user_id="user", email=None)
    response = migrations.preview_migration_preflight(req, auth)
    assert not response["ready"]
    assert response["findings"][0]["code"] == "MASKING_COLUMNS_REQUIRED"
    assert response["load_order"] == [{"table": "parent", "parents": []}, {"table": "child", "parents": ["parent"]}]


@pytest.mark.parametrize("mode", ["STANDARD", "REHEARSAL", "DUPLICATE", "SUPABASE_IDENTITY"])
def test_full_migration_stages_all_batches_and_records_evidence(monkeypatch, tmp_path, mode):
    rows = [{"id": i, "first": f"First{i}", "last": "Example", "amount": i * 10} for i in range(1, 8)]
    if mode == "DUPLICATE":
        rows[-1]["id"] = rows[0]["id"]
    source = MemoryConnector({"tables": {"source": rows}})
    baseline = [{"id": 100, "full_name": "Existing", "status": "ACTIVE", "amount": 0}]
    target = MemoryConnector({"tables": {"target": baseline.copy()}})
    identity_calls = []
    if mode == "SUPABASE_IDENTITY":
        import httpx
        from app.sdk.connectors.supabase_connector import SupabaseConnector

        existing = baseline.copy()
        transport_client = httpx.Client
        identity = SupabaseConnector({"url": "https://synthetic.invalid", "api_key": "test-key"})

        def write(request):
            import json

            payload = json.loads(request.content)
            identity_calls.append(payload)
            if any("id" in row for row in payload):
                return httpx.Response(400, json={
                    "code": "428C9", "details": 'Column "id" is an identity column defined as GENERATED ALWAYS.',
                    "message": 'cannot insert a non-DEFAULT value into column "id"',
                })
            assert "missing=default" in request.headers["Prefer"]
            inserted = [{**row, "id": 1000 + len(existing) + index} for index, row in enumerate(payload)]
            existing.extend(inserted)
            return httpx.Response(201, json=inserted)

        monkeypatch.setattr(httpx, "Client", lambda **kwargs: transport_client(transport=httpx.MockTransport(write)))
        monkeypatch.setattr(target, "write_batch", identity.write_batch)
        target._tables["target"] = existing
    pair = PairBlock(pair_id="pair", source_table="source", target_table="target", columns=[
        ColumnRule(target_column="id", matched_source_column="id", target_nullable=False, target_datatype="int"),
        ColumnRule(target_column="full_name", matched_source_column="first", additional_source_columns=["last"], transformation_rule="concat"),
        ColumnRule(target_column="status", default_value="ACTIVE", target_nullable=False),
        ColumnRule(target_column="amount", matched_source_column="amount", target_datatype="int"),
    ])
    if mode == "SUPABASE_IDENTITY":
        key = pair.columns[0]
        key.matched_source_column = None
        key.transformation_rule = "generate_key_integer"
        key.generation_keys = ["id"]
        key.target_primary_key = True
    pms = PairMappingSet(project_id="project", status=SetStatus.APPROVED, content_hash="mapping-hash", pairs=[pair])
    manifest = MigrationManifest(project_id="project", pair_mapping_set_id=pms.set_id, mapping_content_hash=pms.content_hash,
                                 manifest_hash="manifest-hash", source_system_id="source", target_system_id="target",
                                 review_mode="STANDARD" if mode in {"DUPLICATE", "SUPABASE_IDENTITY"} else mode,
                                 table_load_configs=[TableLoadConfig(source_table="source", target_table="target", control_total_columns=["amount"], primary_key_columns=["id"],
                                                                     load_mode="APPEND" if mode == "SUPABASE_IDENTITY" else "UPSERT")])
    run = MigrationRun(project_id="project", manifest_id=manifest.manifest_id)
    service = migration.MigrationService()
    validations, reconciliations, exceptions = [], [], []

    monkeypatch.setenv("MIGRATION_BATCH_SIZE", "3")
    monkeypatch.setenv("MIGRATION_SPOOL_DIR", str(tmp_path))
    monkeypatch.setattr(service, "_persist_run", lambda *_: None)
    monkeypatch.setattr(service, "_run_preflight", lambda *_: None)
    monkeypatch.setattr(service, "_resolve_connector_for_system", lambda _, sys: {"source": source, "target": target}[sys.name])
    monkeypatch.setattr(migration.pair_mapping_service, "get_set", lambda *_: pms)
    monkeypatch.setattr(migration.store, "_migration_conn_cache", {}, raising=False)
    monkeypatch.setattr(migration.store, "list_migration_runs", lambda *_, **__: [])
    monkeypatch.setattr(migration.store, "get_migration_run", lambda *_: run)
    monkeypatch.setattr(migration.store, "get_migration_manifest", lambda *_: manifest)
    monkeypatch.setattr(migration.store, "get_system", lambda _, name: SimpleNamespace(name=name))
    monkeypatch.setattr(migration.store, "record_lineage", lambda **_: None)
    monkeypatch.setattr(migration.store, "add_validation_result", lambda _, result: validations.append(result))
    monkeypatch.setattr(migration.store, "add_reconciliation_result", lambda _, result: reconciliations.append(result))
    monkeypatch.setattr(migration.store, "save_exception", lambda _, exc: exceptions.append(exc))
    monkeypatch.setattr(migration.store, "list_validations_for_run", lambda *_: validations)
    monkeypatch.setattr(migration.store, "list_reconciliations_for_run", lambda *_: reconciliations)
    monkeypatch.setattr(migration.store, "list_exceptions", lambda *_: exceptions)
    monkeypatch.setattr(migration.store, "purge_transient_staging", lambda *_: None)
    monkeypatch.setattr(migration.event_bus, "publish", lambda *_, **__: None)

    service._execute_pipeline("tenant", run.run_id, manifest.manifest_id)
    if mode == "SUPABASE_IDENTITY":
        assert len(identity_calls) == 4
        assert "id" in identity_calls[0][0]
        assert all("id" not in row for payload in identity_calls[1:] for row in payload)
        assert run.rows_loaded == 7
        assert run.state == "COMPLETED"
        assert reconciliations and all(result.passed for result in reconciliations)
        return

    assert run.rows_extracted == 7
    assert sum(entry.message.startswith("Staged") for entry in run.log_entries) == 3
    assert [v.total_records for v in validations] == [3, 3, 1, 7]
    if mode == "REHEARSAL":
        assert run.state == "REHEARSED"
        assert target.read_table("target") == baseline
        assert reconciliations == []
        return
    if mode == "DUPLICATE":
        assert run.state == "AWAITING_LOAD_REVIEW"
        assert validations[-1].failed_count == 1
        with pytest.raises(PlatformException, match="blocking validation failures"):
            service.approve_load("tenant", run.run_id, "reviewer")
        assert target.read_table("target") == baseline
        return

    assert run.state == "COMPLETED"
    assert run.rows_loaded == 7
    assert sum(entry.message.startswith("Target acknowledged") for entry in run.log_entries) == 3
    assert target.read_table("target")[1] == {"id": 1, "full_name": "First1 Example", "status": "ACTIVE", "amount": 10}
    assert len(reconciliations) == 3
    assert all(result.passed for result in reconciliations)
    assert reconciliations[-1].source_value == "280"

    reconciliations[0].passed = False
    with pytest.raises(PlatformException, match="completed reconciliation"):
        service.signoff("tenant", run.run_id, "reviewer")
    reconciliations[0].passed = True
    assert service.signoff("tenant", run.run_id, "reviewer").state == "SIGNED_OFF"
    assert run.signoff.evidence_hash == migration.compute_sha256(run.signed_evidence)


def test_reconciliation_normalizes_numeric_types_and_detects_changed_totals(monkeypatch):
    monkeypatch.setattr(migration.store, "add_reconciliation_result", lambda *_: None)
    monkeypatch.setattr(migration.store, "save_exception", lambda *_: None)
    controls = [
        {"type": "hash_total", "control_id": "hash", "numeric_fields": ["amount"]},
        {"type": "sum", "control_id": "sum", "field": "amount"},
    ]
    expected = [{"name": "A", "amount": "0.1"}, {"name": "B", "amount": "0.2"}]
    actual = [{"name": "B", "amount": Decimal("0.2000")}, {"name": "A", "amount": Decimal("0.10")}]
    result, exceptions = migration.reconcile_worker.execute_controls("tenant", "run", iter(expected), iter(actual), controls)
    assert all(item.passed for item in result)
    assert Decimal(result[-1].target_value) == Decimal("0.3")
    assert exceptions == []

    actual[0]["amount"] += Decimal("0.01")
    result, exceptions = migration.reconcile_worker.execute_controls("tenant", "run", iter(expected), iter(actual), controls)
    assert all(not item.passed for item in result)
    assert len(exceptions) == 2


def test_migration_details_include_only_recent_activity(monkeypatch):
    from app.api.routers import migrations
    from app.models.migration import MigrationLogEntry

    run = MigrationRun(log_entries=[MigrationLogEntry(message=str(index), phase="LOAD") for index in range(60)])
    monkeypatch.setattr(migrations, "_require_run", lambda *_: run)
    monkeypatch.setattr(migrations.migration_service, "_backfill_run_identity", lambda _, record: record)
    snapshot = migrations.get_migration(run.run_id, SimpleNamespace(tenant_id="tenant"))
    assert [entry.message for entry in snapshot.log_entries] == [str(index) for index in range(48, 60)]
    assert len(run.log_entries) == 60


def test_migration_logs_filter_and_page_without_row_payload(monkeypatch):
    from app.api.routers import migrations
    from app.models.migration import MigrationErrorRecord, MigrationLogEntry

    run = MigrationRun(log_entries=[
        MigrationLogEntry(timestamp=1, phase="EXTRACT", message="Extracted batch", table="payroll"),
        MigrationLogEntry(timestamp=2, phase="LOAD", level="ERROR", message="Batch rejected", table="payroll"),
    ], error_records=[MigrationErrorRecord(timestamp=3, table_name="payroll", raw_payload={"name": "private"})])
    monkeypatch.setattr(migrations, "_require_run", lambda *_: run)

    results = migrations.get_migration_logs(run.run_id, page=1, size=1, level="ERROR", search="payroll", auth=None)
    assert results["total"] == 2
    assert results["items"][0].timestamp == 3
    assert "private" not in results["items"][0].model_dump_json()


def test_validation_errors_include_failed_checks_without_record_data(monkeypatch):
    from app.api.routers import migrations
    from app.models.canonical import ValidationResult

    monkeypatch.setattr(migrations, "_require_run", lambda *_: None)
    monkeypatch.setattr(migrations.store, "list_validations_for_run", lambda *_: [
        ValidationResult(rule_id="passed", passed=True),
        ValidationResult(rule_id="VAL-NOT-NULL", passed=False, total_records=6, failed_count=2,
            details={"target_table": "employees"},
            sample_failures=[{"reason": "Missing required value", "failed_fields": ["name"], "record": {"salary": 42}}]),
    ])
    rows = migrations.get_validation_errors("run", auth=SimpleNamespace(tenant_id="tenant"))
    assert len(rows) == 1
    assert rows[0]["failed"] == 2 and rows[0]["table"] == "employees"
    assert rows[0]["samples"] == [{"reason": "Missing required value", "fields": ["name"]}]


def test_retry_identity_requires_review_and_reuses_attempt(monkeypatch):
    from app.models.migration import MigrationErrorRecord

    manifest = MigrationManifest(target_connector_type="supabase", table_load_configs=[
        TableLoadConfig(source_table="mara", target_table="mara", primary_key_columns=["id"], load_mode="UPSERT"),
    ])
    message = 'Supabase insert failed: {"code":"428C9","details":"Column \\"id\\" is an identity column defined as GENERATED ALWAYS."}'
    run = MigrationRun(state="FAILED", rows_failed=1, load_started_at=1, manifest_id=manifest.manifest_id,
                       error_records=[MigrationErrorRecord(target_table="mara", error_message=message)])
    service = migration.MigrationService()
    runs = {run.run_id: run}
    manifests = {manifest.manifest_id: manifest}
    monkeypatch.setattr(migration.store, "get_migration_run", lambda _, key: runs.get(key))
    monkeypatch.setattr(migration.store, "get_migration_manifest", lambda _, key: manifests.get(key))
    monkeypatch.setattr(migration.store, "save_migration_manifest", lambda _, spec: manifests.update({spec.manifest_id: spec}))
    monkeypatch.setattr(service, "_persist_run", lambda _, record: runs.update({record.run_id: record}))
    monkeypatch.setattr(service, "start_draft_or_run", lambda _, key, actor: runs[key])

    run.rows_loaded = 1
    with pytest.raises(PlatformException, match="may have committed"):
        service.retry_run("tenant", run, "reviewer", use_target_identities=True)
    run.rows_loaded = 0
    attempt = service.retry_run("tenant", run, "reviewer", use_target_identities=True)
    retry_manifest = manifests[attempt.manifest_id]
    assert retry_manifest.review_mode == "STRICT"
    assert retry_manifest.table_load_configs[0].load_mode == "APPEND"
    assert retry_manifest.table_load_configs[0].generated_integer_keys == ["id"]
    assert manifest.table_load_configs[0].load_mode == "UPSERT"
    assert service.retry_run("tenant", run, "reviewer", use_target_identities=True) is attempt


def test_supabase_upsert_uses_unique_key_and_keeps_database_id(monkeypatch):
    import json
    import httpx
    from app.sdk.connectors.supabase_connector import SupabaseConnector

    connector = SupabaseConnector({"url": "https://synthetic.invalid", "api_key": "test-key"})
    client = httpx.Client

    def write(request):
        assert request.url.params["on_conflict"] == "mandt,matnr"
        assert "resolution=merge-duplicates" in request.headers["Prefer"]
        assert json.loads(request.content) == [{"mandt": "100", "matnr": "MAT-1000"}]
        return httpx.Response(201, json=[{"id": 82, "mandt": "100", "matnr": "MAT-1000"}])

    monkeypatch.setattr(httpx, "Client", lambda **_: client(transport=httpx.MockTransport(write)))
    result = connector.write_batch([{"id": 999, "mandt": "100", "matnr": "MAT-1000"}], {
        "target_dataset": "mara", "mode": "upsert", "generated_integer_keys": ["id"],
        "primary_key_columns": ["id"], "upsert_key_columns": ["mandt", "matnr"],
    })
    assert result.accepted_records == 1
    assert result.acknowledged_keys == [{"id": 82}]
    assert result.database_generated_columns == ["id"]


def test_foreign_key_retry_never_replays_successful_tables(monkeypatch):
    from app.models.migration import MigrationErrorRecord, MigrationTableStatus

    manifest = MigrationManifest(target_connector_type="supabase", table_order=["lfa1", "ekpo"], table_load_configs=[
        TableLoadConfig(source_table=name, target_table=name, load_mode="APPEND") for name in ("lfa1", "ekpo")
    ])
    run = MigrationRun(
        state="EXCEPTION_REVIEW", rows_loaded=2, rows_failed=2, manifest_id=manifest.manifest_id,
        table_statuses=[
            MigrationTableStatus(source_table="lfa1", target_table="lfa1", state="COMPLETED", rows_loaded=2),
            MigrationTableStatus(source_table="ekpo", target_table="ekpo", state="FAILED", rows_failed=2),
        ],
        error_records=[MigrationErrorRecord(
            target_table="ekpo", error_message='Supabase insert failed (409): {"code":"23503"}',
        )],
    )
    service = migration.MigrationService()
    runs = {run.run_id: run}
    manifests = {manifest.manifest_id: manifest}
    monkeypatch.setattr(migration.store, "get_migration_run", lambda _, key: runs.get(key))
    monkeypatch.setattr(migration.store, "get_migration_manifest", lambda _, key: manifests.get(key))
    monkeypatch.setattr(migration.store, "save_migration_manifest", lambda _, spec: manifests.update({spec.manifest_id: spec}))
    monkeypatch.setattr(service, "_persist_run", lambda _, record: runs.update({record.run_id: record}))
    monkeypatch.setattr(service, "start_draft_or_run", lambda _, key, actor: runs[key])

    run.error_records.append(MigrationErrorRecord(target_table="ekpo", error_message="Network timeout"))
    with pytest.raises(PlatformException, match="zero acknowledged writes"):
        service.retry_run("tenant", run, "reviewer", retry_foreign_keys=True)
    run.error_records.pop()
    run.table_statuses[1].rows_loaded = 1
    with pytest.raises(PlatformException, match="zero acknowledged writes"):
        service.retry_run("tenant", run, "reviewer", retry_foreign_keys=True)
    run.table_statuses[1].rows_loaded = 0

    attempt = service.retry_run("tenant", run, "reviewer", retry_foreign_keys=True)
    retry_manifest = manifests[attempt.manifest_id]
    assert retry_manifest.review_mode == "STRICT"
    assert retry_manifest.table_order == ["ekpo"]
    assert [cfg.target_table for cfg in retry_manifest.table_load_configs] == ["ekpo"]
    assert service.retry_run("tenant", run, "reviewer", retry_foreign_keys=True) is attempt


def test_loading_worker_supports_pause_resume_and_stop(monkeypatch):
    manifest = MigrationManifest()
    run = MigrationRun(state="LOADING", phase="LOAD", load_started_at=1, manifest_id=manifest.manifest_id)
    service = migration.MigrationService()
    monkeypatch.setattr(migration.store, "_migration_conn_cache", {run.run_id: {"loading_active": True}}, raising=False)
    monkeypatch.setattr(migration.store, "get_migration_run", lambda *_: run)
    monkeypatch.setattr(migration.store, "get_migration_manifest", lambda *_: manifest)
    monkeypatch.setattr(service, "_persist_run", lambda *_: None)

    assert service.pause_run("tenant", run.run_id).state == "PAUSED"
    assert service.resume_run("tenant", run.run_id).state == "LOADING"
    service.pause_run("tenant", run.run_id)
    with pytest.raises(PlatformException, match="worker to stop"):
        service.delete_run("tenant", run)
    assert service.abort_load("tenant", run.run_id, "reviewer").state == "ABORTED"
    with pytest.raises(migration.MigrationStopped):
        service._wait_at_staging_boundary(run)


def test_migration_explanation_excludes_record_values_and_falls_back(monkeypatch):
    from app.services import migration_error_explanation as explainer

    message = 'Supabase insert failed (409): {"code":"23505","details":"Key (mandt, matnr)=(100, PRIVATE-RECORD) already exists."}'

    prompts = []

    class UnavailableModel:
        def structured(self, messages, schema):
            prompts.append(messages[-1].content)
            raise RuntimeError("No provider configured")

    monkeypatch.setattr(explainer, "build_llm", lambda **_: UnavailableModel())
    result = explainer.explain_migration_error(message)
    assert len(prompts) == 1 and "PRIVATE-RECORD" not in prompts[0]
    assert "mandt" in prompts[0] and "matnr" in prompts[0]
    assert result["source"] == "diagnostic"
    assert "mandt, matnr" in result["summary"]
    assert "upsert" in result["next_step"]


def test_migration_orders_known_and_observed_parents(monkeypatch):
    from app.models.migration import MigrationErrorRecord

    manifest = MigrationManifest(target_system_id="target", table_load_configs=[
        TableLoadConfig(source_table=table, target_table=table)
        for table in ["ekpo", "vbap", "lfa1", "vbak"]
    ])
    manifest.table_load_configs[1].depends_on = ["vbak"]
    prior = MigrationRun(target_system_id="target", error_records=[
        MigrationErrorRecord(target_table="ekpo", error_message=(
            '23503 Key (mandt, lifnr)=(100, VEND-001) is not present in table "lfa1".'
        )),
    ])
    monkeypatch.setattr(migration.store, "list_migration_runs", lambda *_, **__: [prior])
    service = migration.MigrationService()
    ordered, _, _ = service._dependency_plan("tenant", manifest, None, object())
    names = [cfg.target_table for cfg in ordered]
    assert names.index("lfa1") < names.index("ekpo")
    assert names.index("vbak") < names.index("vbap")

    relation = {"parent": "lfa1", "parent_schema": "public", "child_fields": ["mandt", "lifnr"], "match_type": "s"}
    connector = SimpleNamespace(schema="public", missing_parent_keys=lambda relation, keys: keys)
    with pytest.raises(RuntimeError, match=r"public.lfa1 is missing keys for \(mandt, lifnr\)"):
        service._check_parent_keys(connector, "ekpo", [{"mandt": "100", "lifnr": "VEND-001"}], [relation])


def test_migration_preflight_and_runner_share_custom_dependency_order(monkeypatch):
    monkeypatch.setattr(migration.store, "list_migration_runs", lambda *_, **__: [])
    service = migration.MigrationService()
    connector = SimpleNamespace(migration_dependency_hints=lambda: (
        [("items", "orders"), ("orders", "customers"), ("items", "products")], False
    ))
    monkeypatch.setattr(service, "_resolve_connector_for_system", lambda *_: connector)
    manifest = MigrationManifest(target_system_id="target", table_load_configs=[
        TableLoadConfig(source_table=table, target_table=table)
        for table in ["items", "orders", "customers", "accounts"]
    ])
    findings = []
    plan = service.preview_table_order("tenant", manifest, None, object(), findings)
    assert [row["table"] for row in plan] == ["customers", "accounts", "orders", "items"]
    assert plan[-1]["parents"] == ["orders"]
    assert {finding["code"] for finding in findings} == {"PARTIAL_DEPENDENCY_COVERAGE", "PARENT_TABLE_OUTSIDE_RUN"}

    manifest.table_order = ["accounts", "customers", "orders", "items"]
    loaded = service._dependency_plan("tenant", manifest, None, connector)[0]
    assert [row.target_table for row in loaded] == manifest.table_order

    manifest.table_order = ["accounts", "orders", "items", "customers"]
    with pytest.raises(PlatformException) as ex:
        service.preview_table_order("tenant", manifest, None, object(), [])
    assert ex.value.code == "UNSAFE_MIGRATION_ORDER"
    assert ex.value.details == {"table": "orders", "parents": ["customers"]}

    manifest.table_order = ["accounts", "accounts", "orders", "items"]
    with pytest.raises(PlatformException) as ex:
        service._dependency_plan("tenant", manifest, None, connector)
    assert ex.value.code == "INVALID_MIGRATION_ORDER"


def test_destination_conflict_preflight_uses_literal_defaults_and_known_unique_groups(monkeypatch):
    from app.models.migration import MigrationErrorRecord

    prior = MigrationRun(target_system_id="target", error_records=[MigrationErrorRecord(
        target_table="mara", error_message='23505: Key (mandt, matnr)=(100, MAT-1000) already exists.',
    )])
    monkeypatch.setattr(migration.store, "list_migration_runs", lambda *_, **__: [prior])
    source = SimpleNamespace(system_id="source", read_table=lambda _, limit: [{"matnr": "MAT-1000"}])
    calls = []
    target = SimpleNamespace(
        system_id="target",
        schema_catalog=lambda: ([{"name": "mara", "columns": [{"name": "mandt", "default": "100"}]}], None),
        has_matching_keys=lambda *args: calls.append(args) or True,
    )
    monkeypatch.setattr(migration.store, "get_system", lambda *_: source)
    monkeypatch.setattr(migration.store, "record_lineage", lambda **_: pytest.fail("Preflight must not record lineage"))
    service = migration.MigrationService()
    monkeypatch.setattr(service, "_resolve_connector_for_system", lambda _, conn: conn)
    mapping = PairMappingSet(source_system_id="source", target_system_id="target", pairs=[
        PairBlock(pair_id="pair-mara", source_table="source_table", target_table="mara", columns=[
            ColumnRule(target_column="matnr", matched_source_column="matnr"),
        ]),
    ])
    config = TableLoadConfig(
        source_table="source_table", target_table="mara", load_mode="APPEND",
        primary_key_columns=["id"], generated_integer_keys=["id"],
    )
    findings = []
    report = service.preview_destination_conflicts("tenant", mapping, target, [config], findings)
    assert report["checked_tables"] == 1
    assert calls == [("mara", ("mandt", "matnr"), [("100", "MAT-1000")])]
    assert findings[0]["code"] == "DESTINATION_APPEND_CONFLICT"
    assert "MAT-1000" not in repr(findings)
    assert not service._append_key_conflict(target, config, [{"mandt": None, "matnr": "MAT-1000"}], {("mandt", "matnr")}, {"mandt": "100"})
