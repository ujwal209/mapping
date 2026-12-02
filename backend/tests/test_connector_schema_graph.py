from unittest.mock import MagicMock

from app.api.routers import systems
from app.sdk.connectors.relational import RelationalConnector
from app.sdk.connectors.supabase_connector import SupabaseConnector


def test_schema_graph_and_table_details_preserve_composite_sqlite_foreign_keys(monkeypatch):
    connector = RelationalConnector()
    connection = connector._connect()
    try:
        connection.executescript("""
            CREATE TABLE parent (
                tenant_id TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (code, tenant_id)
            );
            CREATE TABLE child (
                tenant_id TEXT NOT NULL, parent_code TEXT NOT NULL,
                status TEXT DEFAULT 'active' CHECK (length(status) > 0),
                UNIQUE (tenant_id, parent_code),
                FOREIGN KEY (parent_code, tenant_id) REFERENCES parent ON DELETE CASCADE
            );
        """)
        monkeypatch.setattr(systems, "_browser_system", lambda *_: object())
        monkeypatch.setattr(systems, "_resolve_connector", lambda *_: connector)
        auth = MagicMock(tenant_id="tenant")

        graph = systems.get_schema_graph("sqlite", auth)
        assert graph["coverage"] == "sqlite"
        assert {table["name"] for table in graph["tables"]} == {"child", "parent"}
        edge, = graph["relationships"]
        assert edge["table"] == "child"
        assert edge["referenced_table"] == "parent"
        assert edge["columns"] == ["parent_code", "tenant_id"]
        assert edge["referenced_columns"] == ["code", "tenant_id"]
        assert edge["on_delete"] == "CASCADE"

        table = systems.get_table_schema("sqlite", "child", auth)
        assert {item["kind"] for item in table["constraints"]} == {"FOREIGN KEY", "UNIQUE"}
        assert "CHECK (length(status) > 0)" in table["definition"]
        assert table["columns"][0]["nullable"] is False
        assert table["columns"][2]["default"] == "'active'"
    finally:
        connector._DBS.pop(connector._endpoint_key).close()


def test_supabase_graph_reads_openapi_without_counting_or_guessing_keys(monkeypatch):
    connector = SupabaseConnector({"url": "https://example.test"})
    connector.rest_url = "https://example.test/rest/v1"
    connector.use_postgres_wire = False
    count = MagicMock(side_effect=AssertionError("Schema graph should not count rows"))
    monkeypatch.setattr(connector, "_exact_count", count)
    response = MagicMock(status_code=200)
    response.json.return_value = {"definitions": {
        "child": {"properties": {
            "id": {"type": "integer"},
            "parent_id": {"description": "Note:\nThis is a Foreign Key.<fk table='parent' column='code'/>"},
        }},
        "parent": {"properties": {"code": {"description": "Note:\nThis is a Primary Key.<pk/>"}}},
    }}
    http_client = MagicMock()
    http_client.return_value.__enter__.return_value.get.return_value = response
    monkeypatch.setattr("app.sdk.connectors.supabase_connector.httpx.Client", http_client)

    tables, coverage = systems._schema_metadata(connector)
    assert coverage == "openapi"
    assert not tables["child"]["columns"][0]["is_pk"]
    assert tables["child"]["constraints"] == [{
        "kind": "FOREIGN KEY", "columns": ["parent_id"],
        "referenced_table": "parent", "referenced_columns": ["code"],
    }]
    assert tables["parent"]["constraints"] == [{"kind": "PRIMARY KEY", "columns": ["code"]}]
    count.assert_not_called()


def test_catalog_names_keep_cross_schema_targets_unambiguous():
    connector = MagicMock(spec=["schema_tables", "schema_constraints", "list_tables"])
    connector.schema_tables.return_value = [
        {"name": "orders", "database": "public", "columns": []},
        {"name": "customers", "database": "public", "columns": []},
    ]
    connector.schema_constraints.return_value = [{
        "kind": "FOREIGN KEY", "name": "billing_customer", "table_name": "orders",
        "columns": ["customer_id"], "referenced_table": "customers",
        "referenced_schema": "private", "referenced_columns": ["id"],
    }]

    tables, coverage = systems._schema_metadata(connector)
    assert coverage == "catalog"
    assert tables["orders"]["constraints"][0]["referenced_table"] == "private.customers"


def test_supabase_prefers_postgres_catalog_even_when_rest_handles_row_reads(monkeypatch):
    connector = SupabaseConnector({"url": "https://example.test"})
    connector.use_postgres_wire = False
    pg = MagicMock()
    pg.list_tables.return_value = [{"name": "child", "columns": []}]
    pg.schema_constraints.return_value = [{
        "table_name": "child", "name": "required_code", "kind": "CHECK", "columns": ["code"],
        "definition": "CHECK (length(code) > 0)",
    }]
    monkeypatch.setattr(connector, "_pg_connector", pg)
    rest_list = MagicMock()
    monkeypatch.setattr(connector, "list_tables", rest_list)

    tables, coverage = systems._schema_metadata(connector)
    assert coverage == "catalog"
    assert tables["child"]["constraints"][0]["kind"] == "CHECK"
    rest_list.assert_not_called()
