"""Project-scoped semantic evidence for column proposals."""

import json
import heapq
import math
import re
import time

from rapidfuzz import fuzz

from app.core.errors import PlatformException
from app.db.store import store
from app.services.ontology_embeddings import embed


def tokens(text: str) -> str:
    return " ".join(re.findall(r"[a-z0-9]+", re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", text).lower()))


def _unit(vector):
    norm = math.sqrt(sum(value * value for value in vector)) or 1
    return [value / norm for value in vector]


def cosine(left, right):
    return max(0.0, sum(a * b for a, b in zip(left, right))) if left and right else 0.0


def ontology_records(ontology):
    if not ontology:
        return []
    records = []
    for entity in ontology.entities:
        records.append((entity.entity_id, f"{entity.name} {entity.label} {entity.description or ''}"))
        for item in entity.attributes:
            records.append((item.attribute_id, f"{entity.name}.{item.name} {item.label} {item.datatype} {item.description or ''} {' '.join(item.aliases)}"))
    for concept in ontology.concepts:
        records.append((concept.concept_id, f"{concept.label} {ontology.domain or ''} {concept.definition} {concept.datatype_expectation or ''} {' '.join(concept.aliases)}"))
    for relation in ontology.relationships:
        records.append((relation.relationship_id, f"{relation.name} {relation.source_entity_name or relation.source_entity_id}.{relation.source_attribute_name or ''} → {relation.target_entity_name or relation.target_entity_id}.{relation.target_attribute_name or ''} {relation.cardinality} {relation.description or ''}"))
    return [(key, value[:650]) for key, value in records]


def enrich_fields(tenant_id, dataset, fields):
    profile = store.get_latest_profile_for_dataset(tenant_id, dataset.dataset_id)
    metrics = profile.column_metrics if profile else {}
    for field in fields:
        stats = metrics.get(field["name"], {})
        field["profile"] = {
            key: value for key, value in stats.items()
            if key in {"null_count", "null_rate", "distinct_count", "unique_count", "duplicate_count", "min_length", "max_length"}
            and isinstance(value, (int, float)) and math.isfinite(value)
        }
        null_percentage = stats.get("null_percentage")
        if isinstance(null_percentage, (int, float)) and math.isfinite(null_percentage):
            field["profile"]["null_rate"] = null_percentage / 100
    return profile.profile_id if profile else None


def field_vectors(source, target, records):
    # Never transmit record samples or individually observed values.
    corpus = [
        json.dumps({key: field.get(key) for key in ("name", "datatype", "description", "table")}, ensure_ascii=False)
        for field in [*source, *target]
    ] + [value for _, value in records]
    vectors = []
    deadline = time.monotonic() + 35
    try:
        for start in range(0, len(corpus), 48):
            _, part = embed(corpus[start:start + 48], "document", deadline=deadline)
            vectors.extend(_unit(vector) for vector in part)
    except PlatformException:
        return None
    return vectors


def datatype_family(datatype):
    kind = datatype.lower().split("(")[0].strip()
    for family, aliases in {
        "text": ("char", "string", "text", "clob"),
        "number": ("int", "decimal", "numeric", "float", "double", "number", "real", "money"),
        "date": ("date", "time"),
        "boolean": ("bool", "bit"),
        "identifier": ("uuid", "objectid", "uniqueidentifier"),
    }.items():
        if any(alias in kind for alias in aliases):
            return family
    return kind


def ranked_candidates(source, target, records, vectors, ontology, history):
    source_length = len(source)
    source_metadata = [(tokens(field["name"]), tokens(field.get("description") or ""), datatype_family(field["datatype"]))
                       for field in source]
    record_vectors = vectors[source_length + len(target):] if vectors else []
    bindings = {}
    for binding in ontology.bindings if ontology else ():
        if binding.reviewer_state.upper() == "APPROVED":
            bindings.setdefault(binding.physical_object_id, set()).add(binding.concept_id)
    def bound_concepts(field):
        return bindings.get(field.get("field_id"), set()) | bindings.get(f"{field.get('dataset_id')}.{field['name']}", set())

    record_terms = [tokens(description) for _, description in records] if not vectors else []

    def terminology(field):
        name = tokens(field["name"])
        if len(name.split()) < 2 and len(name) < 5:
            return set()
        scored = ((fuzz.token_set_ratio(name, term), index) for index, term in enumerate(record_terms))
        return {index for score, index in heapq.nlargest(3, scored) if score >= 90}

    source_terms = [terminology(field) for field in source] if record_terms else []
    source_bindings = [bound_concepts(field) for field in source]
    result = {}
    for ti, target_field in enumerate(target):
        target_name, target_description = tokens(target_field["name"]), tokens(target_field.get("description") or "")
        target_family = datatype_family(target_field["datatype"])
        target_terms = terminology(target_field) if record_terms else set()
        target_bindings = bound_concepts(target_field)
        tv = vectors[source_length + ti] if vectors else None
        related = sorted(
            ((cosine(tv, vector), index) for index, vector in enumerate(record_vectors)), reverse=True,
        )[:3]
        ranked = []
        for si, source_field in enumerate(source):
            source_name, description, family = source_metadata[si]
            lexical = fuzz.ratio(source_name, target_name) / 100
            descriptor = fuzz.token_set_ratio(description, target_description) / 100
            sv = vectors[si] if vectors else None
            semantic = cosine(sv, tv)
            fit = family == target_family
            shared = sorted(source_bindings[si] & target_bindings)
            past = history.get((source_field["name"], target_field["name"]))
            score = max(0.72 * lexical + 0.2 * fit, 0.40 * semantic + 0.27 * lexical + 0.18 * fit + 0.10 * descriptor)
            evidence = []
            if shared:
                score = max(score, 0.96 if fit else 0.75)
                evidence.extend(f"Approved ontology binding: {key}" for key in shared)
            if past:
                score = max(score, 0.93 if fit else 0.74)
                evidence.append(f"Approved mapping: {past}")
            for similarity, index in related:
                shared_similarity = min(similarity, cosine(sv, record_vectors[index]))
                if shared_similarity >= 0.55:
                    key, description = records[index]
                    evidence.append(f"Ontology {key}: {description}")
                    score += 0.035
                    if fit and semantic >= 0.8 and shared_similarity >= 0.8:
                        score = max(score, 0.45 * semantic + 0.34 * shared_similarity + 0.16)
            if target_terms:
                for index in sorted(source_terms[si] & target_terms):
                    key, description = records[index]
                    evidence.append(f"Ontology terminology {key}: {description}")
                    score += 0.04
            if fit:
                evidence.append("Compatible datatype family")
            if semantic >= 0.70:
                evidence.append(f"Field metadata embedding similarity: {semantic:.0%}")
            if descriptor >= 0.75:
                evidence.append("Similar field descriptions")
            if lexical >= 0.75:
                evidence.append("Similar physical column names")
            if source_field.get("is_primary_key") and target_field.get("is_primary_key"):
                evidence.append("Both columns are primary keys")
                score += 0.03
            source_profile, target_profile = source_field.get("profile", {}), target_field.get("profile", {})
            if source_profile and target_profile:
                left, right = source_profile.get("null_rate"), target_profile.get("null_rate")
                if left is not None and right is not None and abs(left - right) <= 0.05:
                    evidence.append("Similar sampled null rates")
                    score += 0.02
            ranked.append((round(min(score, 0.99), 3), source_field["name"], evidence))
        result[target_field["name"]] = sorted(ranked, key=lambda item: (-item[0], item[1]))[:6]
    return result
