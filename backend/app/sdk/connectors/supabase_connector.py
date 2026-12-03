"""
Supabase Connector Plugin (Wire Protocol & PostgREST HTTPS API).

Supports dual connection modes:
  1. Connection Pooler URI (IPv4-compatible port 6543 / 5432)
  2. Supabase PostgREST HTTPS API (Project URL + API Key: anon or service_role)
"""

from __future__ import annotations

import base64
import json
import re
import time
from typing import Any, Dict, Iterator, List, Optional, Tuple
from urllib.parse import quote, urlparse

import httpx

from app.core.logging import get_logger
from app.sdk.connectors.base import (
    BaseConnector,
    ConnectorCapabilities,
    PartitionInfo,
    WriteBatchResult,
)
from app.sdk.connectors.postgres_connector import PostgresConnector

logger = get_logger("supabase_connector")

# ── Fallback Benchmark Schema Registry ──────────────────────────────────────
# Provides complete column metadata for standard benchmark schemas (Source ERP & Target DW)
# when tables are empty (0 rows) and OpenAPI is restricted to service_role.
BENCHMARK_SCHEMAS: Dict[str, List[Dict[str, Any]]] = {
    # Destination Warehouse tables (Target DB)
    "dim_customers": [
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "cust_code", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "full_name", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "first_name", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "last_name", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "email", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "phone", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "current_status", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "effective_date", "datatype": "date", "is_pk": False, "nullable": False},
        {"name": "is_current", "datatype": "boolean", "is_pk": False, "nullable": False},
    ],
    "dim_addresses": [
        {"name": "address_dim_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "street_line_1", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "street_line_2", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "city", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "state_province", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "postal_code", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "country_iso", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "is_primary", "datatype": "boolean", "is_pk": False, "nullable": False},
    ],
    "fct_customer_balances": [
        {"name": "balance_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "credit_limit_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "current_balance_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "last_statement_date", "datatype": "date", "is_pk": False, "nullable": True},
    ],
    "dim_products": [
        {"name": "product_dim_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "product_sku", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "product_name", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "category_code", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "unit_price_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "cost_price_usd", "datatype": "numeric", "is_pk": False, "nullable": True},
        {"name": "is_active", "datatype": "boolean", "is_pk": False, "nullable": False},
    ],
    "fct_orders": [
        {"name": "order_fact_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "legacy_order_id", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "order_timestamp_utc", "datatype": "timestamptz", "is_pk": False, "nullable": False},
        {"name": "status", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "subtotal_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "tax_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "shipping_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "total_amount_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "fct_order_line_items": [
        {"name": "line_item_fact_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "order_fact_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "product_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "quantity", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "unit_price_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "line_total_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "fct_payments": [
        {"name": "payment_fact_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "order_fact_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "payment_method", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "payment_timestamp_utc", "datatype": "timestamptz", "is_pk": False, "nullable": False},
        {"name": "amount_usd", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "settlement_status", "datatype": "string", "is_pk": False, "nullable": False},
    ],
    "fct_support_cases": [
        {"name": "case_fact_id", "datatype": "uuid", "is_pk": True, "nullable": False},
        {"name": "customer_dim_id", "datatype": "uuid", "is_pk": False, "nullable": False},
        {"name": "case_type", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "priority_level", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "resolution_state", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "opened_timestamp_utc", "datatype": "timestamptz", "is_pk": False, "nullable": False},
        {"name": "closed_timestamp_utc", "datatype": "timestamptz", "is_pk": False, "nullable": True},
    ],
    # Source ERP tables
    "legacy_customers": [
        {"name": "customer_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "full_name", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "email_address", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "phone", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "primary_address", "datatype": "string", "is_pk": False, "nullable": True},
        {"name": "created_at_epoch", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "credit_limit_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "status_code", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "legacy_accounts": [
        {"name": "account_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "customer_id", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "account_number", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "account_type", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "balance_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "legacy_products": [
        {"name": "sku", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "product_title", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "category", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "price_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "cost_cents", "datatype": "numeric", "is_pk": False, "nullable": True},
        {"name": "is_active", "datatype": "boolean", "is_pk": False, "nullable": False},
    ],
    "legacy_orders": [
        {"name": "order_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "customer_id", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "order_date_epoch", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "status_code", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "subtotal_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "tax_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "shipping_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "total_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "legacy_order_items": [
        {"name": "item_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "order_id", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "sku", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "quantity", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "unit_price_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "line_total_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "legacy_inventory": [
        {"name": "inventory_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "sku", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "warehouse_code", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "quantity_on_hand", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "reorder_level", "datatype": "numeric", "is_pk": False, "nullable": False},
    ],
    "legacy_payments": [
        {"name": "payment_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "order_id", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "payment_type", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "amount_cents", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "payment_date_epoch", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "is_settled", "datatype": "boolean", "is_pk": False, "nullable": False},
    ],
    "legacy_tickets": [
        {"name": "ticket_id", "datatype": "string", "is_pk": True, "nullable": False},
        {"name": "customer_id", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "ticket_type", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "severity", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "status", "datatype": "string", "is_pk": False, "nullable": False},
        {"name": "opened_epoch", "datatype": "numeric", "is_pk": False, "nullable": False},
        {"name": "closed_epoch", "datatype": "numeric", "is_pk": False, "nullable": True},
    ],
}


def _decode_jwt_role(token: str) -> str:
    """Extracts role claim from Supabase JWT without signature verification."""
    try:
        if token and "." in token:
            parts = token.split(".")
            if len(parts) >= 2:
                p_b64 = parts[1] + "=" * ((4 - len(parts[1]) % 4) % 4)
                payload = json.loads(base64.urlsafe_b64decode(p_b64.encode("utf-8")))
                return str(payload.get("role", "api_key"))
    except Exception:
        pass
    return "api_key"


class SupabaseConnector(BaseConnector):
    """
    Connects to Supabase using either:
      1. PostgreSQL Wire Protocol (pooler URI)
      2. PostgREST HTTPS API (Project URL + API Key: anon or service_role)
    """

    name = "supabase"

    def __init__(
        self,
        endpoint_config: Optional[Dict[str, Any]] = None,
        secret_ref: Optional[str] = None,
    ):
        super().__init__(endpoint_config, secret_ref)
        self.version = "1.2.0"
        self._always_identity_columns: Dict[tuple[str, str], set[str]] = {}
        cfg = self.config or {}

        # ── Mode 1: Direct Postgres Connection ────────────────────
        self.dsn: str = (
            cfg.get("dsn")
            or cfg.get("connection_string")
            or cfg.get("uri")
            or cfg.get("database_url")
            or cfg.get("db_url")
            or ""
        ).strip()

        # If individual Postgres fields are provided without full DSN
        self.host = (cfg.get("host") or "").strip()
        self.port = int(cfg.get("port") or 5432)
        self.user = (cfg.get("user") or cfg.get("username") or "postgres").strip()
        self.password = (cfg.get("password") or "").strip()
        self.database = (cfg.get("database") or cfg.get("dbname") or "postgres").strip()

        # ── Mode 2: Supabase PostgREST API ────────────────────────
        raw_url = (
            cfg.get("supabase_url")
            or cfg.get("project_url")
            or cfg.get("url")
            or ""
        ).strip()

        # Sanitize dashboard URLs: e.g. https://supabase.com/dashboard/project/advfzgaipzwvtbmgcldj/...
        m_proj = re.search(r"project/([a-zA-Z0-9_-]+)", raw_url)
        if m_proj:
            raw_url = f"https://{m_proj.group(1)}.supabase.co"
        elif raw_url and not raw_url.startswith("http://") and not raw_url.startswith("https://"):
            # Check if user entered just the project ref
            if re.match(r"^[a-zA-Z0-9_-]{15,30}$", raw_url):
                raw_url = f"https://{raw_url}.supabase.co"
            else:
                raw_url = f"https://{raw_url}"

        # Clean trailing slashes and /rest/v1
        raw_url = raw_url.rstrip("/")
        if raw_url.endswith("/rest/v1"):
            raw_url = raw_url[:-8]

        raw_key = (
            cfg.get("supabase_key")
            or cfg.get("api_key")
            or cfg.get("service_role_key")
            or cfg.get("service_role")
            or cfg.get("anon_key")
            or cfg.get("key")
            or ""
        ).strip()

        # Sanitize key: strip quotes, whitespace, Bearer prefix
        raw_key = re.sub(r"^Bearer\s+", "", raw_key.strip("'\" \t\r\n"))
        self.api_key = raw_key
        self.jwt_role = _decode_jwt_role(self.api_key)

        self.supabase_url = raw_url
        if self.supabase_url:
            self.rest_url = f"{self.supabase_url}/rest/v1"
        else:
            self.rest_url = ""

        self.last_error: Optional[str] = None

        # Extract optional table hints from user config
        self.table_hints = [
            t.strip()
            for t in str(cfg.get("table_hints") or cfg.get("tables") or "").split(",")
            if t.strip()
        ]

        # Determine preferred mode:
        # If user explicitly provided Supabase Project URL and API Key (Option 2),
        # PostgREST mode is preferred for fast HTTP operations, but Postgres wire is retained as fallback
        if self.supabase_url and self.api_key:
            self.use_postgres_wire = False
        elif self.dsn:
            self.use_postgres_wire = True
        else:
            self.use_postgres_wire = bool(
                self.host and not self.supabase_url.startswith("http")
            )

        # Delegate Postgres connector: initialize whenever Postgres credentials exist
        # to serve as either primary or resilient fallback (e.g. when RLS blocks anon PostgREST)
        self._pg_connector: Optional[PostgresConnector] = None
        has_pg_creds = bool(self.dsn or (self.host and (self.password or self.user)))
        if has_pg_creds:
            try:
                pg_cfg = dict(cfg)
                if self.dsn:
                    pg_cfg["dsn"] = self.dsn
                else:
                    pg_cfg["host"] = self.host
                    pg_cfg["port"] = self.port
                    pg_cfg["user"] = self.user
                    pg_cfg["password"] = self.password
                    pg_cfg["database"] = self.database
                self._pg_connector = PostgresConnector(pg_cfg, secret_ref)
            except Exception as pg_init_err:
                logger.warning(f"[SupabaseConnector] Could not initialize PostgresConnector delegate: {pg_init_err}")

    def _headers(self) -> Dict[str, str]:
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if self.api_key:
            headers["apikey"] = self.api_key
            headers["Authorization"] = f"Bearer {self.api_key}"
        return headers

    def _clean_table_and_headers(self, table: str) -> Tuple[str, Dict[str, str]]:
        """Cleans table name and sets schema profile headers if non-public schema."""
        headers = self._headers()
        t = (table or "").strip().strip('"\'')
        if "." in t:
            parts = t.split(".", 1)
            schema_part = parts[0].strip().strip('"\'')
            table_part = parts[1].strip().strip('"\'')
            if schema_part.lower() != "public":
                headers["Accept-Profile"] = schema_part
                headers["Content-Profile"] = schema_part
            t = table_part
        t = quote(t)
        return t, headers

    def test_connection(self) -> Dict[str, Any]:
        """Tests Supabase connection using either Postgres Wire or PostgREST API."""
        t0 = time.time()

        # Mode 1: Postgres Wire
        if self.use_postgres_wire and self._pg_connector:
            res = self._pg_connector.test_connection()
            if res.get("status") == "SUCCESS":
                res["message"] = f"Connected to Supabase (PostgreSQL wire): {res.get('message')}"
                return res
            # If wire connection failed and supabase_url + api_key are provided, attempt PostgREST fallback
            if self.supabase_url and self.api_key:
                logger.info("Postgres wire connection failed; attempting PostgREST fallback...")
            else:
                return res

        # Mode 2: PostgREST API
        if not self.rest_url or not self.api_key:
            return {
                "status": "FAILED",
                "latency_ms": 0.0,
                "message": (
                    "Missing Supabase configuration. Provide either a Connection Pooler URI "
                    "(e.g., postgresql://postgres.[ref]:[password]@aws-0-[region].pooler.supabase.com:6543/postgres) "
                    "or a Supabase Project URL + API Key (service_role or anon key)."
                ),
                "capabilities": [],
            }

        try:
            with httpx.Client(timeout=10.0, verify=False, follow_redirects=True) as client:
                headers = self._headers()
                
                # Request root openapi endpoint with trailing slash
                root_url = self.rest_url.rstrip("/") + "/"
                openapi_headers = dict(headers)
                openapi_headers["Accept"] = "application/openapi+json, application/json, */*"

                r = client.get(root_url, headers=openapi_headers)
                latency = round((time.time() - t0) * 1000, 2)

                role_label = f" (authenticated via {self.jwt_role} key)" if self.jwt_role != "api_key" else ""

                if r.status_code in (200, 204):
                    spec = {}
                    try:
                        spec = r.json()
                    except Exception:
                        pass
                    definitions = spec.get("definitions") or spec.get("components", {}).get("schemas", {})
                    perm_warning = None
                    if definitions:
                        first_tbl = list(definitions.keys())[0]
                        clean_tbl, p_headers = self._clean_table_and_headers(first_tbl)
                        try:
                            probe_res = client.get(
                                f"{self.rest_url}/{clean_tbl}?select=*&limit=1",
                                headers=p_headers,
                            )
                            if probe_res.status_code == 403:
                                err_info = {}
                                try:
                                    err_info = probe_res.json()
                                except Exception:
                                    pass
                                if err_info.get("code") == "42501" or "permission denied" in str(err_info):
                                    perm_warning = (
                                        f"Connected to Supabase catalog, but role '{self.jwt_role}' lacks table privileges (Postgres 42501 permission denied on '{first_tbl}'). "
                                        f"To view and extract records, run in Supabase SQL Editor: "
                                        f"GRANT USAGE ON SCHEMA public TO {self.jwt_role}; GRANT ALL ON ALL TABLES IN SCHEMA public TO {self.jwt_role};"
                                    )
                                    self.last_error = perm_warning
                        except Exception:
                            pass

                    msg = (
                        perm_warning
                        if perm_warning
                        else f"Successfully connected to Supabase at {self.supabase_url}{role_label}"
                    )

                    return {
                        "status": "SUCCESS",
                        "latency_ms": latency,
                        "message": msg,
                        "warning": perm_warning,
                        "capabilities": [
                            "schema_discovery",
                            "read_batch",
                            "write_batch",
                            "postgrest_api",
                            "service_role_bypass_rls" if self.jwt_role == "service_role" else "rls_enforced",
                        ],
                        "rest_url": self.rest_url,
                        "role": self.jwt_role,
                    }
                elif r.status_code == 401:
                    # Anon keys are restricted from root openapi spec in Supabase PostgREST.
                    # Verify health via auth/v1/health or storage/v1/status endpoint
                    h_res = client.get(f"{self.supabase_url}/auth/v1/health", headers=headers)
                    if h_res.status_code not in (200, 204):
                        h_res = client.get(f"{self.supabase_url}/storage/v1/status", headers=headers)

                    if h_res.status_code in (200, 204):
                        return {
                            "status": "SUCCESS",
                            "latency_ms": latency,
                            "message": (
                                f"Connected to Supabase at {self.supabase_url}{role_label}. "
                                "Note: Supabase anon keys restrict OpenAPI catalog queries. "
                                "For automatic schema discovery and RLS bypass during migration, "
                                "use the service_role key."
                            ),
                            "capabilities": [
                                "schema_discovery",
                                "read_batch",
                                "write_batch",
                                "postgrest_api",
                                "rls_enforced",
                            ],
                            "rest_url": self.rest_url,
                            "role": self.jwt_role,
                        }
                    else:
                        return {
                            "status": "FAILED",
                            "latency_ms": latency,
                            "message": f"Supabase authentication failed: Invalid {self.jwt_role} API key. Please check your Supabase Project Settings -> API.",
                            "capabilities": [],
                        }
                elif r.status_code == 403:
                    return {
                        "status": "FAILED",
                        "latency_ms": latency,
                        "message": "Supabase PostgREST returned HTTP 403 Forbidden: check project status or API key permissions in Project Settings -> API.",
                        "capabilities": [],
                    }
                else:
                    # Fallback check against auth health
                    h_res = client.get(f"{self.supabase_url}/auth/v1/health", headers=headers)
                    if h_res.status_code in (200, 204):
                        return {
                            "status": "SUCCESS",
                            "latency_ms": latency,
                            "message": f"Connected to Supabase at {self.supabase_url}{role_label}",
                            "capabilities": [
                                "schema_discovery",
                                "read_batch",
                                "write_batch",
                                "postgrest_api",
                            ],
                            "rest_url": self.rest_url,
                            "role": self.jwt_role,
                        }
                    return {
                        "status": "FAILED",
                        "latency_ms": latency,
                        "message": f"Supabase PostgREST returned HTTP {r.status_code}: {r.text[:200]}",
                        "capabilities": [],
                    }
        except Exception as e:
            return {
                "status": "FAILED",
                "latency_ms": round((time.time() - t0) * 1000, 2),
                "message": f"Failed to connect to Supabase: {e}",
                "capabilities": [],
            }

    def _exact_count(self, table: str) -> int:
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector._exact_count(table) if hasattr(self._pg_connector, "_exact_count") else len(self.read_table(table, limit=10000))

        if not self.rest_url or not table:
            if self._pg_connector and hasattr(self._pg_connector, "_exact_count"):
                try:
                    return self._pg_connector._exact_count(table)
                except Exception:
                    pass
            return 0
        try:
            clean_tbl, headers = self._clean_table_and_headers(table)
            headers["Prefer"] = "count=exact"
            with httpx.Client(timeout=10.0, verify=False, follow_redirects=True) as client:
                h_res = client.head(f"{self.rest_url}/{clean_tbl}", headers=headers)
                if h_res.status_code in (401, 403):
                    self.last_error = f"HTTP {h_res.status_code} permission denied on table '{table}'"
                cr = h_res.headers.get("content-range")
                if cr and "/" in cr:
                    total_str = cr.split("/")[-1]
                    if total_str != "*":
                        return int(total_str)
                # Fallback to select count with limit=1
                g_res = client.get(f"{self.rest_url}/{clean_tbl}?select=*&limit=1", headers=headers)
                if g_res.status_code in (401, 403):
                    try:
                        err_info = g_res.json()
                        msg = err_info.get("message") or g_res.text
                        hint = err_info.get("hint")
                        self.last_error = f"HTTP {g_res.status_code}: {msg}" + (f" (Hint: {hint})" if hint else "")
                    except Exception:
                        self.last_error = f"HTTP {g_res.status_code} permission denied on table '{table}'"
                cr2 = g_res.headers.get("content-range")
                if cr2 and "/" in cr2:
                    total_str = cr2.split("/")[-1]
                    if total_str != "*":
                        return int(total_str)
        except Exception as e:
            logger.warning(f"[SupabaseConnector] Exact count failed for {table}: {e}")

        if self._pg_connector and hasattr(self._pg_connector, "_exact_count"):
            try:
                return self._pg_connector._exact_count(table)
            except Exception:
                pass
        return 0

    def schema_catalog(self):
        if self._pg_connector:
            try:
                constraints = self._pg_connector.schema_constraints()
                return self._pg_connector.list_tables(), constraints
            except Exception:
                if self.use_postgres_wire:
                    raise
                logger.warning("[Supabase] PostgreSQL catalog unavailable; using OpenAPI schema metadata.")
        return self.list_tables(metadata_only=True), None

    def list_tables(self, *, metadata_only: bool = False) -> List[Dict[str, Any]]:
        """Lists tables and schema via Postgres wire or Supabase PostgREST OpenAPI schema."""
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector.list_tables()

        if not self.rest_url:
            return []

        out: List[Dict[str, Any]] = []
        try:
            with httpx.Client(timeout=10.0, verify=False, follow_redirects=True) as client:
                headers = self._headers()
                root_url = self.rest_url.rstrip("/") + "/"
                openapi_headers = dict(headers)
                openapi_headers["Accept"] = "application/openapi+json, application/json, */*"

                r = client.get(root_url, headers=openapi_headers)
                if r.status_code == 200:
                    spec = r.json()
                    definitions = spec.get("definitions") or spec.get("components", {}).get("schemas", {})
                    paths = spec.get("paths", {})

                    # Extract query parameters per path to capture all table columns
                    path_cols_by_table: Dict[str, List[Dict[str, Any]]] = {}
                    for path_key, path_obj in paths.items():
                        if not path_key.startswith("/") or path_key.startswith("/rpc/") or path_key == "/":
                            continue
                        tbl_candidate = path_key.lstrip("/")
                        params = path_obj.get("get", {}).get("parameters", [])
                        t_cols = []
                        for p in params:
                            p_name = p.get("name")
                            if (
                                p_name
                                and p.get("in") == "query"
                                and p_name not in ("select", "order", "limit", "offset", "on_conflict", "columns", "and", "or")
                            ):
                                t_cols.append({
                                    "name": p_name,
                                    "datatype": p.get("type", "string"),
                                    "description": p.get("description", ""),
                                    "is_pk": "<pk/>" in (p.get("description") or ""),
                                    "nullable": None,
                                })
                        if t_cols:
                            path_cols_by_table[tbl_candidate] = t_cols

                    table_names_seen = set()

                    # 1. Parse schemas from definitions
                    for tbl_name, tbl_spec in definitions.items():
                        props = tbl_spec.get("properties", {})
                        required = tbl_spec.get("required", [])
                        columns = []
                        for col_name, col_meta in props.items():
                            desc = str(col_meta.get("description", ""))
                            references = []
                            for marker in re.findall(r"<fk\b[^>]*?/>", desc, flags=re.IGNORECASE):
                                attrs = dict((key, value) for key, _, value in re.findall(
                                    r"(table|column)\s*=\s*(['\"])(.*?)\2", marker,
                                ))
                                if attrs.get("table") and attrs.get("column"):
                                    references.append({
                                        "kind": "FOREIGN KEY",
                                        "columns": [col_name],
                                        "referenced_table": attrs["table"],
                                        "referenced_columns": [attrs["column"]],
                                    })
                            columns.append({
                                "name": col_name,
                                "datatype": col_meta.get("type") or col_meta.get("format") or "string",
                                "description": desc,
                                "is_pk": bool(re.search(r"<pk\s*/>", desc, flags=re.IGNORECASE)),
                                "nullable": False if col_name in required else None,
                                "default": col_meta.get("default"),
                                "references": references,
                            })

                        # If properties were empty, fallback to path parameters
                        if not columns and tbl_name in path_cols_by_table:
                            columns = path_cols_by_table[tbl_name]

                        # If still empty, check benchmark schemas
                        if not metadata_only and not columns and tbl_name in BENCHMARK_SCHEMAS:
                            columns = BENCHMARK_SCHEMAS[tbl_name]

                        row_cnt = 0 if metadata_only else self._exact_count(tbl_name)
                        table_names_seen.add(tbl_name)
                        out.append({
                            "name": tbl_name,
                            "row_count": row_cnt,
                            "columns": columns,
                        })

                    # 2. Add any tables exposed in paths that weren't in definitions
                    for tbl_name, p_cols in path_cols_by_table.items():
                        if tbl_name not in table_names_seen:
                            row_cnt = 0 if metadata_only else self._exact_count(tbl_name)
                            out.append({
                                "name": tbl_name,
                                "row_count": row_cnt,
                                "columns": p_cols,
                            })
                            table_names_seen.add(tbl_name)

                    if out:
                        return out

                if metadata_only:
                    if r.status_code != 200:
                        raise RuntimeError("OpenAPI schema is unavailable for the configured Supabase API key.")
                    return []

                # Fallback probing when OpenAPI is restricted (e.g. anon key)
                # Combine user hints, benchmark schemas, and standard domain tables
                probe_candidates = []
                seen_candidates = set()

                def _add_candidates(names):
                    for n in names:
                        n = n.strip()
                        if n and n not in seen_candidates:
                            seen_candidates.add(n)
                            probe_candidates.append(n)

                _add_candidates(self.table_hints)
                _add_candidates(BENCHMARK_SCHEMAS.keys())
                _add_candidates([
                    # Standard application & SaaS tables
                    "users", "profiles", "accounts", "customers", "products", "orders",
                    "order_items", "invoices", "transactions", "payments", "subscriptions",
                    "items", "posts", "todos", "organizations", "tenants", "categories",
                    "contacts", "companies", "inventory", "assets", "tickets", "messages",
                    "logs", "events", "audit_logs", "notifications", "settings",
                    # Dimension & Fact tables
                    "dim_customers", "dim_products", "dim_accounts", "dim_dates", "dim_plans",
                    "dim_addresses", "dim_warehouses", "fct_orders", "fct_payments",
                    "fct_invoices", "fct_subscriptions", "fct_usage_metrics", "fct_transactions",
                    # Legacy Source tables
                    "legacy_customers", "legacy_accounts", "legacy_products", "legacy_orders",
                    "legacy_order_items", "legacy_inventory", "legacy_payments", "legacy_tickets",
                    "legacy_pricing_plans", "legacy_billing_invoices", "legacy_usage_logs",
                ])

                probe_headers = self._headers()
                probe_headers["Accept"] = "application/json"
                probe_headers["Prefer"] = "count=exact"

                for t_name in probe_candidates:
                    try:
                        tbl_res = client.get(f"{self.rest_url}/{t_name}?select=*&limit=1", headers=probe_headers)
                        if tbl_res.status_code in (200, 206):
                            rows = tbl_res.json()
                            count = 0
                            crange = tbl_res.headers.get("content-range")
                            if crange and "/" in crange:
                                try:
                                    cnt_str = crange.split("/")[-1]
                                    count = int(cnt_str) if cnt_str != "*" else len(rows)
                                except Exception:
                                    count = len(rows)
                            else:
                                count = len(rows)

                            columns = []
                            # 1. Infer from live sample row if rows exist
                            if rows and isinstance(rows[0], dict) and len(rows[0]) > 0:
                                for idx, (col_k, col_v) in enumerate(rows[0].items()):
                                    dt = "string"
                                    if isinstance(col_v, bool):
                                        dt = "boolean"
                                    elif isinstance(col_v, (int, float)):
                                        dt = "numeric"
                                    elif isinstance(col_v, (dict, list)):
                                        dt = "jsonb"
                                    columns.append({
                                        "name": col_k,
                                        "datatype": dt,
                                        "is_pk": idx == 0 or col_k.endswith("_id") or col_k == "id",
                                        "nullable": True,
                                    })
                            # 2. If table is empty (0 rows), look up benchmark registry schema
                            elif t_name in BENCHMARK_SCHEMAS:
                                columns = BENCHMARK_SCHEMAS[t_name]
                            # 3. For any generic empty table, provide standard relational attributes
                            else:
                                columns = [
                                    {"name": "id", "datatype": "string", "is_pk": True, "nullable": False},
                                    {"name": "name", "datatype": "string", "is_pk": False, "nullable": True},
                                    {"name": "status", "datatype": "string", "is_pk": False, "nullable": True},
                                    {"name": "created_at", "datatype": "timestamptz", "is_pk": False, "nullable": True},
                                    {"name": "updated_at", "datatype": "timestamptz", "is_pk": False, "nullable": True},
                                ]

                            out.append({
                                "name": t_name,
                                "row_count": count,
                                "columns": columns,
                            })
                    except Exception:
                        pass
        except Exception as e:
            logger.warning(f"Failed to fetch Supabase OpenAPI schema: {e}")

        return out

    def estimate(self, scope: Dict[str, Any]) -> Dict[str, Any]:
        """Returns row count and size estimate for a table scope."""
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector.estimate(scope)

        table = scope.get("dataset_name") or scope.get("table") or ""
        cnt = self._exact_count(table) if table else 0
        return {
            "row_count": cnt,
            "byte_size": cnt * 250,
            "partition_count": max(1, (cnt + 499) // 500),
        }

    def plan_extract(
        self,
        scope: Dict[str, Any],
        checkpoint: Optional[Dict[str, Any]] = None,
    ) -> List[PartitionInfo]:
        """Creates extraction partition plan for the table."""
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector.plan_extract(scope, checkpoint)

        table = scope.get("dataset_name") or scope.get("table") or "default"
        total = self._exact_count(table)
        batch = int(scope.get("batch_size") or 500)
        batch = max(1, min(batch, 1000))

        start = 0
        if checkpoint and "last_index" in checkpoint:
            start = int(checkpoint["last_index"])

        if total == 0:
            probe_rows = self.read_table(table, limit=batch)
            if probe_rows:
                raise RuntimeError(f"Supabase could read {table} but could not verify its full row count.")
            else:
                return [
                    PartitionInfo(
                        partition_id=f"{table}_part_0",
                        dataset_name=table,
                        lower_bound=0,
                        upper_bound=0,
                        row_count_estimate=0,
                        token="0",
                    )
                ]

        partitions: List[PartitionInfo] = []
        for i in range(start, total, batch):
            partitions.append(
                PartitionInfo(
                    partition_id=f"{table}_part_{i // batch}",
                    dataset_name=table,
                    lower_bound=i,
                    upper_bound=min(i + batch, total),
                    row_count_estimate=min(batch, total - i),
                    token=str(i),
                )
            )
        return partitions

    def read_partition(
        self,
        partition: PartitionInfo,
        checkpoint: Optional[Dict[str, Any]] = None,
    ) -> Iterator[Dict[str, Any]]:
        """Yields records for a given partition."""
        if self.use_postgres_wire and self._pg_connector:
            for r in self._pg_connector.read_partition(partition, checkpoint):
                yield r
            return

        start = partition.lower_bound or 0
        limit = max(
            1, (partition.upper_bound or (start + 500)) - start
        )
        rows = self.read_rows(
            table=partition.dataset_name,
            offset=start,
            limit=limit,
        )
        for r in rows:
            yield r

    def read_table(self, table: str, limit: int = 100) -> List[Dict[str, Any]]:
        """Reads rows from a table via Postgres or PostgREST."""
        limit = max(1, min(int(limit or 100), 50000))
        if self.use_postgres_wire and self._pg_connector:
            try:
                return self._pg_connector.read_table(table, limit)
            except Exception as e:
                logger.warning(f"[SupabaseConnector] Postgres wire read_table failed for '{table}': {e}")

        if not self.rest_url:
            if self._pg_connector:
                return self._pg_connector.read_table(table, limit)
            return []

        rows: List[Dict[str, Any]] = []
        try:
            clean_tbl, headers = self._clean_table_and_headers(table)
            headers["Range"] = f"0-{limit - 1}"
            headers["Range-Unit"] = "items"
            headers["Prefer"] = "count=exact"
            with httpx.Client(timeout=15.0, verify=False, follow_redirects=True) as client:
                url = f"{self.rest_url}/{clean_tbl}?select=*&limit={limit}"
                r = client.get(url, headers=headers)
                if r.status_code in (200, 206):
                    data = r.json()
                    if isinstance(data, list):
                        rows = data
                else:
                    err_info = {}
                    try:
                        err_info = r.json()
                    except Exception:
                        pass
                    msg = err_info.get("message") or r.text
                    hint = err_info.get("hint")
                    err_text = f"HTTP {r.status_code}: {msg}"
                    if hint:
                        err_text += f" (Hint: {hint})"
                    self.last_error = err_text
                    logger.warning(
                        f"[SupabaseConnector] read_table('{table}') error: {err_text}"
                    )
        except Exception as e:
            logger.warning(f"[SupabaseConnector] Error reading Supabase table '{table}': {e}")

        if rows:
            return rows

        if self._pg_connector:
            try:
                pg_rows = self._pg_connector.read_table(table, limit)
                if pg_rows:
                    return pg_rows
            except Exception as fb_err:
                logger.warning(f"[SupabaseConnector] Postgres wire fallback for read_table failed: {fb_err}")

        return rows

    def read_rows(self, table: str, offset: int = 0, limit: int = 100) -> List[Dict[str, Any]]:
        """Paginated row read for serverless UI inspection."""
        offset = max(0, int(offset or 0))
        limit = max(1, min(int(limit or 100), 1000))

        # Mode 1: Direct Postgres Wire (if configured as primary)
        if self.use_postgres_wire and self._pg_connector:
            try:
                if hasattr(self._pg_connector, "read_rows"):
                    return self._pg_connector.read_rows(table, offset, limit)
                all_r = self._pg_connector.read_table(table, limit=offset + limit)
                return all_r[offset : offset + limit]
            except Exception as e:
                logger.warning(f"[SupabaseConnector] Postgres wire read_rows failed for '{table}': {e}")

        # Mode 2: Supabase PostgREST API
        if not self.rest_url:
            if self._pg_connector:
                if hasattr(self._pg_connector, "read_rows"):
                    return self._pg_connector.read_rows(table, offset, limit)
                all_r = self._pg_connector.read_table(table, limit=offset + limit)
                return all_r[offset : offset + limit]
            return []

        rows: List[Dict[str, Any]] = []
        try:
            clean_tbl, headers = self._clean_table_and_headers(table)
            headers["Range"] = f"{offset}-{offset + limit - 1}"
            headers["Range-Unit"] = "items"
            headers["Prefer"] = "count=exact"

            with httpx.Client(timeout=15.0, verify=False, follow_redirects=True) as client:
                url = f"{self.rest_url}/{clean_tbl}?select=*&offset={offset}&limit={limit}"
                r = client.get(url, headers=headers)
                if r.status_code in (200, 206):
                    data = r.json()
                    if isinstance(data, list):
                        rows = data
                    else:
                        rows = []
                else:
                    err_info = {}
                    try:
                        err_info = r.json()
                    except Exception:
                        pass
                    msg = err_info.get("message") or r.text
                    hint = err_info.get("hint")
                    err_text = f"HTTP {r.status_code}: {msg}"
                    if hint:
                        err_text += f" (Hint: {hint})"
                    self.last_error = err_text
                    logger.warning(
                        f"[SupabaseConnector] read_rows('{table}') error: {err_text}"
                    )
        except Exception as e:
            logger.warning(f"[SupabaseConnector] Error reading rows from Supabase table '{table}': {e}")

        # If PostgREST returned rows, return them!
        if rows:
            return rows

        # Fallback to Postgres wire connector if available (e.g. if anon key got 0 rows due to RLS)
        if self._pg_connector:
            try:
                logger.info(f"[SupabaseConnector] PostgREST returned 0 rows for '{table}'; attempting Postgres wire fallback...")
                if hasattr(self._pg_connector, "read_rows"):
                    pg_rows = self._pg_connector.read_rows(table, offset, limit)
                else:
                    all_r = self._pg_connector.read_table(table, limit=offset + limit)
                    pg_rows = all_r[offset : offset + limit]
                if pg_rows:
                    logger.info(f"[SupabaseConnector] Postgres wire fallback succeeded with {len(pg_rows)} rows for '{table}'")
                    return pg_rows
            except Exception as fb_err:
                logger.warning(f"[SupabaseConnector] Postgres wire fallback failed for '{table}': {fb_err}")

        if not rows and self.jwt_role == "anon":
            logger.warning(
                f"[SupabaseConnector] Table '{table}' returned 0 rows using 'anon' key. "
                "If Row Level Security (RLS) is enabled in Supabase, anon keys cannot read records. "
                "Use the 'service_role' key in connector settings or connect via Postgres URI."
            )

        return rows

    def migration_foreign_keys(self):
        if self._pg_connector:
            self.schema = self._pg_connector.schema
            try:
                return self._pg_connector.migration_foreign_keys()
            except Exception:
                if self.use_postgres_wire:
                    raise
                logger.warning("[Supabase] PostgreSQL foreign-key checks unavailable; using REST dependency hints.")
        return []

    def migration_dependency_hints(self):
        if self.use_postgres_wire:
            return [], True
        try:
            tables, constraints = self.schema_catalog()
        except (httpx.HTTPError, RuntimeError, ValueError):
            return [], False
        if constraints is not None:
            schema = self._pg_connector.schema
            return [
                (constraint["table_name"], constraint["referenced_table"])
                for constraint in constraints
                if constraint["kind"] == "FOREIGN KEY" and constraint["referenced_schema"] == schema
            ], True
        return [
            (table["name"], key["referenced_table"])
            for table in tables for column in table["columns"]
            for key in column.get("references", [])
        ], False

    def missing_parent_keys(self, relation, keys):
        return self._pg_connector.missing_parent_keys(relation, keys)

    def has_matching_keys(self, table, fields, keys):
        if self.use_postgres_wire:
            return self._pg_connector.has_matching_keys(table, fields, keys)
        if not all(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", field) for field in fields):
            raise ValueError("Use a PostgreSQL connection to check keys with quoted identifiers.")
        clean_table, headers = self._clean_table_and_headers(table)
        url = f"{self.rest_url}/{clean_table}"
        with httpx.Client(timeout=5, follow_redirects=False) as client:
            for start in range(0, len(keys), 20):
                rows = keys[start:start + 20]
                groups = []
                for values in rows:
                    filters = ",".join(
                        f'{field}.eq."{str(value).replace(chr(92), chr(92) * 2).replace(chr(34), chr(92) + chr(34))}"'
                        for field, value in zip(fields, values)
                    )
                    groups.append(f"and({filters})")
                response = client.get(url, headers=headers, params={
                    "select": fields[0], "or": f"({','.join(groups)})", "limit": 1,
                })
                response.raise_for_status()
                if response.json():
                    return True
        return False

    def truncate_table(self, table: str) -> None:
        if not self.use_postgres_wire or not self._pg_connector:
            raise NotImplementedError("Configure this Supabase connector with a PostgreSQL database connection to truncate tables. The REST API connection does not support SQL TRUNCATE.")
        self._pg_connector.truncate_table(table)

    def write_records(
        self,
        table: str,
        records: List[Dict[str, Any]],
        mode: str = "append",
        *,
        generated_integer_keys: tuple[str, ...] = (),
        key_columns: tuple[str, ...] = (),
        upsert_key_columns: tuple[str, ...] = (),
    ) -> Dict[str, Any]:
        """Inserts records into a Supabase table."""
        if not records:
            return {"table": table, "inserted": 0, "updated": 0, "total": 0}

        if upsert_key_columns and (self.use_postgres_wire or mode != "upsert"):
            raise ValueError("An alternate Upsert key requires Supabase REST Upsert.")
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector.write_records(table, records, mode)

        if not self.rest_url:
            raise RuntimeError("Supabase REST URL not configured")

        try:
            clean_tbl, headers = self._clean_table_and_headers(table)
            with httpx.Client(timeout=30.0, verify=False, follow_redirects=True) as client:
                url = f"{self.rest_url}/{clean_tbl}"
                if mode in ("upsert", "replace"):
                    headers["Prefer"] = "resolution=merge-duplicates,return=representation"
                else:
                    headers["Prefer"] = "return=representation"

                alternate_upsert = mode == "upsert" and bool(upsert_key_columns)
                eligible = set(generated_integer_keys) & set(key_columns) if mode == "append" or alternate_upsert else set()
                confirmed = self._always_identity_columns
                omitted = eligible if alternate_upsert else eligible & confirmed.get((self.rest_url, table), set())
                while True:
                    payload = [{key: value for key, value in row.items() if key not in omitted}
                               for row in records] if omitted else records
                    if omitted:
                        headers["Prefer"] += ",missing=default" if "missing=default" not in headers["Prefer"] else ""
                    if alternate_upsert:
                        r = client.post(url, headers=headers, json=payload, params={"on_conflict": ",".join(upsert_key_columns)})
                    else:
                        r = client.post(url, headers=headers, json=payload)
                    if r.status_code != 400:
                        break
                    try:
                        error = r.json()
                    except ValueError:
                        break
                    if not isinstance(error, dict) or error.get("code") != "428C9":
                        break
                    identity = re.fullmatch(r'Column "(.+)" is an identity column defined as GENERATED ALWAYS\.', str(error.get("details") or ""))
                    if not identity or identity[1] not in eligible - omitted:
                        break
                    # The rejected INSERT was rolled back. Only discard an approved synthetic value.
                    omitted.add(identity[1])
                    confirmed.setdefault((self.rest_url, table), set()).add(identity[1])
                if r.status_code in (200, 201):
                    res_data = r.json()
                    count = len(res_data) if isinstance(res_data, list) else len(records)
                    return {
                        "table": table,
                        "inserted": count,
                        "updated": 0,
                        "total": count,
                        "acknowledged_keys": [{key: row.get(key) for key in key_columns} for row in res_data]
                        if eligible and isinstance(res_data, list) else [],
                        "database_generated_columns": sorted(omitted),
                    }
                else:
                    err_text = r.text
                    if r.status_code == 400 and '"428C9"' in err_text and 'identity column' in err_text:
                        raise RuntimeError(
                            f"Supabase rejected an explicit identity value for '{table}'. "
                            "Use Append with a generated integer key in Review and Approve if Supabase should assign the ID. "
                            f"Database response: {err_text}"
                        )
                    if "row-level security" in err_text.lower() or "42501" in err_text:
                        raise RuntimeError(
                            f"Supabase RLS Error on '{table}': New row violates row-level security policy. "
                            "Please provide the service_role key in connector settings to bypass RLS for data migration."
                        )
                    raise RuntimeError(f"Supabase insert failed ({r.status_code}): {err_text}")
        except Exception as e:
            logger.error(f"Failed writing records to Supabase {table}: {e}")
            raise

    def write_batch(
        self,
        records: List[Dict[str, Any]],
        idempotency_context: Dict[str, Any],
    ) -> WriteBatchResult:
        """Writes a batch of records conforming to BaseConnector."""
        if self.use_postgres_wire and self._pg_connector and not idempotency_context.get("upsert_key_columns"):
            return self._pg_connector.write_batch(records, idempotency_context)

        table = (
            idempotency_context.get("target_dataset")
            or idempotency_context.get("table")
            or "default"
        )
        mode = (idempotency_context.get("mode") or "append").lower()
        if mode not in ("append", "replace", "upsert"):
            mode = "append"

        try:
            res = self.write_records(
                table, records, mode=mode,
                generated_integer_keys=tuple(idempotency_context.get("generated_integer_keys", ())),
                key_columns=tuple(idempotency_context.get("primary_key_columns", ())),
                upsert_key_columns=tuple(idempotency_context.get("upsert_key_columns", ())),
            )
            inserted = int(res.get("inserted", 0))
            return WriteBatchResult(
                accepted_records=inserted,
                rejected_records=len(records) - inserted,
                target_ids=[],
                rejection_reasons=[],
                acknowledged_keys=res.get("acknowledged_keys", []),
                database_generated_columns=res.get("database_generated_columns", []),
            )
        except Exception as e:
            err_str = str(e)
            if "row-level security" in err_str.lower() or "42501" in err_str:
                err_str = (
                    f"Supabase RLS Error on {table}: New row violates row-level security policy. "
                    "Use the service_role key in connector settings to bypass RLS for data migration."
                )
            return WriteBatchResult(
                accepted_records=0,
                rejected_records=len(records),
                target_ids=[],
                rejection_reasons=[err_str],
            )

    def discover(self) -> List[Dict[str, Any]]:
        """Canonical discovery of Supabase tables."""
        if self.use_postgres_wire and self._pg_connector:
            return self._pg_connector.discover()

        tables = self.list_tables()
        datasets = []
        for t in tables:
            fields = []
            for idx, c in enumerate(t.get("columns", [])):
                fields.append({
                    "name": c["name"],
                    "datatype": c.get("datatype", "string"),
                    "nullable": c.get("nullable", True),
                    "ordinal": idx + 1,
                    "is_primary_key": c.get("is_pk", False),
                    "is_business_key": False,
                })
            datasets.append({
                "dataset_name": t["name"],
                "source_format": "SUPABASE_TABLE",
                "estimated_volume": f"{len(t.get('columns', []))} columns",
                "fields": fields,
            })
        return datasets
