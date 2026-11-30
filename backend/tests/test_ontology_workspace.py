from unittest.mock import Mock, patch

import httpx
import pytest
from groq import APIStatusError
from langchain_core.messages import HumanMessage

from app.core.errors import PlatformException
from app.core.groq_manager import GroqRoundRobinManager
from app.models.canonical import EntityAttribute, OntologyEntity, OntologyVersion
from app.services import ontology_embeddings as embeddings
from app.services.ontology_agent import llm, service
from app.services.ontology_agent.graph_tools import GraphOperation, GraphProposal, simulate


def test_graph_operations_update_references_without_mutating_the_draft():
    ontology = OntologyVersion(entities=[OntologyEntity(name="Customer", attributes=[EntityAttribute(name="id")])])
    customer_id = ontology.entities[0].entity_id
    operations = [
        GraphOperation(op="add_entity", values={"name": "Order"}),
        GraphOperation(op="add_relationship", values={"name": "places", "source_entity_id": customer_id, "target_entity_id": "Order", "source_attribute_name": "id"}),
        GraphOperation(op="edit_attribute", entity=customer_id, target="id", values={"name": "customer_id"}),
        GraphOperation(op="edit_entity", target=customer_id, values={"name": "Buyer"}),
        GraphOperation(op="move_entity", target="Order", values={"x": 30, "y": 40}),
        GraphOperation(op="edit_ontology", values={"domain": "Commerce"}),
    ]
    changed, descriptions = simulate(ontology, operations)
    assert len(descriptions) == len(operations)
    assert len(ontology.entities) == 1 and ontology.entities[0].name == "Customer"
    assert changed.domain == "Commerce"
    assert changed.entities[1].position == {"x": 30, "y": 40}
    relation = changed.relationships[0]
    assert relation.source_entity_id == customer_id
    assert relation.source_entity_name == "Buyer" and relation.source_attribute_name == "customer_id"
    removed, _ = simulate(changed, [GraphOperation(op="remove_entity", target="Order")])
    assert not removed.relationships
    with pytest.raises(ValueError):
        simulate(changed, [GraphOperation(op="move_entity", target="Missing", values={"x": 1, "y": 2})])


def test_proposal_document_opt_in_and_signed_review():
    ontology = OntologyVersion(project_id="project-1")
    agent = service.OntologyAgentService()
    proposal = GraphProposal(operations=[GraphOperation(op="add_entity", values={"name": "Customer"})])
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm, patch.object(embeddings, "search") as search, patch.object(service.store, "save_ontology", side_effect=lambda _, graph, **kwargs: graph) as save:
        llm.return_value.structured.return_value = proposal
        search.return_value = [{"chunk_id": "chunk-1", "source_name": "Guide", "text": "Customer accounts are tracked here."}]
        args = ("tenant-1", ontology.project_id)
        ungrounded = agent.run_agent(*args, "Add the documented entity", target_ontology_id=ontology.ontology_version_id)
        assert ungrounded["status"] == "SUCCESS" and "plan_data" not in ungrounded
        search.assert_not_called()
        result = agent.run_agent(*args, "Add the documented entity", target_ontology_id=ontology.ontology_version_id, use_documents=True)
        assert result["sources"][0]["title"] == "Guide"
        search.assert_called_once_with("tenant-1", ontology.ontology_version_id, "Add the documented entity")
        save.assert_not_called()
        plan = result["plan_data"]
        with pytest.raises(PlatformException) as exc:
            agent.apply_plan(*args, {**plan, "base_hash": "forged"}, ontology.ontology_version_id)
        assert exc.value.status_code == 422
        applied = agent.apply_plan(*args, plan, ontology.ontology_version_id)
        assert applied["ontology"]["entities"][0]["name"] == "Customer"
        assert save.call_args.kwargs["expected_updated_at"] == ontology.updated_at
        ontology.domain = "Changed elsewhere"
        with pytest.raises(PlatformException) as exc:
            agent.apply_plan(*args, plan, ontology.ontology_version_id)
        assert exc.value.status_code == 409


def test_open_addition_asks_once_then_uses_selected_documents_and_delegation():
    ontology = OntologyVersion(project_id="project-1", entities=[OntologyEntity(name="Employee")])
    agent = service.OntologyAgentService()
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm, patch.object(embeddings, "search", return_value=[]) as search:
        args = ("tenant-1", ontology.project_id)
        clarification = agent.run_agent(*args, "add more entities", target_ontology_id=ontology.ontology_version_id, document_ids=["doc-1"])
        assert clarification["next_steps"] == ["Just add it"]
        llm.assert_not_called()
        search.assert_not_called()
        llm.return_value.structured.return_value = GraphProposal(operations=[
            GraphOperation(op="add_entity", values={"name": "Department"}),
        ])
        result = agent.run_agent(*args, "just add it", target_ontology_id=ontology.ontology_version_id,
            chat_history=[{"role": "user", "content": "add more entities"}], document_ids=["doc-1"])
        assert result["status"] == "PLAN_READY"
        assert "Department" in result["response_markdown"]
        search.assert_called_once_with("tenant-1", ontology.ontology_version_id,
            f"add more entities\nOntology: {ontology.name} ({ontology.domain})", document_ids=["doc-1"])


def test_payroll_followup_allows_design_with_relationships_but_requires_approval():
    ontology = OntologyVersion(project_id="project-1")
    agent = service.OntologyAgentService()
    plan = GraphProposal(
        message="Draft payroll model",
        next_steps=["Review payroll cardinalities"],
        operations=[
            GraphOperation(op="add_entity", values={"name": "Employee"}),
            GraphOperation(op="add_entity", values={"name": "PayStatement"}),
            GraphOperation(op="add_attribute", entity="Employee", values={"name": "employee_id", "is_primary_key": True}),
            GraphOperation(op="add_attribute", entity="PayStatement", values={"name": "employee_id", "is_foreign_key": True}),
            GraphOperation(op="add_relationship", values={
                "name": "receives", "source_entity_id": "Employee", "target_entity_id": "PayStatement",
                "source_attribute_name": "employee_id", "target_attribute_name": "employee_id", "cardinality": "1:N",
            }),
        ],
    )
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm, patch.object(service.store, "save_ontology") as save:
        llm.return_value.structured.return_value = plan
        response = agent.run_agent(
            "tenant-1", ontology.project_id, "bro you can do any but generate proper relationships, you only choose attributes",
            target_ontology_id=ontology.ontology_version_id,
            chat_history=[{"role": "user", "content": "i need an agent for payroll use case"}],
        )
        assert response["status"] == "PLAN_READY"
        assert response["relationship_count"] == 1
        assert response["next_steps"] == ["Review payroll cardinalities"]
        assert "payroll use case" in llm.return_value.structured.call_args.args[0][1].content
        assert "receives" in response["response_markdown"]
        save.assert_not_called()


def test_payroll_starter_ignores_old_customer_chat_and_needs_no_model():
    ontology = OntologyVersion(project_id="payroll-project")
    agent = service.OntologyAgentService()
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm, patch.object(
        service.store, "save_ontology", side_effect=lambda _, graph, **kwargs: graph
    ) as save:
        args = ("tenant-1", ontology.project_id)
        draft = agent.run_agent(*args, "can you create aan ontology for pay roll usecase",
            target_ontology_id=ontology.ontology_version_id,
            chat_history=[{"role": "user", "content": "Create Customer and Order"}])
        assert draft["status"] == "PLAN_READY"
        assert draft["entity_count"] == 5 and draft["relationship_count"] == 4
        assert "Customer" not in draft["response_markdown"]
        llm.return_value.structured.assert_not_called()
        save.assert_not_called()
        applied = agent.apply_plan(*args, draft["plan_data"], ontology.ontology_version_id)["ontology"]
        entities = {item["entity_id"]: item for item in applied["entities"]}
        for relation in applied["relationships"]:
            assert relation["source_attribute_name"] in {a["name"] for a in entities[relation["source_entity_id"]]["attributes"]}
            assert relation["target_attribute_name"] in {a["name"] for a in entities[relation["target_entity_id"]]["attributes"]}


def test_fix_relationships_chooses_names_and_ignores_unrequested_fields():
    ontology = OntologyVersion(project_id="project-1", entities=[
        OntologyEntity(name="Employee", attributes=[EntityAttribute(name="employee_id")]),
        OntologyEntity(name="Payslip", attributes=[EntityAttribute(name="employee_id")]),
    ])
    proposal = GraphProposal(operations=[
        GraphOperation(op="add_attribute", entity="Employee", values={"name": "unexpected_attribute"}),
        GraphOperation(op="add_relationship", values={
            "name": "receives", "source_entity_id": "Employee", "target_entity_id": "Payslip",
            "source_attribute_name": "employee_id", "target_attribute_name": "employee_id", "cardinality": "1:N",
        }),
    ])
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm:
        llm.return_value.structured.return_value = proposal
        result = service.OntologyAgentService().run_agent(
            "tenant-1", ontology.project_id, "bro fix the relationships not proepr add proper",
            target_ontology_id=ontology.ontology_version_id,
        )
    assert result["status"] == "PLAN_READY"
    assert [operation["op"] for operation in result["plan_data"]["operations"]] == ["add_relationship"]
    assert "receives" in result["response_markdown"]


def test_agent_repairs_invalid_relationship_reference_before_review():
    ontology = OntologyVersion(project_id="project-1", entities=[OntologyEntity(name="Employee"), OntologyEntity(name="PayStatement")])
    def proposal(target):
        return GraphProposal(operations=[GraphOperation(op="add_relationship", values={
            "name": "receives", "source_entity_id": "Employee", "target_entity_id": target,
        })])

    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm:
        structured = llm.return_value.structured
        structured.side_effect = [proposal("Missing"), proposal("PayStatement")]
        result = service.OntologyAgentService().run_agent(
            "tenant-1", ontology.project_id, "Add a relationship from Employee to PayStatement",
            target_ontology_id=ontology.ontology_version_id,
        )
        assert result["status"] == "PLAN_READY"
        assert structured.call_count == 2
        assert "Missing" in structured.call_args.args[0][-1].content
        assert ontology.relationships == []


def test_agent_falls_back_after_tool_rejection_and_rate_limit():
    keys = GroqRoundRobinManager(default_keys=["gsk_test_first", "gsk_test_second"], load_env=False)
    runner = Mock()
    request = httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions")
    runner.invoke.side_effect = [
        APIStatusError("Tool response rejected", response=httpx.Response(400, request=request), body=None),
        APIStatusError("Rate limited", response=httpx.Response(429, request=request), body=None),
        {"message": "", "operations": [{"op": "add_entity", "values": {"name": "Customer"}}]},
    ]
    client = Mock()
    client.with_structured_output.return_value = runner
    with patch.object(llm, "groq_manager", keys), patch.object(llm.StructuredLLM, "_client", return_value=client) as connect:
        proposal = llm.StructuredLLM().structured([HumanMessage(content="Add Customer")], GraphProposal)

    assert proposal.operations[0].values == {"name": "Customer"}
    assert [call.args for call in connect.call_args_list] == [
        ("gsk_test_first", llm.GROQ_MODEL),
        ("gsk_test_first", llm.GROQ_MODEL),
        ("gsk_test_second", llm.FALLBACK_MODEL),
    ]
    assert [call.kwargs["method"] for call in client.with_structured_output.call_args_list] == [
        "function_calling", "json_mode", "json_mode",
    ]
    assert "GraphOperation" in runner.invoke.call_args.args[0][0].content


@pytest.mark.parametrize("prompt,history", [
    ("ontology for warehouse managemnt", []),
    ("you choose dude", [{"role": "user", "content": "ontology for warehouse managemnt"}]),
])
def test_warehouse_design_omits_unverified_attribute_binding(prompt, history):
    ontology = OntologyVersion(project_id="project-1")
    proposal = GraphProposal(operations=[
        GraphOperation(op="add_relationship", values={
            "name": "stores", "source_entity_id": "Warehouse", "target_entity_id": "InventoryItem",
            "source_attribute_name": "warehouse_id", "target_attribute_name": "warehouse_id",
        }),
        GraphOperation(op="add_entity", values={"name": "InventoryItem"}),
        GraphOperation(op="add_entity", values={"name": "Warehouse"}),
        GraphOperation(op="add_attribute", entity="Warehouse", values={"name": "warehouse_id"}),
    ])
    with patch.object(service.store, "get_ontology", return_value=ontology), patch.object(service, "build_llm") as llm:
        llm.return_value.structured.return_value = proposal
        result = service.OntologyAgentService().run_agent("tenant", ontology.project_id, prompt,
            target_ontology_id=ontology.ontology_version_id, chat_history=history)
    assert result["status"] == "PLAN_READY"
    assert result["entity_count"] == 2 and result["relationship_count"] == 1
    assert "target_attribute_name" not in result["plan_data"]["operations"][-1]["values"]


def test_agent_reports_missing_configuration_separately():
    with patch.object(llm, "groq_manager", GroqRoundRobinManager(load_env=False)):
        with pytest.raises(PlatformException) as exc:
            llm.StructuredLLM().structured([HumanMessage(content="Add Customer")], GraphProposal)
    assert exc.value.code == "ONTOLOGY_AGENT_NOT_CONFIGURED"


def test_groq_reaches_fourth_key_after_three_throttles():
    keys = GroqRoundRobinManager(default_keys=[f"gsk_test_{index}" for index in range(4)], load_env=False)
    request = httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions")
    error = APIStatusError("Limited", response=httpx.Response(429, headers={"Retry-After": "17"}, request=request), body=None)
    runner = Mock()
    runner.invoke.side_effect = [error, error, error, {"message": "Ready", "operations": []}]
    client = Mock()
    client.with_structured_output.return_value = runner
    with patch.object(llm, "groq_manager", keys), patch.object(llm.StructuredLLM, "_client", return_value=client) as connect:
        reply = llm.StructuredLLM().structured([HumanMessage(content="Inspect the graph")], GraphProposal)
    assert reply.message == "Ready"
    assert [call.args[0] for call in connect.call_args_list] == [f"gsk_test_{index}" for index in range(4)]
    key, _ = keys.get_next_key(model=llm.GROQ_MODEL)
    assert key not in {"gsk_test_0", "gsk_test_2"}


def test_gemini_batch_rotates_keys_on_rate_limit_without_mixing_models():
    from app.core.gemini_manager import GeminiRoundRobinManager

    request = httpx.Request("POST", "https://generativelanguage.googleapis.com")
    client = Mock()
    client.post.side_effect = [
        httpx.Response(429, request=request),
        httpx.Response(200, request=request, json={"embeddings": [{"values": [0.01] * embeddings.DIMENSIONS}]}),
    ]
    keys = GeminiRoundRobinManager(raw_keys="test-key-one,test-key-two")
    with patch.object(embeddings, "gemini_manager", keys), patch.object(embeddings.httpx, "Client") as constructor:
        constructor.return_value.__enter__.return_value = client
        model, vectors = embeddings.embed(["Customer"], "document")
    assert model == embeddings.MODEL and len(vectors[0]) == embeddings.DIMENSIONS
    first, second = client.post.call_args_list
    assert first.kwargs["headers"]["x-goog-api-key"] == "test-key-one"
    assert second.kwargs["headers"]["x-goog-api-key"] == "test-key-two"
    assert first.args == second.args
    assert first.kwargs["json"]["requests"][0]["taskType"] == "RETRIEVAL_DOCUMENT"
    assert keys.embedding_key_order() == ["test-key-two"]


def test_gemini_reports_cooldown_without_reusing_throttled_keys():
    from app.core.gemini_manager import GeminiRoundRobinManager

    keys = GeminiRoundRobinManager(raw_keys="test-key-one,test-key-two")
    for key in keys.keys:
        keys.cool_down_embedding_key(key, 20)
    with patch.object(embeddings, "gemini_manager", keys), patch.object(embeddings.httpx, "Client") as constructor:
        with pytest.raises(PlatformException) as exc:
            embeddings.embed(["Question"], "query")
    assert exc.value.status_code == 429
    assert 0 < exc.value.details["retry_after_seconds"] <= 20
    constructor.return_value.__enter__.return_value.post.assert_not_called()


def test_gemini_ingest_and_search_scope():
    chunks, documents = Mock(), Mock()
    documents.distinct.return_value = ["doc-1"]
    chunks.aggregate.return_value = [{"text": "Customer"}]
    with patch.object(embeddings, "_collections", return_value=(chunks, documents)), patch.object(embeddings, "extract_text", return_value=("Customer policy", {"pages": 1})), patch.object(embeddings, "embed", return_value=(embeddings.MODEL, [[0.01] * embeddings.DIMENSIONS])):
        doc = embeddings.ingest_file("tenant-1", "ont-1", "Guide", "guide.pdf", b"%PDF", "application/pdf", "SPECIFICATION", {}, 600, 100)
        row = chunks.insert_many.call_args.args[0][0]
        assert row["ontology_id"] == "ont-1" and row["embedding_space"] == embeddings.SPACE
        assert doc["chunk_count"] == 1
        assert embeddings.search("tenant-1", "ont-1", "Customer") == [{"text": "Customer"}]
        search_filter = chunks.aggregate.call_args.args[0][0]["$vectorSearch"]["filter"]
        assert search_filter == {"tenant_id": "tenant-1", "ontology_id": "ont-1", "embedding_space": embeddings.SPACE, "document_id": {"$in": ["doc-1"]}}


def test_kb_chat_only_retrieves_selected_documents_and_returns_citations():
    from fastapi.testclient import TestClient
    from app.main import app
    from app.services import ontology_knowledge_chat as chat
    from app.services.project_service import project_service

    ontology = OntologyVersion(project_id="project-1")
    headers = {"X-Tenant-Id": "tenant-1", "X-User-Id": "owner-1"}
    path = f"/api/v1/ontologies/{ontology.ontology_version_id}/rag/chat"
    question = {"question": "What is the retention period?", "document_ids": ["doc-1"]}
    chunks, documents = Mock(), Mock()
    documents.distinct.return_value = ["doc-1"]
    chunks.aggregate.return_value = [{
        "text": "Records are stored for 90 days.", "source_name": "Retention policy",
        "chunk_id": "chunk-1", "chunk_index": 0, "document_id": "doc-1",
    }]
    with TestClient(app) as client, patch.object(service.store, "get_ontology", return_value=ontology), patch.object(
        project_service, "require_workspace"
    ), patch.object(embeddings, "_collections", return_value=(chunks, documents)), patch.object(
        embeddings, "embed", return_value=(embeddings.MODEL, [[0.01] * embeddings.DIMENSIONS])
    ) as embed, patch.object(chat, "build_llm") as llm:
        llm.return_value.structured.return_value = chat.KnowledgeAnswer(answer="90 days [1].", citations=[1])
        result = client.post(path, headers=headers, json=question)
        assert result.status_code == 200, result.text
        assert result.json()["sources"][0]["document_id"] == "doc-1"
        vector_filter = chunks.aggregate.call_args.args[0][0]["$vectorSearch"]["filter"]
        assert vector_filter == {
            "tenant_id": "tenant-1", "ontology_id": ontology.ontology_version_id,
            "embedding_space": embeddings.SPACE, "document_id": {"$in": ["doc-1"]},
        }

        documents.distinct.return_value = []
        result = client.post(path, headers=headers, json={**question, "document_ids": ["foreign-doc"]})
        assert result.status_code == 422
        assert result.json()["code"] == "KB_DOCUMENTS_UNAVAILABLE"
        embed.assert_called_once()
        llm.assert_called_once()

        documents.distinct.return_value = ["doc-1"]
        llm.return_value.structured.return_value = chat.KnowledgeAnswer(answer="Unsupported answer", citations=[9])
        result = client.post(path, headers=headers, json=question)
        assert result.status_code == 200
        assert result.json()["sources"] == []
        assert "enough evidence" in result.json()["answer"]


def test_gemini_exact_fallback_keeps_the_selected_document_scope():
    from pymongo.errors import OperationFailure

    chunks, documents = Mock(), Mock()
    documents.distinct.return_value = ["doc-1"]
    chunks.aggregate.side_effect = OperationFailure("Search index operations unavailable", code=20)
    chunks.find.return_value.limit.return_value = [
        {"chunk_id": "unrelated", "embedding": [0.0, 1.0]},
        {"chunk_id": "relevant", "embedding": [1.0, 0.0]},
    ]
    with patch.object(embeddings, "_collections", return_value=(chunks, documents)), patch.object(
        embeddings, "embed", return_value=(embeddings.MODEL, [[1.0, 0.0]])
    ):
        result = embeddings.search("tenant-1", "ont-1", "query", top_k=1, document_ids=["doc-1"])
    assert result == [{"chunk_id": "relevant", "score": 1.0}]
    assert chunks.find.call_args.args[0]["document_id"] == {"$in": ["doc-1"]}


def test_ask_kb_history_is_separate_from_graph_history():
    from fastapi.testclient import TestClient
    from app.main import app
    from app.services.project_service import project_service

    ontology = OntologyVersion(project_id="project-1", chat_sessions=[{"id": "graph"}])
    headers = {"X-Tenant-Id": "tenant-1", "X-User-Id": "owner-1"}
    path = f"/api/v1/ontologies/{ontology.ontology_version_id}/chat-sessions"
    sessions = [{"id": "kb", "archived": True}]

    def persist(_tenant, _id, saved, *, knowledge):
        assert knowledge
        ontology.knowledge_chat_sessions = saved

    with TestClient(app) as client, patch.object(service.store, "get_ontology", return_value=ontology), patch.object(
        project_service, "require_workspace"
    ), patch.object(service.store, "save_ontology_chat", side_effect=persist):
        saved = client.put(f"{path}?kind=knowledge", headers=headers, json={"sessions": sessions})
        assert saved.status_code == 200, saved.text
        assert client.get(f"{path}?kind=knowledge", headers=headers).json() == sessions
        assert client.get(path, headers=headers).json() == [{"id": "graph"}]

def test_pdf_parser_reads_searchable_page():
    from io import BytesIO
    from pypdf import PdfWriter
    from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
    from app.agents.rag_agent.extractor import extract_text

    writer = PdfWriter()
    page = writer.add_blank_page(width=300, height=300)
    page[NameObject("/Resources")] = DictionaryObject({
        NameObject("/Font"): DictionaryObject({
            NameObject("/F1"): DictionaryObject({
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/Helvetica"),
            }),
        }),
    })
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 12 Tf 20 200 Td (Customer onboarding policy) Tj ET")
    page[NameObject("/Contents")] = stream
    output = BytesIO()
    writer.write(output)
    text, meta = extract_text(output.getvalue(), "guide.pdf", "application/pdf")
    assert "Customer onboarding policy" in text
    assert meta["pages"] == 1

def test_knowledge_api_upload_is_project_scoped_and_multipart():
    from fastapi.testclient import TestClient
    from app.main import app
    from app.services.project_service import project_service

    ontology = OntologyVersion(project_id="project-1")
    headers = {"X-Tenant-Id": "tenant-1", "X-User-Id": "owner-1"}
    path = f"/api/v1/ontologies/{ontology.ontology_version_id}/rag/ingest-file"
    with TestClient(app) as client, patch.object(service.store, "get_ontology", return_value=ontology), patch.object(
        project_service, "require_workspace", side_effect=PlatformException(code="DENIED", message="Denied", status_code=403)
    ) as guard, patch.object(embeddings, "ingest_file", return_value={"status": "SUCCESS"}) as ingest:
        payload = {
            "files": {"file": ("guide.pdf", b"%PDF-test", "application/pdf")},
            "data": {
                "title": "Guide", "document_type": "POLICY",
                "metadata_json": '{"owner":"Payroll Ops","tags":"payroll, records","version":"2","ignored":"example"}',
            },
        }
        assert client.post(path, headers=headers, **payload).status_code == 403
        ingest.assert_not_called()
        guard.side_effect = None
        res = client.post(path, headers=headers, **payload)
        assert res.status_code == 201, res.text
        assert ingest.call_args.args[:5] == ("tenant-1", ontology.ontology_version_id, "Guide", "guide.pdf", b"%PDF-test")
        assert ingest.call_args.args[6:8] == ("POLICY", {"owner": "Payroll Ops", "tags": ["payroll", "records"], "version": "2"})


def test_project_ontology_name_and_version_are_unique(monkeypatch):
    from app.core.errors import PlatformException
    from app.db import store as store_module
    from app.models.canonical import OntologyVersion

    tenant = "test-unique-ontology"
    monkeypatch.setattr(store_module.mongo_manager, "get_collection", lambda *_: None)
    original = OntologyVersion(project_id="project-a", name="Payroll", version_tag="1.0")
    store_module.store.save_ontology(tenant, original)
    with pytest.raises(PlatformException, match="already exists"):
        store_module.store.save_ontology(tenant, OntologyVersion(
            project_id="project-a", name=" payroll ", version_tag=" 1.0 ",
        ))
    next_version = OntologyVersion(project_id="project-a", name="Payroll", version_tag="2.0")
    store_module.store.save_ontology(tenant, next_version)
    with pytest.raises(PlatformException, match="already exists"):
        store_module.store.save_ontology(tenant, next_version.model_copy(update={"version_tag": "1.0"}))
    assert store_module.store.save_ontology(tenant, original.model_copy()).ontology_version_id == original.ontology_version_id
    store_module.store.save_ontology(tenant, OntologyVersion(project_id="project-b", name="Payroll", version_tag="1.0"))
