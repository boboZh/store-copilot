"""M0-02-S 只读联验。核对两仓修订后用 python3 -B server/test/platform-v2/test_subset.py --generate 刷新。"""
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate
import yaml


STORE = Path(__file__).resolve().parents[3]
OUT = Path(__file__).resolve().parent / "consumer"
IAM = STORE.parent / "iam-center"
PRODUCER = IAM / "server/src/test/resources/platform-v2/producer"
INTERNAL = "/internal/iam/v2/tenants/{tenant_id}"
ME = "/api/v2/me"
PUBLISH = "/internal/publisher/v2/products/{product_id}/catalog"
GROUPS = {"internal": (INTERNAL, 12), "me": (ME, 5), "publisher": (PUBLISH, 1)}
VERSION = "3.0.0-draft.4"
PURPOSES = ("NEW", "OPEN", "HISTORY")
SCOPES = ("ALLOW_SELF", "EXCLUDE_SELF")
MAX_SAFE = 9007199254740991


def draft_dir():
    # Untracked M0 drafts live in the main IAM checkout. Never fill in individual
    # missing files or substitute a main checkout for a missing adjacent repo.
    draft = IAM / "docs/platform-v2"
    if draft.exists() or not (IAM / ".git").is_file():
        return draft

    def git(*args):
        return subprocess.check_output(["git", "-C", str(IAM), *args], text=True).strip()

    if git("ls-tree", "HEAD", "--", "docs/platform-v2") or git("ls-files", "--", "docs/platform-v2"):
        return draft
    common = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir"))
    return common.parent / "docs/platform-v2"


def references(value):
    if isinstance(value, dict):
        if "$ref" in value:
            root, section, kind, name = value["$ref"].split("/")
            if (root, section) != ("#", "components"):
                raise ValueError(value["$ref"])
            yield kind, name
        for child in value.values():
            yield from references(child)
    elif isinstance(value, list):
        for child in value:
            yield from references(child)


def project(source, prefix):
    paths = {p: item for p, item in source["paths"].items() if p == prefix or p.startswith(prefix + "/")}
    pending = set(references(paths))
    for item in paths.values():
        for op in item.values():
            for requirement in op["security"]:
                pending.update(("securitySchemes", scheme) for scheme in requirement)
    components = {}
    while pending:
        kind, name = pending.pop()
        group = components.setdefault(kind, {})
        if name not in group:
            group[name] = source["components"][kind][name]
            pending.update(references(group[name]))
    return {"openapi": source["openapi"], "info": source["info"], "paths": paths, "components": components}


def encode(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()


def cases(markdown):
    examples = {key: json.loads(body) for key, body in re.findall(
        r"<!-- schema: (\w+) -->\n~~~json\n(.*?)\n~~~", markdown, re.S)}
    samples = {k: examples[k] for k in ("CandidateQuery", "CandidateBatch", "Profile", "Check",
                                        "Decision", "ScopeDescriptor", "TemplateInput", "Node")}
    actor = samples["CandidateQuery"]["operator"]
    samples["searchNodes"] = {
        "subject": actor["subject"], "role_id": actor["context"]["role_id"], "purpose": "NEW",
        "org_authz_version": actor["org_authz_version"], "authz_version": actor["authz_version"],
    }
    samples["getNodes"] = {"role_id": actor["context"]["role_id"], "purpose": "NEW"}
    samples["AuthStateSnapshot"] = {
        "account_token_version": 1, "tenant_version": 2, "membership_version": 3, "entitlement_version": 4,
        "subscription_starts_at": 1767225600, "subscription_expires_at": None, "session_expires_at": 1798761600,
        "org_authz_version": 28, "org_directory_version": 35, "authz_version": 103, "session_authz_version": 103,
    }
    # Apply each edit independently to its valid request. A missing key differs from JSON null.
    return {
        "valid": samples,
        "invalid": {
            "purpose": [{"omit": "purpose"}, {"set": {"purpose": "INVALID"}}, {"set": {"purpose": None}}],
            "candidate": [
                *({"omit": k} for k in ("candidate_scope", "operator", "required_operations", "store_ids")),
                *({"set": {"candidate_scope": v}} for v in ("", None, False, "UNKNOWN")),
                {"set": {"allow_self_scope": True}}, {"set": {"exclude_self": False}},
                {"set": {"job_purpose": "NOTIFY"}},
            ],
            "batch": [{"omit": "membership_ids"}, {"set": {"membership_ids": []}},
                      {"set": {"membership_ids": samples["CandidateBatch"]["membership_ids"] * 2}}],
        },
        "expected_error": {"status": 400, "code": "INVALID_REQUEST"},
    }


def error_cases(statuses):
    errors = []
    for code, status in sorted(statuses.items()):
        body = {"code": code, "request_id": "demo-" + code.lower(), "message": "测试错误"}
        headers = {}
        if status in (429, 503):
            headers["Retry-After"] = "30"
            body["retry_after"] = 30
        errors.append({"status": status, "headers": headers, "body": body})
    return errors


def generate():
    draft = draft_dir()
    raw = {name: (draft / name).read_bytes() for name in ("openapi.yaml", "03-contract.md")}
    source = yaml.safe_load(raw["openapi.yaml"])
    lock = json.loads((PRODUCER / "sha256.json").read_bytes())
    sources = {k: sha256(v).hexdigest() for k, v in raw.items()}
    if source["info"]["version"] != VERSION or lock["version"] != VERSION:
        raise ValueError("unexpected IAM contract version")
    for name, digest in sources.items():
        if lock["sources"][name] != digest:
            raise ValueError("IAM producer is from a different revision: " + name)

    def producer(name):
        data = (PRODUCER / name).read_bytes()
        if sha256(data).hexdigest() != lock["fixtures"][name]:
            raise ValueError("IAM producer fingerprint mismatch: " + name)
        return json.loads(data)

    files = {}
    for group, (prefix, count) in GROUPS.items():
        name = group + ".openapi.json"
        spec = project(source, prefix)
        if sum(map(len, spec["paths"].values())) != count:
            raise ValueError("unexpected operation count: " + group)
        if group != "me" and encode(spec) != encode(producer(name)):
            raise ValueError("IAM operation or component mismatch: " + name)
        files[name] = encode(spec)
    samples = cases(raw["03-contract.md"].decode())
    upstream = producer("cases.json")["examples"]
    for name, value in samples["valid"].items():
        if name not in ("Profile", "getNodes", "AuthStateSnapshot") and encode(value) != encode(upstream[name]):
            raise ValueError("IAM example mismatch: " + name)
    files["cases.json"] = encode(samples)
    files["errors.json"] = encode(error_cases(producer("errors.json")))
    files["sha256.json"] = encode({
        "version": VERSION, "sources": sources,
        "fixtures": {name: sha256(data).hexdigest() for name, data in files.items()},
    })
    return files


def validator(spec, schema):
    return Draft202012Validator({"components": spec["components"], **schema}, format_checker=FormatChecker())


def body(part):
    return part["content"]["application/json"]["schema"]


class Consumer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.specs = {g: json.loads((OUT / (g + ".openapi.json")).read_bytes()) for g in GROUPS}
        cls.internal = cls.specs["internal"]
        cls.me = cls.specs["me"]
        cls.cases = json.loads((OUT / "cases.json").read_bytes())
        cls.valid = cls.cases["valid"]

    def test_adjacent_source_and_producer(self):
        for name, expected in generate().items():
            with self.subTest(file=name):
                self.assertEqual(sha256((OUT / name).read_bytes()).hexdigest(), sha256(expected).hexdigest())

    def test_standalone_contracts(self):
        seen = set()
        for group, (prefix, count) in GROUPS.items():
            spec = self.specs[group]
            validate(spec)
            self.assertEqual(spec, project(spec, prefix))
            self.assertEqual(spec["info"]["version"], VERSION)
            self.assertEqual(len(spec["paths"]), count)
            for path, item in spec["paths"].items():
                for op in item.values():
                    self.assertNotIn(op["operationId"], seen)
                    seen.add(op["operationId"])
                    self.assertEqual(op["responses"]["default"], {"$ref": "#/components/responses/Failure"})
        self.assertEqual(len(seen), 18)

    def test_mtls_separation(self):
        for group, scheme in (("internal", "Service"), ("publisher", "Publisher")):
            spec = self.specs[group]
            auth = spec["components"]["securitySchemes"]
            self.assertEqual(set(auth), {scheme})
            self.assertEqual(auth[scheme]["type"], "mutualTLS")
            for item in spec["paths"].values():
                for op in item.values():
                    self.assertEqual(op["security"], [{scheme: []}])
        publish = self.specs["publisher"]
        op = publish["paths"][PUBLISH]["put"]
        self.assertEqual(op["operationId"], "publishCatalog")
        self.assertIn({"$ref": "#/components/parameters/Key"}, op["parameters"])
        self.assertEqual(publish["components"]["parameters"]["Key"], self.me["components"]["parameters"]["Key"])

    def test_session_headers(self):
        components = self.me["components"]
        auth = components["securitySchemes"]
        self.assertEqual(auth["WebSession"]["name"], "__Host-store-v2")
        self.assertEqual(auth["WebSession"]["in"], "cookie")
        self.assertEqual(auth["WebCsrf"]["name"], "X-CSRF-Token")
        self.assertEqual(auth["WebCsrf"]["in"], "header")
        self.assertEqual(auth["Business"]["scheme"], "bearer")
        params = components["parameters"]
        for key, header in (("Reference", "X-Session-Ref"), ("Context", "X-Context-Version"), ("Key", "Idempotency-Key")):
            p = params[key]
            self.assertEqual((p["name"], p["in"], p["required"]), (header, "header", True))
        for path, item in self.me["paths"].items():
            for method, op in item.items():
                cookie = {"WebSession": []} if method == "get" else {"WebSession": [], "WebCsrf": []}
                self.assertCountEqual(op["security"], [cookie, {"Business": []}])
                required = [] if path == ME else ["Reference", "Context"]
                if method == "put":
                    required.append("Key")
                self.assertCountEqual([p["$ref"] for p in op.get("parameters", []) if "$ref" in p],
                                      ["#/components/parameters/" + k for k in required])
                headers = op["responses"]["200"]["headers"]
                for key in ("Reference", "Context"):
                    h = headers[params[key]["name"]]
                    self.assertTrue(h["required"])
                    self.assertEqual(h["schema"], params[key]["schema"])
        profile = self.valid["Profile"]
        for key, field, bad in (("Reference", "session_ref", ["A" * 64, "a" * 63]),
                                ("Context", "context_version", [8, "0", "08", "1" * 20])):
            check = validator(self.me, params[key]["schema"])
            profile_check = validator(self.me, components["schemas"]["Profile"])
            check.validate(profile[field])
            for value in bad:
                self.assertFalse(check.is_valid(value))
                self.assertFalse(profile_check.is_valid({**profile, field: value}))

    def test_examples_and_versions(self):
        for name, example in self.valid.items():
            if name in ("getNodes", "searchNodes"):
                continue
            owners = [s for s in self.specs.values() if name in s["components"]["schemas"]]
            self.assertTrue(owners, name)
            for spec in owners:
                validator(spec, spec["components"]["schemas"][name]).validate(example)
        snapshot = self.valid["AuthStateSnapshot"]
        response = self.internal["paths"][INTERNAL + "/auth-state"]["post"]["responses"]["200"]
        check = validator(self.internal, body(response))
        for key in snapshot:
            with self.subTest(field=key):
                self.assertFalse(check.is_valid({k: v for k, v in snapshot.items() if k != key}))
                if key.endswith("_version"):
                    good, bad = [1, MAX_SAFE], [0, MAX_SAFE + 1, "1", True]
                else:
                    good, bad = [0, 253402300799], [-1, 1767225600000, "2026-01-01T00:00:00Z"]
                    if key != "subscription_expires_at":
                        bad.append(None)
                for value in good:
                    check.validate({**snapshot, key: value})
                for value in bad:
                    self.assertFalse(check.is_valid({**snapshot, key: value}))
        day = validator(self.internal, self.internal["components"]["schemas"]["OpeningDate"])
        day.validate(None)
        day.validate("2024-02-29")
        for invalid in ("2025-02-29", "2026-01-01T00:00:00Z", 1767225600):
            self.assertFalse(day.is_valid(invalid))

    def test_errors(self):
        errors = json.loads((OUT / "errors.json").read_bytes())
        statuses = {e["body"]["code"]: e["status"] for e in errors}
        self.assertEqual(statuses, {
            "INVALID_REQUEST": 400, "REAUTH_REQUIRED": 401, "SESSION_REVOKED": 401,
            "ACCESS_DENIED": 403, "PRODUCT_NOT_SUBSCRIBED": 403, "SCOPE_DENIED": 403, "NOT_FOUND": 404,
            "VERSION_CONFLICT": 409, "ROLE_CONTEXT_CHANGED": 409, "CURSOR_STALE": 409,
            "REQUEST_CONFLICT": 409, "RATE_LIMITED": 429, "AUTH_STATE_UNAVAILABLE": 503, "INTERNAL_ERROR": 500,
        })
        self.assertEqual(self.cases["expected_error"], {"status": 400, "code": "INVALID_REQUEST"})
        for spec in self.specs.values():
            failure = spec["components"]["responses"]["Failure"]
            check = validator(spec, body(failure))
            retry = validator(spec, failure["headers"]["Retry-After"]["schema"])
            codes = spec["components"]["schemas"]["Error"]["properties"]["code"]["enum"]
            self.assertCountEqual(codes, [e["body"]["code"] for e in errors])
            for e in errors:
                check.validate(e["body"])
                if e["status"] in (429, 503):
                    delay = int(e["headers"]["Retry-After"])
                    retry.validate(delay)
                    self.assertEqual(delay, e["body"]["retry_after"])
            for patch in ({"code": "UNKNOWN"}, {"retry_after": -1}, {"retry_after": 86401}, {"request_id": ""}):
                self.assertFalse(check.is_valid({**errors[0]["body"], **patch}))

    def reject(self, check, sample, group):
        for edit in self.cases["invalid"][group]:
            with self.subTest(group=group, edit=edit):
                request = {**sample, **edit.get("set", {})}
                if "omit" in edit:
                    del request[edit["omit"]]
                self.assertFalse(check.is_valid(request))

    def check_purpose(self, spec, schema, sample):
        purpose = schema["properties"]["purpose"]
        self.assertIn("purpose", schema["required"])
        self.assertEqual(purpose["type"], "string")
        self.assertNotIn("default", purpose)
        self.assertCountEqual(purpose["enum"], PURPOSES)
        check = validator(spec, schema)
        for value in PURPOSES:
            check.validate({**sample, "purpose": value})
        self.reject(check, sample, "purpose")

    def test_node_queries(self):
        post = self.internal["paths"][INTERNAL + "/nodes"]["post"]
        get = self.me["paths"][ME + "/nodes"]["get"]
        self.assertEqual((post["operationId"], get["operationId"]), ("searchNodes", "getNodes"))
        self.assertTrue(post["requestBody"]["required"])
        self.check_purpose(self.internal, body(post["requestBody"]), self.valid["searchNodes"])
        query = [p for p in get["parameters"] if p.get("in") == "query"]
        schema = {"type": "object", "properties": {p["name"]: p["schema"] for p in query},
                  "required": [p["name"] for p in query if p.get("required")]}
        self.check_purpose(self.me, schema, self.valid["getNodes"])

    def test_candidate_requests(self):
        query = self.valid["CandidateQuery"]
        self.assertEqual(query, {k: v for k, v in self.valid["CandidateBatch"].items() if k != "membership_ids"})
        for endpoint, name in (("candidates", "CandidateQuery"), ("eligibility", "CandidateBatch")):
            with self.subTest(endpoint=endpoint):
                request = self.internal["paths"][INTERNAL + "/" + endpoint]["post"]["requestBody"]
                self.assertTrue(request["required"])
                self.assertEqual(body(request), {"$ref": "#/components/schemas/" + name})
                check = validator(self.internal, body(request))
                schema = self.internal["components"]["schemas"][name]
                sample = self.valid[name]
                self.check_purpose(self.internal, schema, sample)
                scope = schema["properties"]["candidate_scope"]
                self.assertNotIn("default", scope)
                self.assertCountEqual(scope["enum"], SCOPES)
                job = {k: v for k, v in sample.items() if k != "operator"}
                for strategy in SCOPES:
                    check.validate({**sample, "candidate_scope": strategy})
                    check.validate({**job, "candidate_scope": strategy, "job_purpose": "NOTIFY"})
                self.reject(check, sample, "candidate")
                if name == "CandidateBatch":
                    self.reject(check, sample, "batch")
                    ids = [f"77777777-7777-4777-8777-{i:012x}" for i in range(201)]
                    for size in (1, 200):
                        check.validate({**sample, "membership_ids": ids[:size]})
                    self.assertFalse(check.is_valid({**sample, "membership_ids": ids}))

    def test_eligibility_by_membership(self):
        # uniqueItems alone allows contradictory results for the same membership.
        op = self.internal["paths"][INTERNAL + "/eligibility"]["post"]
        first = self.valid["CandidateBatch"]["membership_ids"][0]
        second = "88888888-8888-4888-8888-888888888888"
        request = {**self.valid["CandidateBatch"], "membership_ids": [first, second]}
        validator(self.internal, body(op["requestBody"])).validate(request)
        response = validator(self.internal, body(op["responses"]["200"]))

        def matches(items):
            return (response.is_valid({"items": items, "org_authz_version": 28})
                    and sorted(row["membership_id"] for row in items) == sorted(request["membership_ids"]))

        yes = {"membership_id": first, "eligible": True}
        no = {"membership_id": second, "eligible": False}
        self.assertTrue(matches([no, yes]))
        self.assertFalse(matches([yes]))
        self.assertFalse(matches([yes, {**yes, "eligible": False}]))
        self.assertFalse(matches([yes, {**no, "membership_id": "99999999-9999-4999-8999-999999999999"}]))


if __name__ == "__main__":
    if sys.argv[1:] == ["--generate"]:
        files = generate()
        OUT.mkdir(parents=True, exist_ok=True)
        for filename, data in files.items():
            (OUT / filename).write_bytes(data)
    else:
        unittest.main()
