import json
from types import SimpleNamespace

import pytest

from app.models.pair_mapping import ColumnRule, PairBlock, PairMappingSet
from app.services import pair_mapping_service as mapping


def test_bulk_clear_masking_updates_only_selected_pairs(monkeypatch):
    service = mapping.PairMappingService()
    draft = PairMappingSet(pairs=[
        PairBlock(pair_id=name, source_table=name, target_table=name, requires_masking=True, columns=[
            ColumnRule(target_column="email", matched_source_column="email", transformation_rule="mask"),
            ColumnRule(target_column="label", transformation_rule="concat"),
        ])
        for name in ("vendors", "customers")
    ])
    calls = []
    monkeypatch.setattr(service, "_save", lambda tenant, item, **options: calls.append(options) or item)
    result = service.clear_pair_masking("tenant", draft, ["vendors"], draft.updated_at)
    assert not result.pairs[0].requires_masking
    assert [col.transformation_rule for col in result.pairs[0].columns] == ["direct_cast", "concat"]
    assert result.pairs[1] == draft.pairs[1]
    assert draft.pairs[0].requires_masking
    assert calls == [{"expected_updated_at": draft.updated_at}]
    with pytest.raises(ValueError, match="draft changed"):
        service.clear_pair_masking("tenant", draft, ["vendors"], draft.updated_at - 1)


def test_bulk_uuid_generation_requires_source_primary_key(monkeypatch):
    service = mapping.PairMappingService()
    draft = PairMappingSet(pairs=[
        PairBlock(pair_id=name, source_table=name, target_table=name, source_dataset_id=name, columns=[
            ColumnRule(target_column="id", target_datatype="uuid", target_primary_key=True),
        ])
        for name in ("with_key", "without_key")
    ])
    monkeypatch.setattr(mapping.store, "get_dataset", lambda _, ident: ident)
    monkeypatch.setattr(mapping, "_ds_columns", lambda ident: [
        {"name": "source_id", "datatype": "integer", "is_primary_key": ident == "with_key"},
    ] if ident else [])
    monkeypatch.setattr(service, "_refresh_target_keys", lambda *_: None)
    monkeypatch.setattr(service, "_save", lambda *_, **__: None)
    preview = service.mapping_validation("tenant", draft)
    assert preview["candidates"] == [{"pair_id": "with_key", "target_column": "id", "action": "uuid_keys"}]
    applied = service.apply_bulk_resolution("tenant", draft, "uuid_keys", draft.updated_at, 1, "reviewer")
    assert applied["mapping"].pairs[0].columns[0].generation_keys == ["source_id"]
    assert not applied["mapping"].pairs[1].columns[0].generation_keys


def test_finalization_checks_keys_added_to_target_metadata(monkeypatch):
    service = mapping.PairMappingService()
    pair = PairBlock(pair_id="pair", source_table="source", target_table="mara", target_dataset_id="target")
    draft = PairMappingSet(pairs=[pair])
    monkeypatch.setattr(service, "get_set", lambda *_: draft)
    monkeypatch.setattr(mapping.store, "get_dataset", lambda *_: SimpleNamespace(fields=[
        SimpleNamespace(name="id", field_id="mara-id", datatype="integer", is_primary_key=True),
    ]))
    findings = service.key_blockers("tenant", draft)
    assert findings[0]["column"].target_column == "id"
    assert draft.pairs[0].columns == []
    with pytest.raises(ValueError, match="mara: resolve primary keys.*id"):
        service.finalize_set("tenant", draft.set_id, "reviewer")


def test_generated_uuid_is_stable_and_requires_a_source_key():
    from app.sdk.rules.dsl import evaluate_transformation_rule, RuleEvaluationStatus

    rule = {"op": "generate_key_uuid", "source_cols": ["legacy_id"], "generation_namespace": ["source", "target", "id"]}
    first = evaluate_transformation_rule(rule, {"legacy_id": 1})
    assert first.value == evaluate_transformation_rule(rule, {"legacy_id": 1}).value
    assert first.value != evaluate_transformation_rule(rule, {"legacy_id": 2}).value
    assert evaluate_transformation_rule(rule, {}).status == RuleEvaluationStatus.ERROR


def test_generated_integer_is_stable_and_fits_target_type():
    from app.sdk.rules.dsl import evaluate_transformation_rule, RuleEvaluationStatus

    rule = {"op": "generate_key_integer", "target_type": "integer", "source_cols": ["order", "item"],
            "generation_namespace": ["source", "target", "id"]}
    row = {"order": 10, "item": 1}
    first = evaluate_transformation_rule(rule, row)
    assert 0 < first.value <= 2**31 - 1
    assert first.value == evaluate_transformation_rule(rule, dict(reversed(list(row.items())))).value
    assert first.value != evaluate_transformation_rule(rule, {**row, "item": 2}).value
    assert evaluate_transformation_rule(rule, {"order": 10}).status == RuleEvaluationStatus.ERROR


def test_column_scope_uses_only_approved_tables_and_preserves_saved_rules(monkeypatch):
    service = mapping.PairMappingService()
    pairs = [{"source_table": "a", "target_table": "b", "match_status": "APPROVED"},
             {"source_table": "a", "target_table": "excluded", "match_status": "REJECTED"}]
    table_set = SimpleNamespace(project_id="project", pairs=pairs, source_system_id="left", target_system_id="right")
    column = SimpleNamespace(name="id", datatype="integer", nullable=False, field_id="field", description="", is_primary_key=True)
    datasets = {"left": [SimpleNamespace(dataset_id="s", physical_name="a", fields=[column])],
                "right": [SimpleNamespace(dataset_id="t", physical_name="b", fields=[column])]}
    monkeypatch.setattr(mapping.store, "get_table_mapping_set", lambda *_: table_set)
    monkeypatch.setattr(mapping.store, "list_datasets", lambda _, system_id: datasets[system_id])
    monkeypatch.setattr(service, "_save", lambda _, draft, **_kwargs: draft)
    draft = service.create_draft_from_table_set("tenant", "project", "tables", approved_only=True)
    assert [pair.target_table for pair in draft.pairs] == ["b"]
    draft.pairs[0].columns[0].matched_source_column = "id"
    monkeypatch.setattr(service, "get_set", lambda *_: draft)
    synced = service.create_draft_from_table_set("tenant", "project", "tables", approved_only=True, sync_set_id=draft.set_id)
    assert synced.pairs[0].columns[0].matched_source_column == "id"
    pairs[0]["match_status"] = "REJECTED"
    with pytest.raises(ValueError, match="Table approvals changed"):
        service.finalize_set("tenant", draft.set_id, "reviewer")


def test_custom_function_is_pinned_on_review(monkeypatch):
    from app.services.migration_service import migration_service
    from app.sdk.rules.dsl import evaluate_transformation_rule

    service = mapping.PairMappingService()
    draft = PairMappingSet(tenant_id="tenant", pairs=[PairBlock(pair_id="pair", source_table="legacy", target_table="new",
        columns=[ColumnRule(target_column="employee", matched_source_column="name")])])
    monkeypatch.setattr(service, "get_set", lambda *_: draft)
    monkeypatch.setattr(service, "_save", lambda *_args, **_kwargs: draft)
    monkeypatch.setattr(mapping.store, "get_dataset", lambda *_: None)
    function = SimpleNamespace(tenant_id="tenant", dsl_expression="upper(trim(source[0]))", arity_min=1, arity_max=1)
    monkeypatch.setattr(mapping.transform_catalog_service, "get_by_key", lambda *_: function)

    saved = service.apply_review_to_pair("tenant", draft.set_id, "pair", [{
        "target_column": "employee", "transformation_rule": "custom_clean_name",
    }], "reviewer")
    function.dsl_expression = "lower(source[0])"
    plan = migration_service._build_rule_package_from_pair(saved.pairs[0]).compiled_plan
    result = evaluate_transformation_rule(plan["transforms"]["employee"], {"name": " Alice "})
    assert result.value == "ALICE"


def test_ontology_mapping_batches_are_scoped_and_require_review(monkeypatch):
    pair = PairBlock(pair_id="pair", source_table="legacy", target_table="payroll",
                     source_dataset_id="s", target_dataset_id="t")
    draft = PairMappingSet(project_id="payroll-project", pairs=[pair])
    service = mapping.PairMappingService()
    monkeypatch.setattr(service, "get_set", lambda *_: draft)
    monkeypatch.setattr(service, "_save", lambda *_, **__: draft)

    def dataset(key, names):
        return SimpleNamespace(dataset_id=key, physical_name=key, fields=[
            SimpleNamespace(field_id=f"{key}-{name}", name=name, description="", datatype="text",
                            is_primary_key=False, nullable=False) for name in names
        ])

    datasets = {"s": dataset("s", ["worker_ref"]), "t": dataset("t", ["employee_key", "employee_name"])}
    concept = SimpleNamespace(concept_id="id-concept", label="Employee identifier", definition="Payroll worker key",
                              datatype_expectation="text", aliases=["worker reference"])
    ontology = SimpleNamespace(project_id=draft.project_id, ontology_version_id="ont-payroll", domain="payroll",
                               entities=[], relationships=[], concepts=[concept], bindings=[])
    monkeypatch.setattr(mapping.store, "get_dataset", lambda _, key: datasets[key])
    monkeypatch.setattr(mapping.store, "get_ontology", lambda *_: ontology)
    monkeypatch.setattr(mapping.store, "get_latest_profile_for_dataset", lambda *_: SimpleNamespace(
        profile_id="profile", column_metrics={"worker_ref": {"null_rate": 0.0, "samples": ["PRIVATE_CANARY"]}},
    ))
    monkeypatch.setattr(mapping.mongo_manager, "find_many", lambda *_, **__: [])
    monkeypatch.setattr(mapping.event_bus, "publish", lambda *_, **__: None)
    monkeypatch.setattr(mapping, "field_vectors", lambda *_: [[1, 0], [1, 0], [0, 1], [1, 0]])
    monkeypatch.setattr(mapping, "search", lambda *_, **__: [])
    batches = []

    class Model:
        last_model = "test-model"

        def structured(self, messages, schema, **_):
            payload = json.loads(messages[-1].content)
            assert "PRIVATE_CANARY" not in messages[-1].content
            assert len(payload["target_fields"]) == 1
            target = payload["target_fields"][0]["name"]
            batches.append(target)
            return schema(mappings=[{
                "target_column": target,
                "matched_source_column": "worker_ref" if target == "employee_key" else "invented",
                "confidence_score": 0.95, "transformation_rule": "direct_cast", "rationale": "Payroll evidence",
            }])

    monkeypatch.setattr(mapping, "build_llm", lambda *_, **__: Model())
    ontology.project_id = "other-project"
    with pytest.raises(ValueError, match="Ontology not found in this project"):
        service.run_ai_on_pair("tenant", draft.set_id, "pair", ontology_version_id="ont-payroll", batch_size=1)
    assert batches == []

    def unexpected_provider(*_args, **_kwargs):
        pytest.fail("AI-off mapping called a model provider")

    with monkeypatch.context() as disabled:
        disabled.setattr(mapping, "build_llm", unexpected_provider)
        disabled.setattr(mapping, "field_vectors", unexpected_provider)
        deterministic = service.run_ai_on_pair("tenant", draft.set_id, "pair", use_ai=False, batch_size=1)
        assert deterministic.pairs[0].mapping_provenance["embedding_status"] == "disabled"

    ontology.project_id = draft.project_id
    result = service.run_ai_on_pair("tenant", draft.set_id, "pair", ontology_version_id="ont-payroll", batch_size=1)
    block = result.pairs[0]
    assert batches == ["employee_key", "employee_name"]
    assert block.columns[0].matched_source_column == "worker_ref"
    assert any("id-concept" in item for item in block.columns[0].evidence)
    assert block.columns[1].matched_source_column is None
    assert block.columns[1].needs_review
    assert block.mapping_provenance["embedding_space"] == mapping.SPACE
    assert block.mapping_issues["required_unmapped"] == ["employee_name"]
    untouched = block.columns[0].model_dump()
    selected = service.run_ai_on_pair("tenant", draft.set_id, "pair", use_ai=False, target_columns=["employee_name"])
    assert selected.pairs[0].columns[0].model_dump() == untouched
    assert selected.pairs[0].mapping_provenance["batches"][0]["targets"] == ["employee_name"]
    with pytest.raises(ValueError, match="selected field is missing"):
        service.run_ai_on_pair("tenant", draft.set_id, "pair", target_columns=["removed_column"])
    with pytest.raises(ValueError, match="resolve required fields"):
        service.finalize_set("tenant", draft.set_id, "reviewer")

    service.apply_review_to_pair("tenant", draft.set_id, "pair", [{
        "target_column": "employee_name", "matched_source_column": None, "default_value": "Unknown",
    }], "reviewer")
    finalized = service.finalize_set("tenant", draft.set_id, "reviewer")
    assert finalized.approval["actor"] == "reviewer"
    assert finalized.content_hash


def test_bulk_review_saves_10000_optional_fixes_in_one_draft_write(monkeypatch):
    service = mapping.PairMappingService()
    draft = PairMappingSet(pairs=[
        PairBlock(
            pair_id=f"pair-{table}", source_table=f"source-{table}", target_table=f"target-{table}",
            columns=[
                ColumnRule(rule_id=f"rule-{i}", target_column=f"optional_{i}", target_nullable=True, needs_review=True)
                for i in range(1000)
            ] + [ColumnRule(rule_id="required", target_column="required", target_nullable=False, needs_review=True)],
        )
        for table in range(10)
    ])
    monkeypatch.setattr(mapping.store, "get_dataset", lambda *_: None)
    writes = []
    monkeypatch.setattr(service, "_save", lambda tenant, result, **kwargs: writes.append((tenant, result, kwargs)))

    with pytest.raises(ValueError, match="draft changed"):
        service.apply_bulk_resolution("tenant", draft, "dismiss_optional", draft.updated_at - 1, 10000, "reviewer")
    with pytest.raises(ValueError, match="eligible fields changed"):
        service.apply_bulk_resolution("tenant", draft, "dismiss_optional", draft.updated_at, 9999, "reviewer")
    assert not writes
    assert draft.pairs[0].columns[0].needs_review

    candidates = service.mapping_validation("tenant", draft)["candidates"]
    assert len(candidates) == 10000
    assert {candidate["action"] for candidate in candidates} == {"dismiss_optional"}
    result = service.apply_bulk_resolution("tenant", draft, "dismiss_optional", draft.updated_at, len(candidates), "reviewer")
    saved = result["mapping"]
    assert result["updated"] == 10000
    assert writes == [("tenant", saved, {"expected_updated_at": draft.updated_at})]
    assert saved.status == mapping.SetStatus.DRAFT
    assert all(not column.needs_review for pair in saved.pairs for column in pair.columns[:-1])
    assert all(pair.columns[-1].needs_review for pair in saved.pairs)


def test_reopen_edits_same_set_and_preserves_approved_rules(monkeypatch):
    service = mapping.PairMappingService()
    approved = PairMappingSet(project_id="project", name="Payroll", status=mapping.SetStatus.APPROVED,
                              content_hash="approved-hash", approval={"actor": "reviewer"})
    snapshots = {}
    current = {approved.set_id: approved}
    monkeypatch.setattr(service, "get_set", lambda _, set_id: current.get(set_id))
    monkeypatch.setattr(mapping.mongo_manager, "upsert_document",
                        lambda collection, key, doc: not snapshots.setdefault(tuple(key.values()), doc) is None)
    monkeypatch.setattr(mapping.mongo_manager, "find_one", lambda collection, key: snapshots.get(tuple(key.values())))

    def save(tenant_id, draft, *, expected_updated_at):
        assert snapshots
        assert current[draft.set_id].updated_at == expected_updated_at
        current[draft.set_id] = draft
        return draft

    monkeypatch.setattr(service, "_save", save)
    reopened = service.reopen("tenant", approved)
    assert reopened.set_id == approved.set_id
    assert reopened.name == approved.name
    assert reopened.status == mapping.SetStatus.DRAFT
    assert not reopened.approval
    assert service.reopen("tenant", reopened) is reopened
    snapshot = service.get_approved_mapping("tenant", approved.set_id, "approved-hash")
    assert snapshot == approved.model_copy(update={"tenant_id": "tenant"})


def test_mapping_list_includes_standalone_sets_and_sorts_by_last_edit(monkeypatch):
    service = mapping.PairMappingService()
    standalone = PairMappingSet(set_id="standalone", project_id="project", updated_at=4)
    linked = PairMappingSet(set_id="linked", project_id="project", table_mapping_set_id="parent", updated_at=3)

    def find(collection, query, *, limit):
        assert query == {"tenant_id": "tenant", "project_id": "project"}
        assert limit == 0
        return [linked.model_dump(), standalone.model_dump()]

    monkeypatch.setattr(mapping.mongo_manager, "find_many", find)
    assert service.list_sets("tenant", "project") == [standalone, linked]


def test_table_mapping_registry_changes_only_after_storage_success(monkeypatch):
    from app.models.canonical import TableMappingSetVersion

    store = mapping.store
    tenant = "test-table-mapping-registry"
    tms = TableMappingSetVersion(project_id="project", name="Original",
                                 pairs=[{"source_table": "source", "target_table": "target"}])
    persisted = {}

    def upsert(collection, key, document):
        persisted.update(document)
        return True

    monkeypatch.setattr(mapping.mongo_manager, "upsert_document", upsert)
    store.save_table_mapping_set(tenant, tms)
    renamed = store.rename_table_mapping_set(tenant, "project", tms.table_mapping_set_id, "Renamed")
    assert persisted["name"] == "Renamed"
    assert renamed.pairs == tms.pairs
    assert renamed.table_mapping_set_id == tms.table_mapping_set_id

    monkeypatch.setattr(mapping.mongo_manager, "delete_one", lambda *_: False)
    with pytest.raises(mapping.PlatformException, match="Could not delete"):
        store.delete_table_mapping_set(tenant, "project", tms.table_mapping_set_id)
    assert store.get_table_mapping_set(tenant, tms.table_mapping_set_id) == renamed

    monkeypatch.setattr(mapping.mongo_manager, "delete_one", lambda *_: True)
    monkeypatch.setattr(mapping.mongo_manager, "find_one", lambda *_: None)
    store.delete_table_mapping_set(tenant, "project", tms.table_mapping_set_id)
    assert store.get_table_mapping_set(tenant, tms.table_mapping_set_id) is None
