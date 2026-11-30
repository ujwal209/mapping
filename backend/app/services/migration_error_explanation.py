import json
import re

from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, Field

from app.core.logging import get_logger
from app.services.ontology_agent.llm import build_llm

logger = get_logger("migration_error_explanation")

_DIAGNOSTICS = {
    "23505": ("unique constraint", "The destination rejected a duplicate key.",
              "Compare the existing destination row with the incoming row. Skip an existing row if it should stay as-is, or review an upsert using the matching unique key if it should be updated."),
    "23503": ("foreign key", "A referenced row was missing or was still in use.",
              "Check the relevant parent key and the order in which the tables are migrated."),
    "23502": ("required value", "The destination rejected an empty value in a required field.",
              "Review the column mapping and supply a valid source value or an approved fallback."),
    "428C9": ("generated column", "The destination rejected a value for a column it generates.",
              "Review whether the destination should assign the value and check any related foreign-key mappings."),
    "42501": ("permission", "The migration did not have permission for a database operation.",
              "Check the destination connector permissions and access policies."),
    "22P02": ("data type", "An incoming value could not be converted to the expected type.",
              "Compare the source value format with the destination field type and review its transformation."),
}
_CATEGORIES = {
    "UNIQUE_CONSTRAINT": "23505", "FOREIGN_KEY": "23503", "NOT_NULL": "23502",
    "IDENTITY_COLUMN": "428C9", "PERMISSION_DENIED": "42501", "TYPE_MISMATCH": "22P02",
}


class ErrorExplanation(BaseModel):
    summary: str = Field(min_length=1, max_length=500)
    next_step: str = Field(min_length=1, max_length=500)


def explain_migration_error(message: str, category: str = "") -> dict:
    # Extract allowlisted facts. Driver messages can contain row data and connection details.
    codes = "|".join(_DIAGNOSTICS)
    match = re.search(rf'"code"\s*:\s*"({codes})"', message)
    code = match[1] if match else _CATEGORIES.get(category)
    kind, summary, next_step = _DIAGNOSTICS.get(code, (
        "unspecified migration error", "The migration reported an error without a recognized database code.",
        "Open the database details and check the affected table and failed operation before retrying.",
    ))
    keys = re.search(r'Key \(([A-Za-z0-9_, ]{1,150})\)\s*=', message) if code == "23505" else None
    fields = [field.strip() for field in keys[1].split(",")] if keys else []
    if fields:
        summary = f"The destination already has a row with the same key ({', '.join(fields)})."

    if code == "23503":
        reference = re.search(r'Key \(([A-Za-z0-9_, ]+)\)=.*? is not present in table "([A-Za-z0-9_.]+)"',
                              message.replace(chr(92) + '"', '"'))
        if reference:
            fields = [field.strip() for field in reference[1].split(",")]
            parent = reference[2]
            summary = f"The destination is missing a matching row in {parent} for ({', '.join(fields)})."
            next_step = f"Load {parent} first and verify the matching key values in both tables. If the parent row is missing from the source, correct the source or mapping before retrying."
        if "was held" in message or message.startswith("Load the parent tables first:"):
            summary = message[:500]
    facts = {"type": kind, "sqlstate": code, "key_columns": fields,
             "meaning": summary, "possible_next_step": next_step}
    try:
        explanation = build_llm(temperature=0).structured([
            SystemMessage(content=(
                "Explain a migration error to a data operator in plain language. Use only the supplied facts. "
                "Write a concise summary and a separate practical next step. Keep possible fixes conditional. "
                "Never claim a change was made, invent values, or recommend deleting rows or constraints."
            )),
            HumanMessage(content=json.dumps(facts)),
        ], ErrorExplanation)
        return {**explanation.model_dump(), "source": "ai"}
    except Exception as exc:
        logger.info("Migration error explanation used the database-code fallback (%s)", type(exc).__name__)
        return {"summary": summary, "next_step": next_step, "source": "diagnostic"}
