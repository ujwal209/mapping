import pytest

from app.api.routers.transformations import TestTransformRequest as PreviewRequest, test_dsl as preview
from app.core.errors import PlatformException
from app.services.transforms import catalog_service
from app.services.transforms.dsl_compiler import validate_dsl_expression


@pytest.mark.parametrize("expression", [
    "unknown_function(source[0])", "upper()", "replace(source[0], '-')",
    "source[1]", "source[-1]", "source[0.5]", "substr(source[0], 'wrong')", "round('wrong')",
])
def test_invalid_transformations_fail_static_validation(expression):
    with pytest.raises(ValueError):
        validate_dsl_expression(expression, source_count=1)


def test_validator_reports_python_syntax_and_rejects_method_calls():
    with pytest.raises(ValueError, match="Invalid Python expression at line 1, column"):
        validate_dsl_expression("upper(source[0]", source_count=1)
    with pytest.raises(ValueError, match="supported function names"):
        validate_dsl_expression("source[0].upper()", source_count=1)


def test_ai_generated_expression_is_validated_and_sample_stays_local(monkeypatch):
    from fastapi import HTTPException
    from app.api.routers import transformations

    class Model:
        expression = "upper(trim(value))"

        def structured(self, messages, schema):
            assert all("private sample" not in message.content for message in messages)
            return schema(expression=self.expression)

    model = Model()
    monkeypatch.setattr(transformations, "build_llm", lambda **_: model)
    request = transformations.GenerateTransformationRequest(instruction="Trim and uppercase", sample="  private sample  ")
    assert transformations.generate_transformation(request, auth=None)["result"] == "PRIVATE SAMPLE"
    model.expression = "invented(value)"
    with pytest.raises(HTTPException) as rejected:
        transformations.generate_transformation(request, auth=None)
    assert rejected.value.status_code == 422


def test_preview_and_creation_validate_the_same_sample(monkeypatch):
    catalog = catalog_service.TransformCatalogService()
    monkeypatch.setattr(catalog, "ensure_seeded", lambda *_: None)
    monkeypatch.setattr(catalog, "get_by_key", lambda *_: None)
    writes = []
    monkeypatch.setattr(catalog_service.mongo_manager, "upsert_document", lambda *args: writes.append(args) or True)

    bad = PreviewRequest(dsl_expression="round(source[0])", source_values=["not numeric"])
    assert preview(bad, auth=None)["valid"] is False
    with pytest.raises(PlatformException, match="Transformation validation failed"):
        catalog.create_custom("tenant", "custom_bad", "Bad", dsl_expression=bad.dsl_expression, sample_values=bad.source_values)
    assert writes == []

    good = PreviewRequest(dsl_expression="upper(trim(source[0]))", source_values=[" Alice "])
    assert preview(good, auth=None)["result"] == "ALICE"
    catalog.create_custom("tenant", "custom_good", "Good", dsl_expression=good.dsl_expression, sample_values=good.source_values)
    assert len(writes) == 1
