from graphlib import CycleError, TopologicalSorter
import re

from app.core.errors import PlatformException

_REFERENCE = re.compile(r'Key \(([\w, ]+)\)=.*? is not present in table "([^"]+)"')
_COLUMNS = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')


def observed_references(runs, target_system_id):
    references = {}
    for run in runs:
        if run.target_system_id != target_system_id:
            continue
        for error in run.error_records:
            if "23503" not in error.error_message:
                continue
            detail = error.error_message.replace(chr(92) + '"', '"')
            match = _REFERENCE.search(detail)
            if match:
                fields = tuple(field.strip() for field in match[1].split(","))
                if all(_COLUMNS.fullmatch(field) for field in fields):
                    references.setdefault(error.target_table, set()).add((match[2], fields))
    return references


def ordered_tables(configs, parents):
    by_target = {config.target_table: config for config in configs}
    graph = {table: sorted(set(parents.get(table, ())) & by_target.keys() - {table}) for table in by_target}
    try:
        return [by_target[table] for table in TopologicalSorter(graph).static_order()]
    except CycleError as exc:
        raise PlatformException(
            code="CYCLIC_TABLE_DEPENDENCIES", message="Table dependencies form a cycle: " + " → ".join(exc.args[1]),
            remediation_hint="Review dependencies and stage cyclic relationships through a separate, reviewed load plan.",
            status_code=422,
        ) from exc
