import hashlib
import json
from pathlib import Path
import unittest

from jsonschema import Draft202012Validator
from openapi_spec_validator import validate
import yaml

ROOT = Path(__file__).resolve().parents[2]
HERE = ROOT / "docs/contracts/store-v2"
DOC = yaml.safe_load((HERE / "work-members.yaml").read_text())
GET = DOC["paths"]["/api/v2/work/members"]["get"]


class WorkMembers(unittest.TestCase):
    def test_lock(self):
        hashes = (HERE / "work-members.sha256").read_text().splitlines()
        self.assertEqual(len(hashes), 2)
        for line, ext in zip(hashes, ["json", "yaml"]):
            digest, name = line.split()
            self.assertEqual(ROOT / name, HERE / ("work-members." + ext))
            self.assertEqual(digest, hashlib.sha256((ROOT / name).read_bytes()).hexdigest())

    def test_contract(self):
        validate(DOC)
        self.assertEqual([p["name"] for p in GET["parameters"] if p["in"] == "query"],
                         ["storeId", "keyword"])
        self.assertEqual([p["name"] for p in GET["parameters"] if p.get("required")],
                         ["X-Session-Ref", "X-Context-Version"])

    def test_responsibilities(self):
        raw = GET["responses"]["200"]["content"]["application/json"]["schema"]
        schema = Draft202012Validator({**raw, "components": DOC["components"]})
        data = json.loads((HERE / "work-members.json").read_text())
        schema.validate(data)
        schema.validate({"items": []})
        row = data["items"][0]
        for override in [{"roles": []}, {"unbound": True}, {"assigneeCount": -1},
                         {"assigneeCount": 0, "reviewerCount": 0}, {"membershipId": None}]:
            self.assertFalse(schema.is_valid({"items": [{**row, **override}]}))
        self.assertFalse(schema.is_valid({"items": [row, row]}))
