"""
FastAPI End-to-End API Test Suite.
Tests API Gateway behaviors:
- X-Correlation-Id header handling & propagation (Section 6)
- Idempotency-Key reuse & HTTP 409 conflict detection (Section 6)
- Standard Error Envelopes (Section 6)
- Groq pool telemetry
- End-to-end bootstrap and migration run via REST APIs
"""

from unittest.mock import MagicMock

import pytest
from fastapi.testclient import TestClient
from pymongo.errors import ServerSelectionTimeoutError

from app.api.routers import projects
from app.core.security import AuthContext, Role
from app.db import mongo
from app.main import app
from app.models.canonical import Project


@pytest.fixture
def client():
    return TestClient(app)


def test_health_endpoint(client):
    res = client.get("/api/v1/health")
    assert res.status_code == 200
    assert "status" in res.json()


def test_project_page_recovers_after_mongo_fails_at_startup(client, monkeypatch):
    clock = 100.0
    connection = MagicMock()
    connection.admin.command.side_effect = [
        ServerSelectionTimeoutError("MongoDB unavailable"),
        {"ok": 1},
    ]
    connect = MagicMock(return_value=connection)
    monkeypatch.setattr(mongo, "MongoClient", connect)
    monkeypatch.setattr(mongo, "monotonic", lambda: clock)
    monkeypatch.setattr(mongo.settings, "MONGODB_URI", "mongodb://localhost:27017")
    monkeypatch.setattr(mongo.settings, "MONGODB_USERNAME", None)
    monkeypatch.setattr(mongo.settings, "MONGODB_PASSWORD", None)
    manager = mongo.MongoDBManager()
    monkeypatch.setattr(projects, "mongo_manager", manager)
    monkeypatch.setitem(
        app.dependency_overrides,
        projects.get_auth_context,
        lambda: AuthContext(tenant_id="tenant-recovery", user_id="tester", role=Role.ADMIN),
    )

    collection = connection[mongo.settings.DB_NAME]["projects"]
    project = Project(name="Persisted project", tenant_id="tenant-recovery", created_by="tester")
    collection.count_documents.return_value = 1
    collection.find.return_value.sort.return_value.skip.return_value.limit.return_value = [project.model_dump()]

    path = "/api/v1/projects/page?page=1&size=25&status=CURRENT&search="
    unavailable = client.get(path)
    assert unavailable.status_code == 503
    assert unavailable.json()["retryable"] is True
    assert connection.admin.command.call_count == 1

    clock += mongo._CONNECT_RETRY_SECONDS
    recovered = client.get(path)
    assert recovered.status_code == 200, recovered.text
    assert recovered.json()["total"] == 1
    assert recovered.json()["items"][0]["project_id"] == project.project_id
    assert collection.count_documents.call_args.args[0]["tenant_id"] == "tenant-recovery"
    assert connection.admin.command.call_count == 2
    connect.assert_called_once()


def test_correlation_id_propagation(client):
    """Verify X-Correlation-Id is returned on responses (Section 6)."""
    custom_corr_id = "corr-test-123456"
    res = client.get("/api/v1/health", headers={"X-Correlation-Id": custom_corr_id})
    assert res.status_code == 200
    assert res.headers.get("X-Correlation-Id") == custom_corr_id


def test_idempotency_key_behavior(client):
    """
    Verify Idempotency-Key:
    - Same payload returns cached response
    - Different payload returns HTTP 409 Conflict (Section 6)
    """
    key = "idem-key-test-999"
    payload_1 = {"name": "Test Project 1", "description": "Original"}
    payload_2 = {"name": "Test Project 2", "description": "Different"}

    # 1. First creation
    res1 = client.post("/api/v1/projects", json=payload_1, headers={"Idempotency-Key": key})
    assert res1.status_code == 201
    proj_id = res1.json()["project_id"]

    # 2. Replay with identical payload -> returns original operation
    res2 = client.post("/api/v1/projects", json=payload_1, headers={"Idempotency-Key": key})
    assert res2.status_code == 201
    assert res2.json()["project_id"] == proj_id

    # 3. Replay with DIFFERENT payload -> returns HTTP 409 Conflict
    res3 = client.post("/api/v1/projects", json=payload_2, headers={"Idempotency-Key": key})
    assert res3.status_code == 409
    error_body = res3.json()
    assert error_body["code"] == "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
    assert error_body["category"] == "CONFLICT"


def test_groq_pool_api(client):
    """Verify Groq pool metrics endpoint returns masked keys (TA-008)."""
    res = client.get("/api/v1/ai/groq-pool")
    assert res.status_code == 200
    data = res.json()
    assert "total_keys" in data
    assert "active_keys_metrics" in data
    for m in data["active_keys_metrics"]:
        assert "gsk_" in m["key_masked"]
        assert "..." in m["key_masked"]


def test_full_bootstrap_and_run_lifecycle(client):
    """
    Full end-to-end integration test via API:
    Bootstrap -> Proposal -> Approval -> Build Rule Pkg -> Create Manifest -> Run -> Sign-off -> Lineage
    """
    # 1. Bootstrap mock data
    boot_res = client.post("/api/v1/bootstrap/mock-seed?scenario=crm")
    assert boot_res.status_code == 201
    boot_data = boot_res.json()
    project_id = boot_data["project_id"]
    wave_id = boot_data["wave_id"]
    src_ds_id = boot_data["source_dataset_id"]
    tgt_ds_id = boot_data["target_dataset_id"]
    ont_id = boot_data["ontology_version_id"]

    # 2. Generate Mapping Proposals (deterministic fallback for speed in tests)
    prop_res = client.post(
        f"/api/v1/mapping-sets/{project_id}/proposals",
        json={
            "source_dataset_id": src_ds_id,
            "target_dataset_id": tgt_ds_id,
            "use_ai": False,
        },
    )
    assert prop_res.status_code == 201
    mapping_set = prop_res.json()
    mapping_id = mapping_set["mapping_version_id"]

    # 3. Approve Mapping Version
    appr_res = client.post(
        f"/api/v1/mapping-sets/{mapping_id}/versions/1.0.0/approve",
        json={"actor": "lead-approver@company.com", "comments": "Approved"},
    )
    assert appr_res.status_code == 200
    assert appr_res.json()["status"] == "APPROVED"

    # 4. Build Rule Package
    rule_res = client.post(
        f"/api/v1/rule-packages/{mapping_id}/build",
        json={"mapping_version_id": mapping_id, "semantic_version": "1.0.0"},
    )
    assert rule_res.status_code == 201
    rule_pkg = rule_res.json()
    rule_pkg_id = rule_pkg["rule_package_id"]
    assert rule_pkg["signature"] is not None

    # 5. Create Run Manifest (Pins versions - TA-001)
    man_res = client.post(
        f"/api/v1/waves/{wave_id}/manifests",
        json={
            "project_id": project_id,
            "ontology_version_id": ont_id,
            "mapping_version_id": mapping_id,
            "rule_package_id": rule_pkg_id,
            "source_dataset_id": src_ds_id,
            "target_dataset_id": tgt_ds_id,
        },
    )
    assert man_res.status_code == 201
    manifest = man_res.json()
    manifest_id = manifest["manifest_id"]
    assert manifest["manifest_hash"] is not None

    # 6. Start Run
    run_res = client.post(f"/api/v1/manifests/{manifest_id}/runs")
    assert run_res.status_code == 202
    run_info = run_res.json()
    run_id = run_info["run_id"]
    assert run_id is not None

    # 7. Check Run Status & Evidence
    evidence_res = client.get(f"/api/v1/runs/{run_id}/evidence")
    assert evidence_res.status_code == 200
    evidence = evidence_res.json()
    assert "evidence_hash" in evidence

    # 8. Sign-off Run (Locks evidence hash & purges staging - TA-007)
    signoff_res = client.post(
        f"/api/v1/runs/{run_id}/signoff",
        json={"actor": "business-director@company.com", "comments": "Cutover approved"},
    )
    assert signoff_res.status_code == 200
    assert signoff_res.json()["state"] == "SIGNED_OFF"

    # 9. Verify Lineage Trace (TA-012)
    # The CRM dataset has client_id "CL-1001" in the first record
    lineage_res = client.get(f"/api/v1/runs/{run_id}/lineage/CL-1001")
    assert lineage_res.status_code == 200
    lineage = lineage_res.json()
    assert lineage["run_id"] == run_id
    assert lineage["mapping_version_id"] == mapping_id
    assert lineage["rule_package_id"] == rule_pkg_id


def test_project_activity_returns_only_scoped_run_summaries(monkeypatch):
    from types import SimpleNamespace
    from app.api.routers import projects
    from app.models.migration import MigrationRun

    auth = SimpleNamespace(tenant_id="tenant")
    seen = []
    monkeypatch.setattr(projects, "get_project", lambda project_id, auth: seen.append(project_id))
    monkeypatch.setattr(projects.mongo_manager, "get_collection", lambda *_: None)
    runs = [MigrationRun(name=f"Run {i}", state="FAILED" if i == 0 else "COMPLETED") for i in range(7)]

    def list_runs(tenant_id, *, project_id):
        assert (tenant_id, project_id) == ("tenant", "project")
        return runs

    monkeypatch.setattr(projects.store, "list_migration_runs", list_runs)
    result = projects.get_project_migration_activity("project", auth)
    assert seen == ["project"]
    assert result["states"] == {"FAILED": 1, "COMPLETED": 6}
    assert [run["run_id"] for run in result["recent"]] == [run.run_id for run in runs[:5]]
    assert "error_records" not in result["recent"][0]


def test_audit_captures_verified_actor_and_omits_request_values(client, monkeypatch):
    from app.api.middleware import auth_rbac, request_audit
    from app.api.routers import audit
    from app.core.security import create_access_token

    monkeypatch.setattr(auth_rbac.store, "ensure_tenant", lambda *_: None)
    monkeypatch.setattr(audit.project_service, "require_workspace", lambda *_: None)
    events = []
    activity = []
    monkeypatch.setattr(request_audit, "_record_personal_activity", lambda *args: activity.append(args))
    monkeypatch.setattr(request_audit.audit_service, "log_event", lambda *args, **kwargs: events.append((args, kwargs)))

    response = client.post("/api/v1/workspace/project-switch?debug=PRIVATE_TOKEN", headers={
        "Authorization": "Bearer " + create_access_token({"sub": "usr-real", "tenant_id": "tenant-real", "role": "Analyst",
                                                         "email": "person@example.com"}),
        "X-User-Id": "usr-spoofed",
        "X-Correlation-Id": "corr-audit-test",
    }, json={"project_id": "project-1"})
    assert response.status_code == 204
    assert len(events) == 1
    assert [(entry[0].user_id, entry[1], entry[2]) for entry in activity] == [("usr-real", "record_project_switch", 204)]
    args, details = events[0]
    assert args[:2] == ("tenant-real", "usr-real")
    assert args[3:5] == ("/workspace/project-switch", "corr-audit-test")
    assert details["metadata"]["project_id"] == "project-1"
    assert "PRIVATE_TOKEN" not in str(events)
    assert "person@example.com" not in str(events)

    denied = client.get("/api/v1/audit/events/page", headers={"X-User-Role": "Admin"})
    assert denied.status_code == 401
    assert len(events) == 2
    assert events[-1][0][:2] == ("tenant-default", "unverified")
    assert events[-1][1]["metadata"]["status"] == 401

    monkeypatch.setattr(audit, "_read_events", lambda *_, **__: {"items": [], "has_more": False})
    analyst = create_access_token({"sub": "usr-real", "tenant_id": "tenant-real", "role": "Analyst"})
    admin = create_access_token({"sub": "usr-admin", "tenant_id": "tenant-real", "role": "Admin"})
    for path in ("/api/v1/audit/events", "/api/v1/audit/events/page"):
        assert client.get(path, headers={"Authorization": f"Bearer {analyst}", "X-User-Role": "Admin"}).status_code == 403
        assert client.get(path, headers={"Authorization": f"Bearer {admin}"}).status_code == 200
    assert client.post("/api/v1/audit/project-switch", headers={"Authorization": f"Bearer {analyst}"},
                       json={"project_id": "project-1"}).status_code == 404


def test_personal_activity_reads_only_own_separate_records(monkeypatch):
    from app.api.routers import audit

    collection = MagicMock()
    cursor = collection.find.return_value.sort.return_value.skip.return_value.limit.return_value.max_time_ms.return_value
    cursor.__iter__.return_value = iter([{"activity_id": "one", "action": "update_project", "timestamp": 1, "status": 200}])

    def get_collection(name):
        assert name == "user_activity"
        return collection

    monkeypatch.setattr(audit.mongo_manager, "get_collection", get_collection)
    result = audit.user_activity(1, AuthContext(tenant_id="tenant", user_id="owner", role=Role.ANALYST))
    scope, projection = collection.find.call_args.args
    assert scope == {"tenant_id": "tenant", "user_id": "owner"}
    assert set(projection) == {"_id", "activity_id", "action", "timestamp", "status"}
    assert result["items"][0]["activity_id"] == "one"



def test_logs_accept_legacy_signed_sessions_without_promoting_headers(client, monkeypatch):
    from types import SimpleNamespace
    from app.api.middleware import auth_rbac, request_audit
    from app.api.routers import audit
    from app.core.security import create_access_token, create_email_token

    monkeypatch.setattr(auth_rbac.store, "ensure_tenant", lambda *_: None)
    monkeypatch.setattr(auth_rbac.store, "get_user_by_id", lambda user_id: SimpleNamespace(
        tenant_id="stored-tenant", is_active=True, role="analyst", email="test@example.com",
    ) if user_id == "legacy-user" else None)
    monkeypatch.setattr(request_audit.audit_service, "log_event", lambda *_, **__: None)
    collection = MagicMock()
    monkeypatch.setattr(audit.mongo_manager, "get_collection", lambda name: collection if name == "user_activity" else None)

    def headers(claims):
        return {"Authorization": "Bearer " + create_access_token(claims), "X-User-Role": "Admin", "X-Tenant-Id": "header-tenant"}

    legacy = headers({"sub": "legacy-user"})
    assert client.get("/api/v1/logs", headers=legacy).status_code == 200
    assert collection.find.call_args.args[0] == {"tenant_id": "stored-tenant", "user_id": "legacy-user"}
    assert client.get("/api/v1/audit/events/page", headers=legacy).status_code == 403

    no_role = headers({"sub": "current-user", "tenant_id": "signed-tenant"})
    assert client.get("/api/v1/logs", headers=no_role).status_code == 200
    assert client.get("/api/v1/audit/events/page", headers=no_role).status_code == 403

    recovery = client.get("/api/v1/logs", headers={"Authorization": "Bearer " + create_email_token("a@example.com", token_type="reset")})
    assert recovery.status_code == 403
    invalid = client.get("/api/v1/logs", headers={"Authorization": "Bearer invalid"})
    assert invalid.status_code == 401 and invalid.json()["code"] == "INVALID_SESSION"


def test_render_readiness_checks_mongo(client, monkeypatch):
    from app.api.routers import health

    database = MagicMock()
    monkeypatch.setattr(health.mongo_manager, "get_database", lambda: database)
    assert client.get("/api/v1/ready").json() == {"status": "ready"}
    database.command.assert_called_once_with("ping")
    database.command.side_effect = ServerSelectionTimeoutError("unreachable")
    assert client.get("/api/v1/ready").status_code == 503
    assert client.get("/api/v1/health").status_code == 200


def test_render_production_requires_auth_and_filters_cors(client, monkeypatch):
    from app.core.config import Settings
    from app.api.middleware import auth_rbac

    config = Settings(_env_file=None, ENVIRONMENT="production", DEBUG=False,
                      MONGODB_URI="mongodb://example:password@localhost/mapping",
                      JWT_SECRET="x" * 40, FRONTEND_URL="https://studio.example.com",
                      CORS_ALLOW_ALL_ORIGINS=False,
                      CORS_ORIGINS="http://localhost:3000, https://another.example.com")
    config.validate_production_readiness()
    assert config.allowed_cors_origins == ["https://studio.example.com", "https://another.example.com"]
    response = client.options("/api/v1/projects", headers={
        "Origin": "https://browser.example.com", "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization, Content-Type",
    })
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
    assert "access-control-allow-credentials" not in response.headers
    monkeypatch.setattr(auth_rbac, "settings", config)
    denied = client.get("/api/v1/projects", headers={"X-User-Role": "Admin"})
    assert denied.status_code == 401


def test_render_restart_marks_inflight_runs_and_protects_unknown_writes(tmp_path, monkeypatch):
    from app.services import deployment

    runs = MagicMock()
    monkeypatch.setenv("MIGRATION_SPOOL_DIR", str(tmp_path / "spool"))
    monkeypatch.setattr(deployment.settings, "RECOVER_INTERRUPTED_MIGRATIONS", True)
    monkeypatch.setattr(deployment.mongo_manager, "get_collection", lambda _: runs)
    deployment.prepare_production()
    query, update = runs.update_many.call_args.args
    states = query["$or"][0]["state"]["$in"]
    assert "LOADING" in states and "AWAITING_LOAD_REVIEW" not in states
    assert update[0]["$set"]["state"] == "FAILED"
    assert "$ifNull" in update[0]["$set"]["load_started_at"]
    assert (tmp_path / "spool").is_dir()


def test_render_free_blueprint_uses_ephemeral_staging():
    from pathlib import Path
    from yaml import safe_load

    blueprint = Path(__file__).resolve().parents[2] / "render.yaml"
    service = safe_load(blueprint.read_text(encoding="utf-8-sig"))["services"][0]
    env = {item["key"]: item.get("value") for item in service["envVars"]}
    assert service["plan"] == "free"
    assert "disk" not in service
    assert "--workers 1" in service["startCommand"]
    assert env["MIGRATION_SPOOL_DIR"].startswith("/tmp/")
    assert env["RECOVER_INTERRUPTED_MIGRATIONS"] == "false"
    assert env["EMAIL_TRANSPORT"] == "resend"


def test_render_free_email_uses_https(client, monkeypatch):
    from app.services import email_service

    monkeypatch.setattr(email_service.settings, "EMAIL_TRANSPORT", "resend")
    monkeypatch.setattr(email_service.settings, "RESEND_API_KEY", "fake-key")
    monkeypatch.setattr(email_service.settings, "RESEND_FROM_EMAIL", "noreply@example.com")
    send = MagicMock()
    monkeypatch.setattr(email_service.httpx, "post", send)
    message = email_service.EmailService()
    assert message._send_email("recipient@example.com", "Subject", "Text", "<p>Text</p>")
    assert send.call_args.args == ("https://api.resend.com/emails",)
    assert send.call_args.kwargs["json"]["to"] == ["recipient@example.com"]


def test_http_monitor_head_endpoints(client, monkeypatch):
    from app.api.routers import health

    database = MagicMock()
    monkeypatch.setattr(health.mongo_manager, "get_database", lambda: database)

    for path in ("/", "/api/v1/health", "/api/v1/ready"):
        result = client.head(path, headers={"User-Agent": "UptimeRobot/2.0"})
        assert result.status_code == 200
        assert result.content == b""
    database.command.assert_called_once_with("ping")

    database.command.side_effect = ServerSelectionTimeoutError("unreachable")
    result = client.head("/api/v1/ready")
    assert result.status_code == 503
    assert result.content == b""
    assert client.head("/api/v1/health").status_code == 200


def test_render_defaults_to_https_email_transport(monkeypatch):
    from app.core.config import Settings

    monkeypatch.setenv("RENDER", "true")
    monkeypatch.delenv("EMAIL_TRANSPORT", raising=False)
    config = Settings(_env_file=None)
    assert config.EMAIL_TRANSPORT == "resend"


def test_http_response_reports_app_and_audit_timings(client):
    response = client.get("/api/v1/health")
    assert response.status_code == 200
    timing = response.headers["server-timing"]
    assert "app;dur=" in timing and "audit;dur=" in timing


def test_email_service_submits_via_https_relay(monkeypatch):
    from app.services import email_service

    monkeypatch.setattr(email_service.settings, "EMAIL_TRANSPORT", "relay")
    monkeypatch.setattr(email_service.settings, "MAIL_RELAY_URL", "https://relay.example.com/api/send")
    monkeypatch.setattr(email_service.settings, "MAIL_RELAY_KEY", "x" * 32)
    submit = MagicMock()
    submit.return_value.json.return_value = {"accepted": True}
    monkeypatch.setattr(email_service.httpx, "post", submit)
    service = email_service.EmailService()
    assert service._send_email("user@example.com", "Subject", "Text", "<p>Text</p>")
    assert submit.call_args.args == ("https://relay.example.com/api/send",)
    assert submit.call_args.kwargs["headers"] == {"Authorization": "Bearer " + "x" * 32}
    assert submit.call_args.kwargs["json"]["to"] == "user@example.com"
    assert "from" not in submit.call_args.kwargs["json"]
    submit.return_value.json.return_value = {"accepted": False}
    assert not service._send_email("user@example.com", "Subject", "Text", "<p>Text</p>")


def test_unverified_signup_and_login_require_email_verification(client, monkeypatch):
    from app.api.middleware import request_audit
    from app.core.security import create_access_token, hash_password
    from app.db.store import store
    from app.models.canonical import User

    credentials = {"email": "pending@example.com", "password": "StrongPassword123!"}
    user = User(
        email=credentials["email"],
        hashed_password=hash_password(credentials["password"]),
        full_name="Pending User",
        tenant_id="tenant-test",
        is_verified=False,
    )
    monkeypatch.setattr(request_audit.audit_service, "log_event", lambda *args, **kwargs: None)
    monkeypatch.setattr(request_audit, "_record_personal_activity", lambda *args: None)
    monkeypatch.setattr(store, "get_user_by_email", lambda email: user if email == user.email else None)
    signup = client.post("/api/v1/auth/signup", json={**credentials, "full_name": user.full_name})
    assert signup.status_code == 409
    assert signup.json()["code"] == "EMAIL_VERIFICATION_REQUIRED"

    login = client.post("/api/v1/auth/login", json=credentials)
    assert login.status_code == 403
    assert login.json()["code"] == "EMAIL_VERIFICATION_REQUIRED"
    assert "access_token" not in login.json()

    wrong_password = client.post("/api/v1/auth/login", json={**credentials, "password": "WrongPassword123!"})
    assert wrong_password.status_code == 401

    stale_token = create_access_token({
        "sub": user.user_id,
        "tenant_id": user.tenant_id,
        "role": user.role,
        "is_verified": False,
    })
    headers = {"Authorization": f"Bearer {stale_token}"}
    assert client.get("/api/v1/projects", headers=headers).status_code == 401
    assert client.get("/api/v1/auth/me", headers=headers).status_code == 401

    user.is_verified = True
    assert client.post("/api/v1/auth/login", json=credentials).json()["access_token"]
    duplicate = client.post("/api/v1/auth/signup", json={**credentials, "full_name": user.full_name})
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "USER_ALREADY_EXISTS"


def test_verification_responses_require_email_acceptance_and_hide_codes(client, monkeypatch):
    from app.api.middleware import request_audit
    from app.core.config import settings
    from app.db.store import store
    from app.services.email_service import email_service

    monkeypatch.setattr(request_audit.audit_service, "log_event", lambda *args, **kwargs: None)
    monkeypatch.setattr(request_audit, "_record_personal_activity", lambda *args: None)
    monkeypatch.setattr(settings, "ENVIRONMENT", "development")
    monkeypatch.setattr(store, "ensure_tenant", lambda *args: None)

    users = {}

    def save_user(user):
        users[user.email] = user
        return user

    monkeypatch.setattr(store, "get_user_by_email", users.get)
    monkeypatch.setattr(store, "save_user", save_user)
    payload = {"email": "pending@example.com", "password": "StrongPassword123!", "full_name": "Pending User"}

    monkeypatch.setattr(type(settings), "email_configured", property(lambda _: False))
    unavailable = client.post("/api/v1/auth/signup", json=payload)
    assert unavailable.status_code == 503
    assert unavailable.json()["code"] == "EMAIL_UNAVAILABLE"
    assert not users

    monkeypatch.setattr(type(settings), "email_configured", property(lambda _: True))
    send = MagicMock(side_effect=[False, False, True, True])
    monkeypatch.setattr(email_service, "send_verification_email", send)

    failed = client.post("/api/v1/auth/signup", json=payload)
    assert failed.status_code == 503
    assert failed.json()["code"] == "EMAIL_DELIVERY_FAILED"

    resend_path = "/api/v1/auth/resend-verification"
    email = {"email": payload["email"]}
    failed_resend = client.post(resend_path, json=email)
    assert failed_resend.status_code == 503
    assert failed_resend.json()["code"] == "EMAIL_DELIVERY_FAILED"

    resent = client.post(resend_path, json=email)
    assert resent.status_code == 200
    assert "verification_token" not in resent.json()
    assert send.call_args.args[1] == users[payload["email"]].verification_token

    fresh_signup = client.post("/api/v1/auth/signup", json={**payload, "email": "another@example.com"})
    assert fresh_signup.status_code == 201
    assert "verification_token" not in fresh_signup.json()
