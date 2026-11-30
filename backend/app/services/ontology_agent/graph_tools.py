"""Validate and simulate ontology graph operations before an approved write."""
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

from app.models.canonical import EntityAttribute, OntologyEntity, OntologyRelationship, OntologyVersion


class GraphOperation(BaseModel):
    op: Literal[
        "add_entity", "edit_entity", "remove_entity", "add_attribute", "edit_attribute",
        "remove_attribute", "add_relationship", "edit_relationship", "remove_relationship",
        "move_entity", "arrange", "edit_ontology",
    ]
    target: str = ""
    entity: str = ""
    values: dict[str, Any] = Field(default_factory=dict)


class GraphProposal(BaseModel):
    message: str = ""
    operations: list[GraphOperation] = Field(default_factory=list, max_length=40)
    next_steps: list[str] = Field(default_factory=list, max_length=3)

    @model_validator(mode="after")
    def require_response(self):
        if not self.message.strip() and not self.operations:
            raise ValueError("A graph proposal requires a reply or at least one operation.")
        return self


ENTITY_FIELDS = {"name", "label", "description", "category"}
ATTR_FIELDS = {"name", "label", "description", "datatype", "is_primary_key", "is_foreign_key",
               "is_nullable", "is_unique", "is_indexed", "is_pii", "foreign_key_target", "default_value", "aliases"}
REL_FIELDS = {"name", "label", "description", "source_entity_id", "target_entity_id",
              "source_attribute_name", "target_attribute_name", "relation_type", "cardinality",
              "cascade_rule", "is_bidirectional"}


def _find(items, ref: str, id_field: str):
    if not isinstance(ref, str) or not ref.strip():
        raise ValueError("Select a graph record by ID or name.")
    matches = [item for item in items if ref == getattr(item, id_field) or ref.casefold() == item.name.casefold()]
    if len(matches) != 1:
        raise ValueError(f"Graph reference is missing or ambiguous: {ref}")
    return matches[0]


def _values(op: GraphOperation, allowed: set[str]) -> dict:
    if not op.values or op.values.keys() - allowed:
        raise ValueError(f"Invalid fields for {op.op}.")
    values = dict(op.values)
    if "name" in values:
        name = values["name"]
        if not isinstance(name, str) or not name.strip() or len(name) > 120:
            raise ValueError("Names must contain 1–120 characters.")
        values["name"] = name.strip()
    return values


def _unique(items, name: str, omit=None):
    if any(item is not omit and item.name.casefold() == name.casefold() for item in items):
        raise ValueError(f"A graph record named {name} already exists.")


def _describe(values: dict) -> str:
    return ", ".join(f"{key} = {str(value)[:240]}" for key, value in values.items())


def _position(x, y):
    if not isinstance(x, (int, float)) or not isinstance(y, (int, float)) or not (-100000 <= x <= 100000 and -100000 <= y <= 100000):
        raise ValueError("Graph coordinates must be finite numbers in range.")
    return {"x": x, "y": y}


def simulate(ontology: OntologyVersion, operations: list[GraphOperation]) -> tuple[OntologyVersion, list[str]]:
    graph = ontology.model_copy(deep=True)
    summary = []
    for op in operations:
        kind = op.op
        if kind == "add_entity":
            values = _values(op, ENTITY_FIELDS)
            entity = OntologyEntity.model_validate(values)
            _unique(graph.entities, entity.name)
            index = len(graph.entities)
            entity.position = _position(48 + (index % 4) * 300, 48 + (index // 4) * 170)
            graph.entities.append(entity)
            summary.append(f"Add **{entity.name}**" + (f" · {entity.description}" if entity.description else ""))
        elif kind in ("edit_entity", "remove_entity", "move_entity"):
            current = _find(graph.entities, op.target, "entity_id")
            if kind == "remove_entity":
                graph.entities.remove(current)
                removed = {current.entity_id.casefold(), current.name.casefold()}
                graph.relationships = [
                    rel for rel in graph.relationships if not removed.intersection(
                        (value or "").casefold() for value in (
                            rel.source_entity_id, rel.target_entity_id, rel.source_entity_name,
                            rel.target_entity_name, rel.source_entity, rel.target_entity,
                        )
                    )
                ]
                summary.append(f"Delete entity and its linked relationships: {current.name}")
            elif kind == "move_entity":
                coords = _values(op, {"x", "y"})
                current.position = _position(coords.get("x"), coords.get("y"))
                summary.append(f"Move {current.name} to ({current.position['x']}, {current.position['y']})")
            else:
                changes = _values(op, ENTITY_FIELDS)
                replacement = OntologyEntity.model_validate({**current.model_dump(), **changes})
                _unique(graph.entities, replacement.name, current)
                graph.entities[graph.entities.index(current)] = replacement
                summary.append(f"Update entity {current.name}: {_describe(changes)}")
        elif kind.endswith("_attribute"):
            entity = _find(graph.entities, op.entity, "entity_id")
            if kind == "add_attribute":
                values = _values(op, ATTR_FIELDS)
                attribute = EntityAttribute.model_validate(values)
                _unique(entity.attributes, attribute.name)
                entity.attributes.append(attribute)
                qualifiers = [attribute.datatype]
                if attribute.is_primary_key:
                    qualifiers.append("primary key")
                if attribute.is_foreign_key:
                    qualifiers.append("foreign key")
                summary.append(f"`{attribute.name}` ({', '.join(qualifiers)})")
            else:
                current = _find(entity.attributes, op.target, "attribute_id")
                for relation in graph.relationships:
                    for side in ("source", "target"):
                        if getattr(relation, f"{side}_entity_id") == entity.entity_id and getattr(relation, f"{side}_attribute_name") == current.name:
                            setattr(relation, f"{side}_attribute_name", None if kind == "remove_attribute" else op.values.get("name", current.name))
                if kind == "remove_attribute":
                    entity.attributes.remove(current)
                    summary.append(f"Delete attribute: {entity.name}.{current.name}")
                else:
                    values = _values(op, ATTR_FIELDS)
                    data = {**current.model_dump(exclude={"is_pk", "is_fk", "nullable"}), **values}
                    replacement = EntityAttribute.model_validate(data)
                    _unique(entity.attributes, replacement.name, current)
                    entity.attributes[entity.attributes.index(current)] = replacement
                    summary.append(f"Update attribute {entity.name}.{current.name}: {_describe(values)}")
        elif kind.endswith("_relationship"):
            current = None if kind == "add_relationship" else _find(graph.relationships, op.target, "relationship_id")
            if kind == "remove_relationship":
                graph.relationships.remove(current)
                summary.append(f"Delete relationship: {current.name}")
                continue
            changes = _values(op, REL_FIELDS)
            data = {**(current.model_dump() if current else {}), **changes}
            for side in ("source", "target"):
                entity = _find(graph.entities, data.get(f"{side}_entity_id", ""), "entity_id")
                attribute = data.get(f"{side}_attribute_name")
                if attribute and not any(item.name == attribute for item in entity.attributes):
                    raise ValueError(f"Unknown relationship attribute: {entity.name}.{attribute}")
                data.update({f"{side}_entity_id": entity.entity_id, f"{side}_entity_name": entity.name, f"{side}_entity": entity.name})
            relationship = OntologyRelationship.model_validate(data)
            _unique(graph.relationships, relationship.name, current)
            if current:
                graph.relationships[graph.relationships.index(current)] = relationship
            else:
                graph.relationships.append(relationship)
            source = relationship.source_entity_name
            target = relationship.target_entity_name
            if relationship.source_attribute_name:
                source += f".{relationship.source_attribute_name}"
            if relationship.target_attribute_name:
                target += f".{relationship.target_attribute_name}"
            extras = {key: value for key, value in changes.items() if key in {"cascade_rule", "relation_type", "description", "is_bidirectional"}}
            details = f" · {_describe(extras)}" if extras else ""
            summary.append(f"{'Update' if current else 'Add'} **{relationship.name}** · `{source}` → `{target}` · {relationship.cardinality.replace('_', ' ').lower()}{details}")
        elif kind == "arrange":
            for index, entity in enumerate(graph.entities):
                entity.position = _position(48 + (index % 4) * 300, 48 + (index // 4) * 170)
            summary.append("Arrange entities in a grid")
        elif kind == "edit_ontology":
            changes = _values(op, {"name", "description", "domain", "version_tag"})
            graph = OntologyVersion.model_validate({**graph.model_dump(), **changes})
            summary.append("Update ontology metadata: " + _describe(changes))
        else:
            raise ValueError("Unsupported graph operation.")

    for relation in graph.relationships:
        for side in ("source", "target"):
            # Imported relationships can have stale IDs and valid name aliases.
            ref = getattr(relation, f"{side}_entity_id")
            name = getattr(relation, f"{side}_entity_name") or getattr(relation, f"{side}_entity")
            entity = next((item for item in graph.entities if item.entity_id == ref), None)
            if entity is None:
                entity = _find(graph.entities, name or ref or "", "entity_id")
            setattr(relation, f"{side}_entity_id", entity.entity_id)
            setattr(relation, f"{side}_entity_name", entity.name)
            setattr(relation, f"{side}_entity", entity.name)
    return graph, summary
