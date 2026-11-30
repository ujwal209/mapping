from types import SimpleNamespace

import pytest

from app.api.routers import systems
from app.core.errors import PlatformException
from app.sdk.connectors.supabase_connector import SupabaseConnector


def test_truncate_requires_exact_name_and_calls_only_the_selected_table(monkeypatch):
    calls = []
    system = SimpleNamespace(system_id="connector")
    auth = SimpleNamespace(tenant_id="tenant")
    monkeypatch.setattr(systems, "_browser_system", lambda system_id, context: system)
    monkeypatch.setattr(systems, "_resolve_connector",
                        lambda tenant, selected: SimpleNamespace(truncate_table=calls.append))

    with pytest.raises(PlatformException, match="Confirm the exact table name"):
        systems.truncate_connector_table("connector", "mara", systems.TruncateTableRequest(confirmation="mar"), auth)
    assert calls == []
    result = systems.truncate_connector_table("connector", "mara", systems.TruncateTableRequest(confirmation="mara"), auth)
    assert result["status"] == "TRUNCATED"
    assert calls == ["mara"]


def test_rest_only_supabase_does_not_issue_destructive_request():
    connector = SupabaseConnector({"url": "https://example.invalid"})
    with pytest.raises(NotImplementedError, match="PostgreSQL database connection"):
        connector.truncate_table("mara")
