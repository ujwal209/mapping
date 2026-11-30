"""
AI-Powered Ontology-Driven Data Migration Platform — FastAPI Application Entrypoint.
"""

from contextlib import asynccontextmanager
from time import perf_counter

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.errors import PlatformException
from app.api.middleware.correlation import CorrelationIdMiddleware
from app.api.middleware.request_audit import record_api_action
from app.api.middleware.error_handler import (
    platform_exception_handler,
    global_exception_handler,
)

from app.api.routers import (
    health,
    auth,
    projects,
    systems,
    datasets,
    ontologies,
    rules,
    runs,
    exceptions,
    manifests,
    lineage,
    events,
    audit,
    ai_assist,
    seed,
    items,
    demo,
    table_matching,
    pair_mapping,
    transformations,
    migrations,
)

@asynccontextmanager
async def lifespan(_app):
    settings.validate_production_readiness()
    if settings.is_production:
        from app.services.deployment import prepare_production
        await run_in_threadpool(prepare_production)
    try:
        yield
    finally:
        if settings.is_production:
            from app.services.migration_service import migration_service
            await run_in_threadpool(migration_service.drain_workers, settings.MIGRATION_SHUTDOWN_SECONDS)


app = FastAPI(
    title="AI-Powered Ontology-Driven Data Migration Platform",
    version=settings.VERSION,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    docs_url="/docs",
    redoc="/redoc",
)

# ── Exception handlers ───────────────────────────────────────
app.add_exception_handler(PlatformException, platform_exception_handler)
app.add_exception_handler(Exception, global_exception_handler)

app.add_middleware(CorrelationIdMiddleware)


@app.middleware("http")
async def audit_requests(request: Request, call_next):
    started_at = perf_counter()
    try:
        response = await call_next(request)
    except Exception as exc:
        response = await global_exception_handler(request, exc)
    audit_started_at = perf_counter()
    if not await record_api_action(request, response):
        response.headers["X-Audit-Status"] = "unavailable"
    response.headers["Server-Timing"] = (
        f"app;dur={(audit_started_at - started_at) * 1000:.1f}, "
        f"audit;dur={(perf_counter() - audit_started_at) * 1000:.1f}"
    )
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_cors_origins,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Correlation-Id", "X-Tenant-Id", "ETag", "X-Audit-Status", "Server-Timing"],
)


# ── Mount all routers at API_V1_STR ──────────────────────────
PREFIX = settings.API_V1_STR

app.include_router(health.router, prefix=PREFIX, tags=["Health"])
app.include_router(auth.router, prefix=PREFIX, tags=["User Authentication & Security"])
app.include_router(projects.router, prefix=PREFIX, tags=["Projects & Waves"])
app.include_router(systems.router, prefix=PREFIX, tags=["Systems & Endpoints"])
app.include_router(datasets.router, prefix=PREFIX, tags=["Datasets & Profiling"])
app.include_router(ontologies.router, prefix=PREFIX, tags=["Ontology & Semantic Bindings"])
app.include_router(rules.router, prefix=PREFIX, tags=["Rule Packages & Transformation Engine"])
app.include_router(manifests.router, prefix=PREFIX, tags=["Manifests & Version Pinning"])
app.include_router(runs.router, prefix=PREFIX, tags=["Migration Runs & Execution"])
app.include_router(exceptions.router, prefix=PREFIX, tags=["Exception Cases & Dispositions"])
app.include_router(lineage.router, prefix=PREFIX, tags=["Lineage & Traceability"])
app.include_router(events.router, prefix=PREFIX, tags=["Immutable Audit Trail"])
app.include_router(audit.router, prefix=PREFIX, tags=["Immutable Audit Trail"])
app.include_router(ai_assist.router, prefix=PREFIX, tags=["AI Assistance & Groq Pool"])
if not settings.is_production:
    app.include_router(seed.router, prefix=PREFIX, tags=["Bootstrap & Simulation"])
app.include_router(items.router, prefix=PREFIX, tags=["Health"])
if not settings.is_production:
    app.include_router(demo.router, prefix=PREFIX, tags=["Demo & Simulation"])
app.include_router(table_matching.router, prefix=PREFIX, tags=["Table Pair Matching"])
app.include_router(pair_mapping.router, prefix=PREFIX, tags=["Pair Matching"])
app.include_router(transformations.router, prefix=PREFIX, tags=["Transformations"])
app.include_router(migrations.router, prefix=PREFIX, tags=["Migrations"])


@app.head("/", include_in_schema=False)
def root_head():
    return Response(status_code=200)


@app.get("/", tags=["Health"], summary="API Root & Service Discovery")
def root():
    return {
        "platform": "AI-Powered Ontology-Driven Data Migration Platform",
        "version": settings.VERSION,
        "docs": "/docs",
        "redoc": "/redoc",
        "api_v1": settings.API_V1_STR,
        "openapi": f"{settings.API_V1_STR}/openapi.json",
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host="0.0.0.0", port=8000, reload=False)
