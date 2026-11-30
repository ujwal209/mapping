"""
Test suite for the Table Matching Agent with strict LLM matching and Pydantic schemas.
"""

from unittest.mock import MagicMock, patch
import pytest

from app.agents.table_matching_agent.schemas import (
    TableMatchingResponse,
    TablePairDecision,
)
from app.agents.table_matching_agent.nodes.generate_pairs import node_generate_pairs
from app.agents.table_matching_agent.state import TableMatchingState


def test_large_table_matching_batches_cover_every_target_and_fallback(monkeypatch):
    from app.agents.table_matching_agent.nodes import generate_pairs

    tables = [{"name": f"table_{index:03}", "columns": [{"name": "id", "datatype": "int"}]} for index in range(150)]
    calls, progress, discovered = [], [], []

    def prompt(*, source_tables, target_tables, **kwargs):
        assert len(target_tables) <= 6
        assert len(source_tables) <= 4 * len(target_tables)
        assert "Payroll account" in kwargs["rag_context"]
        return [table["name"] for table in target_tables]

    def matcher(*, user_prompt, **_kwargs):
        calls.append(user_prompt)
        if len(calls) == 2:
            raise RuntimeError("provider unavailable")
        return TableMatchingResponse(pairs=[TablePairDecision(source_table=name, target_table=name,
                                                               confidence_score=0.9) for name in user_prompt])

    monkeypatch.setattr(generate_pairs, "build_table_matching_user_prompt", prompt)
    monkeypatch.setattr(generate_pairs, "run_structured_table_matching", matcher)
    result = node_generate_pairs({"source_tables": tables, "target_tables": tables, "use_ai": True,
                                  "ontology_graph_evidence": ["Payroll account"], "batch_size": 6,
                                  "pair_progress": lambda pairs: discovered.append(len(pairs)),
                                  "batch_progress": lambda done, total: progress.append((done, total))})
    assert len(calls) == 25
    assert discovered == [6] * 25
    assert progress[0] == (6, 150) and progress[-1] == (150, 150)
    assert result["batch_summary"] == {"batch_size": 6, "model_batches": 24, "structural_batches": 1}
    assert len(result["pairs"]) == 150
    assert all(pair["source_table"] == pair["target_table"] for pair in result["pairs"])


def test_workflow_reports_rule_based_progress_without_a_model(monkeypatch):
    from app.agents.table_matching_agent.graph import table_matching_graph
    from app.agents.table_matching_agent.nodes import generate_pairs

    monkeypatch.setattr(generate_pairs, "run_structured_table_matching", lambda **_: pytest.fail("AI is disabled"))
    tables = [{"name": "customers", "columns": [{"name": "id"}]}]
    progress = []
    result = table_matching_graph.invoke({"source_tables": tables, "target_tables": tables, "use_ai": False,
                                          "batch_progress": lambda done, total: progress.append((done, total))})
    assert progress == [(1, 1)]
    assert result["pairs"][0]["target_table"] == "customers"


def test_selected_pair_analysis_preserves_scope_when_model_skips_or_invents_pairs(monkeypatch):
    from app.agents.table_matching_agent.nodes import generate_pairs

    sources = [{"name": name, "columns": [{"name": "id"}]} for name in ("first", "second", "extra")]
    targets = [{"name": "target", "columns": [{"name": "id"}]}]
    monkeypatch.setattr(generate_pairs, "run_structured_table_matching", lambda **_: TableMatchingResponse(pairs=[
        TablePairDecision(source_table="first", target_table="target", confidence_score=0.85),
        TablePairDecision(source_table="extra", target_table="target", confidence_score=0.99),
    ]))
    result = node_generate_pairs({"source_tables": sources, "target_tables": targets, "min_confidence": 0,
                                  "selected_pair_sources": {"target": ["first", "second"]}})
    assert {pair["source_table"] for pair in result["pairs"]} == {"first", "second"}
    assert result["pairs"][0]["confidence_score"] == 0.85


def test_table_pair_decision_pydantic_schema():
    """Verify that TablePairDecision validates and clamps fields properly."""
    decision = TablePairDecision(
        source_table="legacy_customers",
        target_table="dim_customers",
        confidence_score=1.2,  # Should clamp to 1.0
        rationale="Customer table alignment",
        matched_concepts=["Customer"],
    )
    assert decision.confidence_score == 1.0
    assert decision.source_table == "legacy_customers"
    assert decision.target_table == "dim_customers"


def test_table_matching_response_pydantic_schema():
    """Verify that TableMatchingResponse parses valid structured output."""
    resp = TableMatchingResponse(
        pairs=[
            TablePairDecision(
                source_table="legacy_customers",
                target_table="dim_customers",
                confidence_score=0.92,
                rationale="Matches customer entities.",
            ),
            TablePairDecision(
                source_table="legacy_orders",
                target_table="fct_orders",
                confidence_score=0.89,
                rationale="Matches order facts.",
            ),
        ],
        overall_confidence=0.905,
        reasoning_summary="Strict LLM schema alignment.",
    )
    assert len(resp.pairs) == 2
    assert resp.overall_confidence == pytest.approx(0.905)


def test_node_generate_pairs_strictly_llm():
    """Verify that node_generate_pairs uses LLM output strictly without deterministic fallback."""
    mock_response = TableMatchingResponse(
        pairs=[
            TablePairDecision(
                source_table="legacy_customers",
                target_table="dim_customers",
                confidence_score=0.95,
                rationale="Direct customer entity match from LLM.",
            )
        ],
        overall_confidence=0.95,
        reasoning_summary="LLM reasoning.",
    )

    with patch(
        "app.agents.table_matching_agent.nodes.generate_pairs.run_structured_table_matching",
        return_value=mock_response,
    ):
        state: TableMatchingState = {
            "source_tables": [
                {"name": "legacy_customers", "columns": [{"name": "id"}]},
                {"name": "unmatched_source", "columns": [{"name": "id"}]},
            ],
            "target_tables": [
                {"name": "dim_customers", "columns": [{"name": "customer_id"}]},
                {"name": "dim_stores", "columns": [{"name": "store_id"}]},
            ],
            "min_confidence": 0.50,
            "use_ai": True,
            "stage": "init",
        }

        result = node_generate_pairs(state)
        pairs = result.get("pairs", [])
        # Only the pair from the LLM should exist. No deterministic injection for unmatched_source!
        assert len(pairs) == 1
        assert pairs[0]["source_table"] == "legacy_customers"
        assert pairs[0]["target_table"] == "dim_customers"
        assert pairs[0]["confidence_score"] == 0.95
        assert pairs[0]["rules_applied"] == ["llm_semantic_matcher"]
