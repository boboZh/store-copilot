"""Run with uv run --with openapi-spec-validator python docs/contracts/test_contracts.py."""
import json
import re
import unittest
from pathlib import Path

import yaml
from openapi_schema_validator import OAS30Validator

ROOT = Path(__file__).resolve().parent
IAM = yaml.safe_load((ROOT / "base-platform.yaml").read_text())
API = yaml.safe_load((ROOT / "openapi.yaml").read_text())
SCHEMAS = API["components"]["schemas"]


def body(operation):
    return operation["requestBody"]["content"]["application/json"]["schema"]


class ContractTests(unittest.TestCase):
    def test_ai_batch_contract(self):
        self.assertEqual(API["info"]["version"], "0.1.14")
        for name, pending in [("MemoStatus", "PENDING"), ("InspectionStatus", "PROCESSING")]:
            for part in (pending, "60 秒", "120 秒", "180 秒"):
                self.assertIn(part, SCHEMAS[name]["description"])
            self.assertIn("FAILED", SCHEMAS[name]["enum"])
        schema = (ROOT / "schema.prisma").read_text()
        for field in ("ai_batch_started_at", "ai_execution_started_at", "ai_attempt_count"):
            self.assertEqual(schema.count(f'@map("{field}")'), 2)

    def test_historical_report_fields(self):
        uid = "00000000-0000-4000-8000-000000000001"
        for name in ("Memo", "Inspection"):
            self.assertIn("ai_batch_started_at", SCHEMAS[name]["required"])
            field = SCHEMAS[name]["properties"]["ai_batch_started_at"]
            self.assertTrue(field["readOnly"])
            self.assertEqual(field["format"], "date-time")
        for name, key, identity in (("MemoCard", "tag_items", "id"), ("Card", "tag_items", "id"),
                                    ("Action", "tag_items", "id"), ("Card", "target_people", "user_id")):
            field = SCHEMAS[name]["properties"][key]
            self.assertIn(key, SCHEMAS[name]["required"])
            self.assertTrue(field["readOnly"])
            validator = OAS30Validator(field)
            validator.validate([{identity: uid, "name": "初始名称"}])
            self.assertFalse(validator.is_valid([{identity: uid}]))
            self.assertFalse(validator.is_valid([{identity: uid, "name": "名称", "status": "DISABLED"}]))
        for schema in (SCHEMAS["CardInput"], SCHEMAS["ActionInput"],
                       body(API["paths"]["/api/v1/inspections/{id}/cards/{cardId}"]["patch"]),
                       body(API["paths"]["/api/v1/memos/{id}/cards"]["post"])):
            self.assertFalse(schema["additionalProperties"])
            self.assertTrue({"tag_items", "target_people"}.isdisjoint(schema["properties"]))

    def test_offline_submission_outcomes(self):
        for route, status, code in (("memos", "400", 30003), ("inspections", "409", 30004)):
            result = API["paths"]["/api/v1/" + route]["post"]["responses"][status]
            self.assertIn(str(code), result["description"])
            self.assertEqual(result["content"]["application/json"]["schema"]["$ref"],
                             "#/components/schemas/Error")
            self.assertIn(code, SCHEMAS["Error"]["properties"]["code"]["enum"])

    def test_miniapp_inspection_card_post(self):
        route = '/api/v1/inspections/{id}/cards'
        edit = API['paths'][route + '/{cardId}']
        self.assertNotEqual(edit['post']['operationId'], edit['patch']['operationId'])
        for field in ('parameters', 'requestBody', 'responses'):
            self.assertEqual(edit['post'][field], edit['patch'][field])
        self.assertEqual(body(API['paths'][route]['post'])['$ref'], '#/components/schemas/CardInput')
        self.assertEqual(body(edit['post'])['minProperties'], 1)
        self.assertFalse(body(edit['post'])['additionalProperties'])

    def test_report_options(self):
        paths = API['paths']
        query = paths['/api/v1/report/tags']['get']['parameters']
        self.assertEqual([q['name'] for q in query], ['workstream'])
        self.assertEqual(query[0]['schema']['enum'], ['A', 'B'])
        for route in ['stores/{id}/handover-options', 'inspections/{id}/people']:
            self.assertEqual(paths['/api/v1/' + route]['get']['parameters'][0]['in'], 'path')
        self.assertEqual(set(SCHEMAS['ReportPeople']['items']['properties']), {'user_id', 'name'})
        self.assertNotIn('prompt_hint', str(SCHEMAS['ReportTags']))
        self.assertIn('不区分生命周期', paths['/api/v1/inspections/{id}/confirm']['post']['description'])

    def test_memo_ack_permission(self):
        card = SCHEMAS["MemoCard"]
        self.assertIn("canAck", card["required"])
        field = card["properties"]["canAck"]
        self.assertTrue(field["readOnly"])
        validator = OAS30Validator(field)
        for value in (True, False):
            validator.validate(value)
        for invalid in (1, "true", None):
            self.assertFalse(validator.is_valid(invalid))
        for path in ("memos", "memos/{id}/cards"):
            schema = body(API["paths"]["/api/v1/" + path]["post"])
            self.assertFalse(schema["additionalProperties"])
            self.assertNotIn("canAck", schema["properties"])
        self.assertNotIn("requestBody", API["paths"]["/api/v1/memo-cards/{id}/ack"]["post"])

    def test_memo_conversion(self):
        paths = API["paths"]
        route = "/api/v1/memo-cards/{id}/"
        self.assertIn("get", paths[route + "action-options"])
        create = paths[route + "actions"]["post"]
        self.assertTrue({"200", "403", "409"} <= create["responses"].keys())
        self.assertEqual(body(create)["$ref"], "#/components/schemas/MemoActionInput")
        validator = OAS30Validator(SCHEMAS["MemoActionInput"])
        data = {"assignee_user_id": "00000000-0000-4000-8000-000000000001",
                "deadline_at": "2026-12-25T23:59:00+08:00", "evidence_image_urls": []}
        validator.validate(data)
        validator.validate({**data, "title": "维修", "description": "检查设备",
                            "evidence_image_urls": ["key"]})
        for field in data:
            self.assertFalse(validator.is_valid({k: v for k, v in data.items() if k != field}))
        for field in ("store_id", "risk_level", "reviewer_user_id", "source_id", "category_id"):
            self.assertFalse(validator.is_valid({**data, field: "override"}))
        self.assertFalse(validator.is_valid({**data, "evidence_image_urls": ["x", "x"]}))
        self.assertEqual(body(paths["/api/v1/actions"]["post"])["$ref"],
                         "#/components/schemas/ActionInput")

    def test_memo_image_selection_by_permission(self):
        images = SCHEMAS["MemoActionInput"]["properties"]["evidence_image_urls"]
        self.assertIn("不按卡片数量判断", images["description"])
        self.assertIn("非作者不得引用", images["description"])
        self.assertNotIn("default_select_original_images", SCHEMAS["MemoActionOptions"]["properties"])
        OAS30Validator(images).validate([])

    def test_memo_options_and_flags(self):
        uid = "00000000-0000-4000-8000-000000000001"
        options = {"assignees": [{"user_id": uid, "name": "甲"}],
                   "default_assignee_user_id": uid, "default_deadline_at": "2026-12-25T23:59:00+08:00"}
        validator = OAS30Validator(SCHEMAS["MemoActionOptions"])
        validator.validate(options)
        self.assertFalse(validator.is_valid({**options, "assignees": []}))
        self.assertFalse(validator.is_valid({**options, "images": []}))
        for name, field in (("MemoCard", "canConvertToAction"), ("MemoCard", "is_pinned"),
                            ("Store", "loss_frequency_alert")):
            prop = SCHEMAS[name]["properties"][field]
            self.assertEqual(prop["type"], "boolean")
            self.assertTrue(prop["readOnly"])
            if name == "MemoCard":
                self.assertIn(field, SCHEMAS[name]["required"])

    def test_loss_configuration(self):
        self.assertIn("counts_as_loss", SCHEMAS["Tag"]["required"])
        for path, verb in [("tag-items", "post"), ("tag-items/{id}", "patch")]:
            schema = body(API["paths"]["/api/v1/" + path][verb])
            flag = OAS30Validator(schema["properties"]["counts_as_loss"])
            flag.validate(True)
            flag.validate(False)
            self.assertFalse(flag.is_valid("true"))
            self.assertNotIn("counts_as_loss", schema.get("required", []))

    def test_supervised_stores(self):
        schema = SCHEMAS["getMeResponse"]["allOf"][1]["properties"]["data"]
        self.assertIn("supervised_store_ids", schema["required"])
        ids = schema["properties"]["supervised_store_ids"]
        self.assertEqual(ids["items"]["format"], "uuid")
        validate = OAS30Validator(ids)
        uid = "00000000-0000-4000-8000-000000000001"
        validate.validate([])
        validate.validate([uid])
        for invalid in (None, uid, [uid, uid], [1], [""]):
            self.assertFalse(validate.is_valid(invalid))

    def test_profile_and_actions(self):
        def validator(path):
            schema = body(API["paths"]["/api/v1/" + path]["patch"])
            return OAS30Validator(API).evolve(schema=schema)

        store = validator("stores/{id}")
        region = validator("regions/{id}")
        uid = "00000000-0000-4000-8000-000000000001"
        store.validate({"name": "店", "id": uid, "status": "ACTIVE", "region_id": uid})
        region.validate({"name": "区", "status": "DISABLED"})
        self.assertFalse(store.is_valid({"region_id": uid, "status": "ACTIVE"}))
        self.assertFalse(region.is_valid({"status": "ACTIVE"}))
        for path, payload in (("stores/{id}/status", {"status": "ACTIVE"}),
                              ("regions/{id}/status", {"status": "DISABLED"}),
                              ("stores/{id}/region", {"region_id": uid})):
            action = validator(path)
            action.validate(payload)
            self.assertFalse(action.is_valid({**payload, "name": "门店"}))

    def test_scope_identity_is_fixed(self):
        paths = API["paths"]
        self.assertIn("post", paths["/api/v1/supervisor-scopes"])
        self.assertEqual(set(paths["/api/v1/supervisor-scopes/{id}"]), {"delete"})

    def test_binding_status_only(self):
        operation = API["paths"]["/api/v1/user-store-roles/{id}"]["patch"]
        validator = OAS30Validator(API).evolve(schema=body(operation))
        validator.validate({"status": "ACTIVE"})
        self.assertFalse(validator.is_valid({}))
        for field in ("user_id", "store_id", "role_code"):
            self.assertFalse(validator.is_valid({"status": "ACTIVE", field: "MANAGER"}))

    def test_region_hierarchy_is_fixed_after_creation(self):
        paths = API["paths"]
        create = body(paths["/api/v1/regions"]["post"])
        self.assertIn("parent_id", create["required"])
        parent = OAS30Validator(create["properties"]["parent_id"])
        parent.validate(None)
        parent.validate("00000000-0000-4000-8000-000000000001")
        self.assertNotIn("path", create["properties"])
        self.assertTrue({"parent_id", "path"} <= set(SCHEMAS["Region"]["required"]))

        patch = paths["/api/v1/regions/{id}"]["patch"]
        schema = body(patch)
        self.assertEqual(set(schema["properties"]), {"name", "sort_order", "status"})
        self.assertIn("400", patch["responses"])
        validator = OAS30Validator(schema)
        validator.validate({"name": "华东", "sort_order": 1})
        self.assertFalse(validator.is_valid({}))
        for change in ({"parent_id": None},
                       {"parent_id": "00000000-0000-4000-8000-000000000002"},
                       {"path": "/other/"}):
            self.assertFalse(validator.is_valid({"name": "华东", **change}))

    def test_refresh_round_trip(self):
        schemas = IAM["components"]["schemas"]
        refresh = body(IAM["paths"]["/api/auth/refresh"]["post"])
        for name in ("Token", "Success"):
            self.assertEqual(schemas[name]["properties"]["refresh_token"],
                             refresh["properties"]["refresh_token"])
        token = OAS30Validator(schemas["RefreshToken"])
        example = (ROOT.parent / "微信小程序登录请求响应契约.md").read_text()
        login = json.loads(re.search(r"```json\n(.*?)\n```", example, re.S).group(1))
        token.validate(login["refresh_token"])
        token.validate("a" * 41 + "_-")
        for invalid in ("", "x" * 42, "x" * 44, "x" * 42 + "+"):
            self.assertFalse(token.is_valid(invalid))

    def test_nullable_enums(self):
        paths = API["paths"]
        create = body(paths["/api/v1/inspections"]["post"])
        self.assertIn("inspect_mode", create["required"])
        patch = body(paths["/api/v1/inspections/{id}/cards/{cardId}"]["patch"])
        for schema, field, valid in [
            (create, "inspect_mode", "REMOTE"),
            (SCHEMAS["Inspection"], "inspect_mode", "ONSITE"),
            (patch, "suggested_action_type", "ACTION_PLAN"),
            (SCHEMAS["CardInput"], "suggested_action_type", "COMPLIANCE_FIX"),
            (SCHEMAS["Card"], "suggested_action_type", "NEW_STORE_PREP"),
        ]:
            validator = OAS30Validator(schema["properties"][field])
            validator.validate(None)
            validator.validate(valid)
            self.assertFalse(validator.is_valid("UNKNOWN"))

    def test_transfer_and_rules(self):
        transfers = API["paths"]["/api/v1/transfers"]
        preview = transfers["get"]["responses"]["200"]["content"]["application/json"]["schema"]
        self.assertIn("version", preview["allOf"][1]["properties"]["data"]["required"])
        self.assertIn("version", body(transfers["post"])["required"])
        self.assertIn("409", transfers["post"]["responses"])
        self.assertIn("canDefer", SCHEMAS["Action"]["required"])
        limit = OAS30Validator(SCHEMAS["Rule"]["properties"]["tag_limit"])
        limit.validate(20)
        self.assertFalse(limit.is_valid(21))

    def test_confirmation_conflict_recovery(self):
        paths = API["paths"]
        confirm = paths["/api/v1/inspections/{id}/confirm"]["post"]
        self.assertTrue({"403", "409"} <= confirm["responses"].keys())
        patch = paths["/api/v1/inspections/{id}/cards/{cardId}"]["patch"]
        body_schema = body(patch)
        OAS30Validator(body_schema).validate(
            {"assignee_user_id": "00000000-0000-4000-8000-000000000001"}
        )

    def test_retry_and_notice(self):
        retry = API["paths"]["/api/v1/inspections/{id}/retry"]["post"]
        self.assertEqual(retry.get("security", API["security"]), [{"Bearer": []}])
        self.assertTrue({"200", "409", "503"} <= retry["responses"].keys())
        self.assertEqual(retry["parameters"][0]["schema"]["format"], "uuid")
        OAS30Validator(SCHEMAS["Scene"]).validate("HANDOVER_ASSIGNED")
        for name in ("ActionInput", "Action"):
            self.assertIn("free_keywords", SCHEMAS[name]["required"])


if __name__ == "__main__":
    unittest.main()
