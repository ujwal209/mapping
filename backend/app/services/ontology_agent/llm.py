"""Groq requests for ontology chat and validated graph proposals."""

import json
import math
import time
from typing import TypeVar

from groq import APIConnectionError, APIStatusError
from langchain_core.exceptions import OutputParserException
from langchain_core.messages import AnyMessage, SystemMessage
from langchain_groq import ChatGroq
from pydantic import BaseModel, ValidationError

from app.core.errors import ErrorCategory, PlatformException
from app.core.groq_manager import groq_manager
from app.core.logging import logger

T = TypeVar("T", bound=BaseModel)

GROQ_MODEL = "openai/gpt-oss-120b"
FALLBACK_MODEL = "openai/gpt-oss-20b"


class StructuredLLM:
    def __init__(self, temperature: float = 0.1):
        self._temperature = temperature
        self.last_model: str | None = None

    def _client(self, api_key: str, model: str = GROQ_MODEL) -> ChatGroq:
        return ChatGroq(
            groq_api_key=api_key,
            model_name=model,
            reasoning_effort="low",
            temperature=self._temperature,
            max_tokens=4096,
            timeout=8,
            max_retries=0,
        )

    def chat(self, messages: list[AnyMessage]) -> str:
        attempted: set[str] = set()
        deadline = time.monotonic() + 28
        while time.monotonic() < deadline:
            try:
                api_key, _ = groq_manager.get_next_key(exclude_keys=attempted, model=GROQ_MODEL)
            except ValueError:
                break
            attempted.add(api_key)
            try:
                response = self._client(api_key).invoke(messages)
                groq_manager.record_success(api_key)
                return str(response.content)
            except (APIStatusError, APIConnectionError) as exc:
                if isinstance(exc, APIStatusError) and exc.status_code == 429:
                    groq_manager.cool_down(api_key, GROQ_MODEL, _retry_delay(exc))
                groq_manager.record_failure(api_key, type(exc).__name__)
        raise RuntimeError("Ask AI could not summarize the conversation.")

    def structured(self, messages: list[AnyMessage], schema: type[T], *, provided_keys: list[str] | None = None) -> T:
        if not provided_keys and not groq_manager.get_keys_count():
            raise PlatformException(
                code="ONTOLOGY_AGENT_NOT_CONFIGURED",
                message="Ask AI needs a Groq API key configured on the backend.",
                status_code=503,
            )

        models = (GROQ_MODEL, FALLBACK_MODEL)
        preferred = GROQ_MODEL
        method = "function_calling"
        schema_prompt = SystemMessage(content="Return a JSON object matching this schema. " + json.dumps(schema.model_json_schema(), ensure_ascii=False))
        attempted: dict[str, set[str]] = {model: set() for model in models}
        rejected_keys: set[str] = set()
        failures: list[int | str] = []
        deadline = time.monotonic() + 28
        key: str | None = None
        model = preferred
        while time.monotonic() < deadline:
            if key is None:
                for candidate in (preferred, next(item for item in models if item != preferred)):
                    try:
                        key, _ = groq_manager.get_next_key(provided_keys, exclude_keys=attempted[candidate] | rejected_keys, model=candidate)
                        model = candidate
                        break
                    except ValueError:
                        continue
                if key is None:
                    break
            try:
                runner = self._client(key, model).with_structured_output(schema, method=method)
                payload = [schema_prompt, *messages] if method == "json_mode" else messages
                parsed = schema.model_validate(runner.invoke(payload))
                groq_manager.record_success(key)
                self.last_model = model
                return parsed
            except APIStatusError as exc:
                reason = exc.status_code
                if reason == 429:
                    groq_manager.cool_down(key, model, _retry_delay(exc))
                if reason == 401:
                    rejected_keys.add(key)
            except APIConnectionError:
                reason = "connection"
            except (json.JSONDecodeError, OutputParserException, ValidationError):
                reason = "response"

            failures.append(reason)
            logger.warning("Ontology model attempt failed (model=%s, format=%s, reason=%s)", model, method, reason)
            if reason == 413:
                break
            if method == "function_calling" and reason in (400, 422, "response"):
                method = "json_mode"
                continue
            groq_manager.record_failure(key, f"Ontology request failed ({reason})")
            attempted[model].add(key)
            if reason == 429:
                preferred = FALLBACK_MODEL if model == GROQ_MODEL else GROQ_MODEL
                method = "json_mode"
            key = None

        retry_after = groq_manager.retry_after(models)
        if 413 in failures:
            raise PlatformException(code="GRAPH_CONTEXT_LIMIT", message="This graph exceeds the model’s context limit.", status_code=422)
        if failures and all(failure in (401, 403) for failure in failures):
            raise PlatformException(
                code="ONTOLOGY_AGENT_ACCESS_DENIED",
                message="Groq rejected the configured credentials or model permissions. Check the backend Groq settings.",
                status_code=503,
            )
        if 429 in failures or retry_after is not None:
            raise PlatformException(
                code="ONTOLOGY_AGENT_THROTTLED", message="Ask AI reached its model rate limit. Try again shortly.",
                category=ErrorCategory.THROTTLED, status_code=429, retryable=True,
                details={"retry_after_seconds": retry_after} if retry_after is not None else {},
            )
        if failures and all(failure in (400, 422, "response") for failure in failures):
            raise PlatformException(
                code="ONTOLOGY_AGENT_RESPONSE_INVALID",
                message="Ask AI couldn’t read the model’s response. Try a shorter request or name the graph items explicitly.",
                status_code=502, retryable=True,
            )
        raise PlatformException(
            code="COPILOT_UNAVAILABLE", message="Ask AI couldn’t reach its model. Try again shortly.",
            category=ErrorCategory.TRANSIENT_NETWORK, status_code=503, retryable=True,
        )


def _retry_delay(error: APIStatusError) -> float:
    try:
        delay = float(error.response.headers.get("Retry-After", "30"))
        return max(1.0, delay) if math.isfinite(delay) else 30.0
    except ValueError:
        return 30.0


def build_llm(model_override: str | None = None, temperature: float = 0.1) -> StructuredLLM:
    # Request-provided model names stay ignored. The service uses its supported models.
    return StructuredLLM(temperature=temperature)
