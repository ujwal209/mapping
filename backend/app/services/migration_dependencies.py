from graphlib import CycleError, TopologicalSorter
import re

from app.core.errors import PlatformException

_REFERENCE = re.compile(r'Key \(([\w, ]+)\)=.*? is not present in table "([^"]+)"')
_COLUMNS = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
_UNIQUE_KEY = re.compile(r'Key \(([^()]+)\)=\(.*?\) already exists\.', re.DOTALL)


def observed_unique_columns(runs, target_system_id):
    keys = {}
    for run in runs:
        if run.target_system_id != target_system_id:
            continue
        for error in run.error_records:
            if "23505" not in error.error_message:
                continue
            match = _UNIQUE_KEY.search(error.error_message)
            if match:
                columns = tuple(field.strip() for field in match[1].split(","))
                if columns and all(_COLUMNS.fullmatch(field) for field in columns):
                    keys.setdefault(error.target_table, set()).add(columns)
    return keys


def foreign_key_reference(message):
    if "23503" not in message:
        return None
    detail = message.replace(chr(92) + '"', '"')
    match = _REFERENCE.search(detail)
    if match:
        fields = tuple(field.strip() for field in match[1].split(","))
        if all(_COLUMNS.fullmatch(field) for field in fields):
            return match[2], fields
    return None


def observed_references(runs, target_system_id):
    references = {}
    for run in runs:
        if run.target_system_id != target_system_id:
            continue
        for error in run.error_records:
            reference = foreign_key_reference(error.error_message)
            if reference:
                references.setdefault(error.target_table, set()).add(reference)
    return references


def ordered_tables(configs, parents, requested_order=None):
    by_target = {config.target_table: config for config in configs}
    if len(by_target) != len(configs):
        raise PlatformException(
            code="DUPLICATE_MIGRATION_TARGET", message="Multiple selected pairs write to the same destination table.",
            remediation_hint="Select one mapping pair per destination table for this run.", status_code=422,
        )
    graph = {table: sorted(set(parents.get(table, ())) & by_target.keys() - {table}) for table in by_target}
    try:
        suggested = list(TopologicalSorter(graph).static_order())
    except CycleError as exc:
        raise PlatformException(
            code="CYCLIC_TABLE_DEPENDENCIES", message="Table dependencies form a cycle: " + " → ".join(exc.args[1]),
            remediation_hint="Review dependencies and stage cyclic relationships through a separate, reviewed load plan.",
            status_code=422,
        ) from exc
    if requested_order is None:
        return [by_target[table] for table in suggested]
    if len(requested_order) != len(by_target) or set(requested_order) != by_target.keys():
        raise PlatformException(
            code="INVALID_MIGRATION_ORDER", message="The load order must include each selected target table exactly once.",
            remediation_hint="Reset to the recommended order and make your changes again.", status_code=422,
        )
    positions = {table: index for index, table in enumerate(requested_order)}
    for child in requested_order:
        late = [parent for parent in graph[child] if positions[parent] > positions[child]]
        if late:
            raise PlatformException(
                code="UNSAFE_MIGRATION_ORDER",
                message=f"{child} would load before its parent tables: {', '.join(late)}.",
                remediation_hint=f"Move those parent tables above {child} to prevent foreign-key errors.",
                details={"table": child, "parents": late}, status_code=422,
            )
    return [by_target[table] for table in requested_order]
