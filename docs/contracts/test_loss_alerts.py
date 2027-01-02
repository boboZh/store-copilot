"""独立校验巡店业务增量，不重新生成 IAM 子集。"""
import hashlib
import json
from pathlib import Path
import unittest
from uuid import UUID

from jsonschema import Draft202012Validator
from openapi_spec_validator import validate
import yaml

ROOT = Path(__file__).resolve().parents[2]
HERE = ROOT / "docs/contracts/store-v2"
DOC = yaml.safe_load((HERE / "loss-alerts.yaml").read_text())
FIX = json.loads((HERE / "loss-alerts.json").read_text())
POST = DOC["paths"]["/api/v2/stores/loss-alerts/batch"]["post"]


def schema(message):
    raw = message["content"]["application/json"]["schema"]
    return Draft202012Validator({**raw, "components": DOC["components"]})


class LossAlerts(unittest.TestCase):
    def test_lock(self):
        paths = set()
        for line in (HERE / "SHA256SUMS").read_text().splitlines():
            digest, name = line.split()
            paths.add(name)
            self.assertEqual(digest, hashlib.sha256((ROOT / name).read_bytes()).hexdigest())
        self.assertEqual(paths, {"docs/contracts/store-v2/loss-alerts." + ext for ext in ["json", "yaml"]})

    def test_openapi(self):
        validate(DOC)
        self.assertEqual(POST["security"], [{"MiniBearer": []}])
        self.assertEqual([p["name"] for p in POST["parameters"] if p["required"]],
                         ["X-Session-Ref", "X-Context-Version"])
        self.assertTrue(POST["requestBody"]["required"])

    def test_request(self):
        request = schema(POST["requestBody"])
        request.validate(FIX["request"])
        for bad in FIX["invalid_requests"]:
            self.assertFalse(request.is_valid(bad))
        ids = [str(UUID(int=i)) for i in range(101)]
        for purpose in ["NEW", "OPEN", "HISTORY"]:
            request.validate(dict(store_ids=ids[:100], purpose=purpose))
            self.assertFalse(request.is_valid(dict(store_ids=ids, purpose=purpose)))

    def test_results(self):
        response = schema(POST["responses"]["200"])
        for bad in FIX["invalid_responses"]:
            self.assertFalse(response.is_valid(bad))
        for case in [FIX["hit"], FIX["cleared"], *FIX["invalid_subsets"]]:
            response.validate(case)
            hits = case["alert_store_ids"]
            ordered = [key for key in FIX["request"]["store_ids"] if key in hits]
            self.assertEqual(hits == ordered, case not in FIX["invalid_subsets"])

    def test_errors(self):
        errors = json.loads((ROOT / "server/test/platform-v2/consumer/errors.json").read_text())
        failure = schema(DOC["components"]["responses"]["Failure"])
        for code in failure.schema["properties"]["code"]["enum"]:
            item = errors[code]
            failure.validate(item["body"])
            self.assertIn(str(item["status"]), POST["responses"])
            self.assertFalse(failure.is_valid({**item["body"], **FIX["hit"]}))
