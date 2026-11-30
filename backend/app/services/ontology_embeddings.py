"""Ontology-scoped Gemini embeddings and MongoDB Atlas Vector Search."""
import math
import time
import uuid
from typing import Literal

import httpx
from pymongo.errors import OperationFailure, PyMongoError

from app.agents.rag_agent.extractor import ExtractionError, extract_text
from app.core.config import settings
from app.core.gemini_manager import gemini_manager
from app.core.errors import ErrorCategory, PlatformException
from app.db.mongo import mongo_manager

MODEL = "gemini-embedding-001"
DIMENSIONS = 768
SPACE = f"{MODEL}-retrieval-{DIMENSIONS}"


def embed(
    texts: list[str], input_type: Literal["query", "document"], *, deadline: float | None = None,
) -> tuple[str, list[list[float]]]:
    keys = gemini_manager.embedding_key_order()
    if not gemini_manager.keys:
        raise PlatformException(code="GEMINI_NOT_CONFIGURED", message="Configure Gemini API keys to index or search documents.", status_code=503)
    deadline = deadline if deadline is not None else time.monotonic() + 22
    statuses: set[int] = set()
    model = f"models/{MODEL}"
    task = "RETRIEVAL_QUERY" if input_type == "query" else "RETRIEVAL_DOCUMENT"
    requests = [
        {"model": model, "content": {"parts": [{"text": text}]}, "taskType": task, "outputDimensionality": DIMENSIONS}
        for text in texts
    ]
    with httpx.Client() as client:
        for key in keys:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                response = client.post(
                    f"https://generativelanguage.googleapis.com/v1beta/{model}:batchEmbedContents",
                    headers={"x-goog-api-key": key},
                    timeout=min(8.0, remaining),
                    json={"requests": requests},
                )
                statuses.add(response.status_code)
                if response.status_code == 429:
                    try:
                        delay = float(response.headers.get("Retry-After", "60"))
                    except ValueError:
                        delay = 60
                    gemini_manager.cool_down_embedding_key(key, max(1, delay) if math.isfinite(delay) else 60)
                response.raise_for_status()
                vectors = [row["values"] for row in response.json()["embeddings"]]
                if len(vectors) == len(texts) and all(
                    len(vector) == DIMENSIONS and all(math.isfinite(value) for value in vector)
                    for vector in vectors
                ):
                    return MODEL, vectors
            except (httpx.HTTPError, KeyError, TypeError, ValueError):
                continue
    retry_after = gemini_manager.embedding_retry_after()
    if 429 in statuses or retry_after is not None:
        raise PlatformException(
            code="GEMINI_EMBEDDING_RATE_LIMITED",
            message="The configured Gemini keys reached their embedding rate limit. Try again shortly.",
            category=ErrorCategory.THROTTLED, retryable=True, status_code=429,
            details={"retry_after_seconds": retry_after} if retry_after is not None else {},
        )
    if statuses and statuses <= {401, 403}:
        raise PlatformException(code="GEMINI_EMBEDDING_ACCESS_DENIED", message="Gemini rejected the configured embedding keys.", status_code=503)
    raise PlatformException(
        code="GEMINI_EMBEDDING_UNAVAILABLE", message="Gemini could not complete the embedding request. Try again shortly.",
        retryable=True, status_code=503,
    )


def _collections():
    chunks = mongo_manager.get_collection("ontology_chunks")
    documents = mongo_manager.get_collection("ontology_rag_documents")
    if chunks is None or documents is None:
        raise PlatformException(code="KNOWLEDGE_STORE_UNAVAILABLE", message="MongoDB knowledge storage is unavailable.", status_code=503)
    return chunks, documents


def ingest_file(tenant_id: str, ontology_id: str, title: str, file_name: str, content: bytes,
                mime_type: str | None, document_type: str, metadata: dict, chunk_size: int, overlap: int) -> dict:
    chunks, documents = _collections()
    try:
        text, extraction = extract_text(content, file_name, mime_type)
    except ExtractionError as exc:
        raise PlatformException(code="DOCUMENT_PARSE_FAILED", message=str(exc), status_code=422) from exc
    if not text.strip():
        raise PlatformException(code="DOCUMENT_EMPTY", message="The document has no readable text.", status_code=422)
    if not 400 <= chunk_size <= 4000 or not 0 <= overlap < chunk_size // 2:
        raise PlatformException(code="INVALID_CHUNK_OPTIONS", message="Chunk size must be 400–4,000 characters with less than half overlap.", status_code=422)
    if len(text) > 2_000_000:
        raise PlatformException(code="DOCUMENT_TEXT_LIMIT", message="Split this document into smaller files before uploading.", status_code=413)
    text_parts = [text[i:i + chunk_size] for i in range(0, len(text), chunk_size - overlap) if text[i:i + chunk_size].strip()]
    document_id = f"doc-{uuid.uuid4().hex}"
    scope = {"tenant_id": tenant_id, "ontology_id": ontology_id, "document_id": document_id}
    rows = []
    deadline = time.monotonic() + 82
    for offset in range(0, len(text_parts), 48):
        batch = text_parts[offset:offset + 48]
        model, vectors = embed(batch, "document", deadline=deadline)
        for index, (part, vector) in enumerate(zip(batch, vectors, strict=True), start=offset):
            rows.append({
                **scope, "chunk_id": f"{document_id}-{index}", "chunk_index": index,
                "text": part, "source_name": title, "embedding": vector,
                "embedding_model": model, "embedding_space": SPACE,
            })
    record = {
        "tenant_id": tenant_id, "ontology_version_id": ontology_id, "document_id": document_id,
        "title": title, "file_name": file_name, "document_type": document_type,
        "chunk_count": len(rows), "created_at": time.time(), "embedding_space": SPACE,
        "embedding_models": sorted({row["embedding_model"] for row in rows}),
        "extraction_meta": extraction, "metadata": metadata,
    }
    try:
        chunks.insert_many(rows)
        documents.insert_one(record)
    except PyMongoError as exc:
        try:
            chunks.delete_many(scope)
        except PyMongoError:
            pass
        raise PlatformException(code="DOCUMENT_SAVE_FAILED", message="The document could not be saved.", status_code=503) from exc
    record.pop("_id", None)
    return {**record, "status": "SUCCESS", "search_ready": True}


def search(
    tenant_id: str, ontology_id: str, query: str, top_k: int = 5,
    *, document_ids: list[str] | None = None,
) -> list[dict]:
    chunks, documents = _collections()
    scope = {"tenant_id": tenant_id, "ontology_id": ontology_id, "embedding_space": SPACE}
    metadata_scope = {"tenant_id": tenant_id, "ontology_version_id": ontology_id, "embedding_space": SPACE}
    if document_ids is not None:
        metadata_scope["document_id"] = {"$in": list(set(document_ids))}
    try:
        doc_ids = list(documents.distinct("document_id", metadata_scope))
        if document_ids is not None and set(doc_ids) != set(document_ids):
            raise PlatformException(
                code="KB_DOCUMENTS_UNAVAILABLE",
                message="One or more selected documents are unavailable for KB Chat. Refresh your document selection.",
                status_code=422,
            )
        if not doc_ids:
            return []
        _, vectors = embed([query], "query")
        scope["document_id"] = {"$in": doc_ids}
        projection = {"_id": 0, "chunk_id": 1, "chunk_index": 1, "document_id": 1, "source_name": 1, "text": 1}
        try:
            results = list(chunks.aggregate([
                {"$vectorSearch": {"index": settings.ONTOLOGY_VECTOR_INDEX, "path": "embedding",
                                   "queryVector": vectors[0], "numCandidates": top_k * 20, "limit": top_k, "filter": scope}},
                {"$project": {**projection, "score": {"$meta": "vectorSearchScore"}}},
            ]))
            if results or any(index.get("queryable") for index in chunks.list_search_indexes(settings.ONTOLOGY_VECTOR_INDEX)):
                return results
        except OperationFailure as exc:
            if exc.code not in {20, 27, 40324}:
                raise

        # The Atlas index may be unavailable on the current cluster. Read only
        # selected MongoDB vectors and cap exact search to keep requests bounded.
        query_vector = vectors[0]
        query_norm = math.sqrt(sum(value * value for value in query_vector))
        ranked = []
        rows = chunks.find(scope, {**projection, "embedding": 1}).limit(1001)
        for index, row in enumerate(rows):
            if index == 1000:
                raise PlatformException(
                    code="VECTOR_INDEX_REQUIRED", message="Select fewer documents or configure the Atlas vector index. Exact search supports up to 1,000 excerpts.",
                    status_code=503,
                )
            vector = row.pop("embedding", None)
            if not isinstance(vector, list) or len(vector) != len(query_vector):
                continue
            norm = math.sqrt(sum(value * value for value in vector))
            if norm and query_norm:
                row["score"] = sum(a * b for a, b in zip(vector, query_vector)) / (norm * query_norm)
                ranked.append(row)
        return sorted(ranked, key=lambda row: row["score"], reverse=True)[:top_k]
    except PyMongoError as exc:
        raise PlatformException(
            code="VECTOR_SEARCH_UNAVAILABLE",
            message="MongoDB Vector Search is unavailable. Check the ontology Gemini index configuration.",
            status_code=503,
        ) from exc
