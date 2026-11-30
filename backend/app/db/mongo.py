"""
MongoDB Client and Persistence Adapter.

Connects to database 'mapping' (or DB_NAME from env) using the fully-resolved
URI from settings.resolved_mongo_uri — which injects MONGODB_USERNAME /
MONGODB_PASSWORD into MONGODB_URI when necessary.

Retry failed startup connections on demand. Reuse the established client so
PyMongo can recover from temporary outages after startup.
"""

import threading
from time import monotonic
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse, urlunparse

from pymongo import MongoClient
from pymongo.database import Database
from pymongo.collection import Collection
from pymongo.errors import PyMongoError

from app.core.config import settings
from app.core.logging import logger

_CONNECT_RETRY_SECONDS = 3

# ============================================================
# Helpers
# ============================================================
def _mask_uri(uri: Optional[str]) -> str:
    """
    Mask credentials inside a MongoDB URI for safe logging.
    mongodb+srv://user:pass@host/db → mongodb+srv://user:****@host/db
    """
    if not uri:
        return "[NOT_SET]"
    try:
        p = urlparse(uri)
        if "@" not in (p.netloc or ""):
            return uri
        creds, host = p.netloc.rsplit("@", 1)
        if ":" in creds:
            user, _ = creds.split(":", 1)
            new_netloc = f"{user}:****@{host}"
        else:
            new_netloc = f"****@{host}"
        return urlunparse(
            (p.scheme, new_netloc, p.path, p.params, p.query, p.fragment)
        )
    except Exception:
        # Last-resort masking
        return "***masked***"


# ============================================================
# Manager
# ============================================================
class MongoDBManager:
    """
    Thread-safe MongoDB client manager for the migration platform.
    Connects to the configured database and manages document lifecycle.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._client: Optional[MongoClient] = None
        self._db: Optional[Database] = None
        self._next_connect_attempt = 0.0
        self._last_error: Optional[str] = None
        self.get_database()

    def _init_connection(self) -> None:
        """Initialize MongoDB client using the resolved URI."""
        uri = settings.resolved_mongo_uri
        db_name = settings.DB_NAME or "mapping"

        if not uri:
            self._last_error = (
                "No MongoDB URI configured. "
                "Set MONGODB_URI (and optionally MONGODB_USERNAME / MONGODB_PASSWORD) "
                "in backend/.env"
            )
            logger.error(f"[MongoDB] {self._last_error}")
            return

        masked = _mask_uri(uri)
        try:
            if self._client is None:
                self._client = MongoClient(
                    uri,
                    serverSelectionTimeoutMS=5000,
                    connectTimeoutMS=5000,
                    socketTimeoutMS=5000,
                    maxPoolSize=50,
                    retryWrites=True,
                )
            # Verify connectivity with admin ping
            self._client.admin.command("ping")
            database = self._client[db_name]
            self._ensure_indexes(database)
            self._db = database
            self._last_error = None
            logger.info(
                f"[MongoDB] Connected successfully → uri={masked} db={db_name}"
            )
        except (PyMongoError, ValueError) as exc:
            self._last_error = type(exc).__name__
            logger.warning(
                "[MongoDB] Connection attempt failed (database=%s, error=%s, code=%s)",
                db_name, self._last_error, getattr(exc, "code", None),
            )

    def _ensure_indexes(self, database: Database):
        try:
            database["projects"].create_index(
                [("tenant_id", 1), ("project_id", 1)], unique=True
            )
            database["projects"].create_index(
                [("tenant_id", 1), ("created_at", -1), ("project_id", 1)]
            )
            database["migration_runs"].create_index(
                [("tenant_id", 1), ("project_id", 1), ("created_at", -1), ("run_id", 1)],
                name="migration_activity_by_project",
            )
            database["systems"].create_index(
                [("tenant_id", 1), ("system_id", 1)], unique=True
            )
            database["systems"].create_index([("tenant_id", 1), ("project_id", 1), ("kind", 1)])
            database["ontologies"].create_index([("tenant_id", 1), ("project_id", 1)])
            database["ontologies"].create_index(
                [("tenant_id", 1), ("project_id", 1), ("identity_key", 1)],
                unique=True, partialFilterExpression={"identity_key": {"$type": "string"}},
                name="unique_project_ontology_name_version",
            )
            database["endpoints"].create_index(
                [("tenant_id", 1), ("system_id", 1)]
            )
            database["datasets"].create_index(
                [("tenant_id", 1), ("dataset_id", 1)], unique=True
            )
            database["ontologies"].create_index(
                [("tenant_id", 1), ("ontology_version_id", 1)], unique=True
            )
            database["mappings"].create_index(
                [("tenant_id", 1), ("mapping_version_id", 1)], unique=True
            )
            database["rule_packages"].create_index(
                [("tenant_id", 1), ("rule_package_id", 1)], unique=True
            )
            database["manifests"].create_index(
                [("tenant_id", 1), ("manifest_id", 1)], unique=True
            )
            database["runs"].create_index(
                [("tenant_id", 1), ("run_id", 1)], unique=True
            )
            database["user_activity"].create_index([("tenant_id", 1), ("user_id", 1), ("timestamp", -1), ("activity_id", -1)])
            database["audit_events"].create_index([("tenant_id", 1), ("timestamp", -1), ("event_id", -1)])
            database["audit_events"].create_index([("tenant_id", 1), ("actor", 1), ("timestamp", -1), ("event_id", -1)])
            database["audit_events"].create_index(
                [("tenant_id", 1), ("correlation_id", 1)]
            )
            database["lineage"].create_index(
                [("tenant_id", 1), ("run_id", 1), ("target_record_id", 1)]
            )
            database["destination_mappings"].create_index(
                [("tenant_id", 1), ("destination_system_id", 1)]
            )
            database["ontology_rag_documents"].create_index(
                [("tenant_id", 1), ("ontology_version_id", 1)]
            )
            database["ontology_chunks"].create_index(
                [("tenant_id", 1), ("ontology_id", 1)]
            )
            database["ontology_chunks"].create_index([("chunk_id", 1)], unique=True)
            database["users"].create_index([("email", 1)], unique=True)
            database["users"].create_index([("user_id", 1)], unique=True)
            logger.info("[MongoDB] Indexes verified")
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MongoDB] Index creation warning: {e}")

    # ------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------
    @property
    def is_connected(self) -> bool:
        return self.get_database() is not None

    @property
    def last_error(self) -> Optional[str]:
        return self._last_error

    def get_database(self) -> Optional[Database]:
        if self._db is not None or monotonic() < self._next_connect_attempt:
            return self._db
        if not self._lock.acquire(blocking=False):
            return self._db
        try:
            if self._db is None and monotonic() >= self._next_connect_attempt:
                self._init_connection()
                if self._db is None:
                    self._next_connect_attempt = monotonic() + _CONNECT_RETRY_SECONDS
        finally:
            self._lock.release()
        return self._db

    def get_collection(self, collection_name: str) -> Optional[Collection]:
        database = self.get_database()
        return database[collection_name] if database is not None else None

    def upsert_document(
        self,
        collection_name: str,
        filter_dict: Dict[str, Any],
        doc: Dict[str, Any],
    ) -> bool:
        collection = self.get_collection(collection_name)
        if collection is None:
            logger.warning(
                f"[MongoDB] SKIP write → collection={collection_name} "
                f"(not connected, last_error={self._last_error})"
            )
            return False
        try:
            clean_doc = dict(doc)
            clean_doc.pop("_id", None)
            collection.update_one(filter_dict, {"$set": clean_doc}, upsert=True)
            return True
        except Exception as e:  # noqa: BLE001
            logger.error(
                f"[MongoDB] Upsert failed → collection={collection_name} "
                f"filter={filter_dict} error={e}"
            )
            return False

    def find_one(
        self, collection_name: str, filter_dict: Dict[str, Any]
    ) -> Optional[Dict[str, Any]]:
        collection = self.get_collection(collection_name)
        if collection is None:
            return None
        try:
            return collection.find_one(filter_dict, {"_id": 0})
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MongoDB] find_one failed → {collection_name}: {e}")
            return None

    def find_many(
        self,
        collection_name: str,
        filter_dict: Dict[str, Any],
        limit: int = 500,
    ) -> List[Dict[str, Any]]:
        collection = self.get_collection(collection_name)
        if collection is None:
            return []
        try:
            return list(
                collection.find(filter_dict, {"_id": 0}).limit(limit)
            )
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MongoDB] find_many failed → {collection_name}: {e}")
            return []

    def find(
        self,
        collection_name: str,
        filter_dict: Dict[str, Any],
        limit: int = 500,
    ) -> List[Dict[str, Any]]:
        return self.find_many(collection_name, filter_dict, limit)

    def delete_one(self, collection_name: str, filter_dict: Dict[str, Any]) -> bool:
        collection = self.get_collection(collection_name)
        if collection is None:
            return False
        try:
            collection.delete_one(filter_dict)
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MongoDB] delete_one failed → {collection_name}: {e}")
            return False

    def delete_many(self, collection_name: str, filter_dict: Dict[str, Any]) -> int:
        collection = self.get_collection(collection_name)
        if collection is None:
            return 0
        try:
            return collection.delete_many(filter_dict).deleted_count
        except Exception as e:  # noqa: BLE001
            logger.warning(f"[MongoDB] delete_many failed → {collection_name}: {e}")
            return 0


# ============================================================
# Global singleton
# ============================================================
mongo_manager = MongoDBManager()
