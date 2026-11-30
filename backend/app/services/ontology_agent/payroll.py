"""Starter payroll ontology for an explicit, unconstrained payroll request."""

from app.services.ontology_agent.graph_tools import GraphOperation, GraphProposal


def payroll_starter() -> GraphProposal:
    entities = {
        "Employee": ("employee_id", [("employee_number", "string")]),
        "PayPeriod": ("pay_period_id", [("starts_on", "date"), ("ends_on", "date")]),
        "PayrollRun": ("payroll_run_id", [("pay_period_id", "string"), ("processed_on", "date")]),
        "Payslip": ("payslip_id", [("employee_id", "string"), ("payroll_run_id", "string"), ("currency", "string")]),
        "PayItem": ("pay_item_id", [("payslip_id", "string"), ("item_type", "string"), ("amount", "decimal")]),
    }
    links = [
        ("Employee", "Payslip", "employee_id", "receives"),
        ("PayPeriod", "PayrollRun", "pay_period_id", "covers"),
        ("PayrollRun", "Payslip", "payroll_run_id", "produces"),
        ("Payslip", "PayItem", "payslip_id", "contains"),
    ]
    operations = []
    for entity, (key, fields) in entities.items():
        operations.append(GraphOperation(op="add_entity", values={"name": entity, "label": entity}))
        operations.append(GraphOperation(op="add_attribute", entity=entity, values={
            "name": key, "datatype": "string", "is_primary_key": True, "is_nullable": False,
        }))
        foreign_keys = {field for _, child, field, _ in links if child == entity}
        for field, datatype in fields:
            operations.append(GraphOperation(op="add_attribute", entity=entity, values={
                "name": field, "datatype": datatype, "is_foreign_key": field in foreign_keys,
                "is_nullable": field not in foreign_keys,
            }))
    for parent, child, key, name in links:
        operations.append(GraphOperation(op="add_relationship", values={
            "name": name, "source_entity_id": parent, "target_entity_id": child,
            "source_attribute_name": key, "target_attribute_name": key,
            "cardinality": "1:N", "cascade_rule": "RESTRICT",
        }))
    return GraphProposal(
        message="This payroll starter links employees and pay periods to runs, payslips, and earnings or deduction line items. It assumes one pay period per run and one employee per payslip.",
        operations=operations,
        next_steps=["Add payroll run statuses", "Model corrections and off-cycle runs"],
    )
