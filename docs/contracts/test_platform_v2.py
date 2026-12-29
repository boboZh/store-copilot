"""Check the store-specific pin even when the IAM checkout is absent."""
from hashlib import sha256
import json
from pathlib import Path
import unittest


HERE = Path(__file__).resolve().parent / "platform-v2"
PROVIDER = HERE.parents[3] / "iam-center" / "docs" / "platform-v2" / "contracts"


class ConsumerV2(unittest.TestCase):
    def test_consumer_lock(self):
        raw = (HERE / "lock.json").read_bytes()
        self.assertEqual(sha256(raw).hexdigest(),
                         "4f4ddb29e10b3e4d0dffbd047249b1db9ca6e46a72a610934713ff6f641ab03f")
        lock = json.loads(raw)
        self.assertEqual(lock["version"], "3.0.0-draft.3")
        self.assertEqual(set(lock["files"]), {"publisher.json", "internal.json", "me.json", "errors.json"})
        for name, digest in lock["files"].items():
            self.assertEqual(sha256((HERE / name).read_bytes()).hexdigest(), digest, name)

    @unittest.skipUnless(PROVIDER.parents[2].is_dir(), "requires adjacent iam-center")
    def test_pairing(self):
        provider = json.loads((PROVIDER / "lock.json").read_bytes())
        consumer = json.loads((HERE / "lock.json").read_bytes())
        for key in ("version", "source_sha256"):
            self.assertEqual(provider[key], consumer[key])
        for name in ("internal.json", "publisher.json", "errors.json"):
            self.assertEqual((PROVIDER / name).read_bytes(), (HERE / name).read_bytes(), name)
            self.assertEqual(provider["files"][name], consumer["files"][name])

    def test_gateway_and_errors(self):
        spec = json.loads((HERE / "me.json").read_bytes())
        errors = json.loads((HERE / "errors.json").read_bytes())
        self.assertEqual(errors["REAUTH_REQUIRED"], 401)
        self.assertEqual(errors["ROLE_CONTEXT_CHANGED"], 409)
        self.assertEqual(errors["AUTH_STATE_UNAVAILABLE"], 503)
        self.assertEqual(set(spec["components"]["schemas"]["Error"]["properties"]["code"]["enum"]), set(errors))
        self.assertEqual(set(spec["paths"]), {"/api/v2/me" + suffix for suffix in
                                              ("", "/roles", "/nodes", "/actions", "/context")})
        for methods in spec["paths"].values():
            for verb, op in methods.items():
                web = {"WebSession": []}
                if verb != "get":
                    web["WebCsrf"] = []
                self.assertEqual(op["security"], [web, {"Business": []}])
                self.assertEqual(op["responses"]["default"], {"$ref": "#/components/responses/Failure"})
