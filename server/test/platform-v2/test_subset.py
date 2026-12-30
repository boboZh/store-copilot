"""巡店 V2 设计契约。双仓并排，显式运行 python3 -B server/test/platform-v2/test_subset.py --generate 更新。"""
from hashlib import sha256
import json
from os.path import relpath
from pathlib import Path
import re
import sys
import unittest

from jsonschema import Draft202012Validator, FormatChecker
from openapi_spec_validator import validate
import yaml


STORE = Path(__file__).resolve().parents[3]
IAM = STORE.parent / "iam-center"
SOURCE = IAM / "docs/platform-v2/openapi.yaml"
CONTRACT = SOURCE.with_name("03-contract.md")
PRODUCER = IAM / "server/src/test/resources/platform-v2/producer"
OUT = Path(__file__).resolve().parent / "consumer"
TAGS = {"internal": "核验", "me": "巡店", "publisher": "发布"}
INTERNAL = "/internal/iam/v2/tenants/{tenant_id}/"
ME = "/api/v2/me"
CATALOG = "/internal/publisher/v2/products/{product_id}/catalog"
CANDIDATES = {"candidates": "CandidateQuery", "eligibility": "CandidateBatch"}
PURPOSES = ["NEW", "OPEN", "HISTORY"]
JSON = "application/json"


def subset(source, tag):
    paths = {}
    for path, methods in source["paths"].items():
        selected = {m: op for m, op in methods.items() if op["tags"] == [tag]}
        if selected:
            paths[path] = selected

    # security 中的方案按名称引用。先登记再展开，避免重复处理共享模型。
    components = {}

    def include(group, name):
        entries = components.setdefault(group, {})
        if name not in entries:
            entries[name] = source["components"][group][name]
            visit(entries[name])

    def visit(value):
        if isinstance(value, list):
            for item in value:
                visit(item)
        elif isinstance(value, dict):
            if "$ref" in value:
                ref = value["$ref"]
                if not ref.startswith("#/components/"):
                    raise ValueError(ref)
                include(*ref.split("/")[2:])
            for requirement in value.get("security", []):
                for scheme in requirement:
                    include("securitySchemes", scheme)
            for item in value.values():
                visit(item)

    visit(paths)
    return {"openapi": source["openapi"], "info": source["info"],
            "paths": paths, "components": components}


def producer_files():
    """只读取本卡依赖的 IAM 产物，缺仓、缺文件或同名版本的源已变化均失败。"""
    manifest = (PRODUCER / "SHA256SUMS").read_text().splitlines()
    inputs = [SOURCE, CONTRACT]
    files = {}
    for name in ("internal", "publisher", "fixtures", "errors"):
        path = PRODUCER / f"{name}.json"
        inputs.append(path)
        files[name] = json.loads(path.read_bytes())
    for path in inputs:
        entry = f"{sha256(path.read_bytes()).hexdigest()}  {path.relative_to(IAM).as_posix()}"
        if manifest.count(entry) != 1:
            raise ValueError(f"IAM fingerprint mismatch: {path}")
    return files


def fixtures(upstream):
    contract = CONTRACT.read_text(encoding="utf-8")
    profile, = re.findall(r"<!-- schema: Profile -->\n~~~json\n(.*?)\n~~~", contract, re.S)
    cases = {k: upstream[k] for k in (*CANDIDATES.values(), "searchNodes", "getNodes", "publishCatalog")}
    for name in ("Node", "Check", "Decision", "ScopeDescriptor"):
        cases[name] = upstream["examples"][name]
    cases["Profile"] = json.loads(profile)
    cases["AuthStateSnapshot"] = {
        "account_token_version": 1, "tenant_version": 2, "membership_version": 3,
        "entitlement_version": 4, "subscription_starts_at": 1798761600,
        "subscription_expires_at": 1830297600, "session_expires_at": 1798763400,
        "org_authz_version": 28, "org_directory_version": 31,
        "authz_version": 103, "session_authz_version": 103,
    }
    return cases


def error_cases(statuses, example):
    cases = {}
    for code, status in statuses.items():
        body = example if code == "REAUTH_REQUIRED" else {
            "code": code, "request_id": "demo-" + code.lower(), "message": code}
        headers = {}
        if status in (429, 503):
            body["retry_after"] = 15
            headers["Retry-After"] = 15
        cases[code] = {"status": status, "headers": headers, "body": body}
    return cases


def artifacts(source, producer):
    docs = {name: subset(source, tag) for name, tag in TAGS.items()}
    docs["fixtures"] = fixtures(producer["fixtures"])
    docs["errors"] = error_cases(producer["errors"], producer["fixtures"]["examples"]["Error"])
    return {OUT / f"{name}.json": (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode()
            for name, doc in docs.items()}


def fingerprints(files):
    inputs = {SOURCE: SOURCE.read_bytes(), CONTRACT: CONTRACT.read_bytes(), **files}
    lines = []
    for path, data in inputs.items():
        relative = Path(relpath(path, STORE))
        lines.append(f"{sha256(data).hexdigest()}  {relative.as_posix()}\n")
    return "".join(lines).encode()


def generate():
    files = artifacts(yaml.safe_load(SOURCE.read_bytes()), producer_files())
    OUT.mkdir(parents=True, exist_ok=True)
    for path, data in files.items():
        path.write_bytes(data)
    (OUT / "SHA256SUMS").write_bytes(fingerprints(files))


def validator(spec, schema):
    return Draft202012Validator({"components": spec["components"], **schema},
                                format_checker=FormatChecker())


def body(message):
    return message["content"][JSON]["schema"]


class ConsumerContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.source = yaml.safe_load(SOURCE.read_bytes())
        cls.producer = producer_files()
        cls.specs = {name: json.loads((OUT / f"{name}.json").read_bytes()) for name in TAGS}
        cls.internal = cls.specs["internal"]
        cls.me = cls.specs["me"]
        cls.cases = json.loads((OUT / "fixtures.json").read_bytes())
        cls.errors = json.loads((OUT / "errors.json").read_bytes())

    def test_source_and_content_lock(self):
        files = artifacts(self.source, self.producer)
        for path, data in files.items():
            with self.subTest(file=path.name):
                self.assertEqual(path.read_bytes(), data)
        self.assertEqual((OUT / "SHA256SUMS").read_bytes(), fingerprints(files))
        for name in ("internal", "publisher"):
            self.assertEqual(self.specs[name], self.producer[name])

    def test_routes_and_models(self):
        internal = {
            "auth-state": "readAuthState", "roles": "roleChoices", "nodes": "searchNodes",
            "stores/batch": "storeNames", "context": "validateContext", "scope": "resolveScope",
            "check": "checkAccess", "filter": "filterStores", "candidates": "listCandidates",
            "eligibility": "checkEligibility", "directory": "syncDirectory", "jobs/check": "checkJob",
        }
        expected = {
            "internal": {(INTERNAL + path, "post"): name for path, name in internal.items()},
            "me": {(ME, "get"): "getProfile", (ME + "/actions", "post"): "checkMyActions",
                   (ME + "/roles", "get"): "getChoices", (ME + "/nodes", "get"): "getNodes",
                   (ME + "/context", "put"): "switchContext"},
            "publisher": {(CATALOG, "put"): "publishCatalog"},
        }
        for name, spec in self.specs.items():
            validate(spec)
            self.assertEqual(spec["info"]["version"], "3.0.0-draft.4")
            actual = {(p, m): op["operationId"] for p, methods in spec["paths"].items()
                      for m, op in methods.items()}
            self.assertEqual(actual, expected[name])
            for path, method in actual:
                op = spec["paths"][path][method]
                self.assertEqual(op, self.source["paths"][path][method])
                self.assertEqual(op["responses"]["default"], {"$ref": "#/components/responses/Failure"})
        # 本人子集仅 Profile 独有，其余模型均与 IAM 内网共享。
        models = self.me["components"]["schemas"]
        internal_models = self.internal["components"]["schemas"]
        self.assertEqual(models.keys() - internal_models.keys(), {"Profile"})
        for name in models.keys() - {"Profile"}:
            self.assertEqual(models[name], internal_models[name])

    def test_security_and_session_headers(self):
        for name, scheme in (("internal", "Service"), ("publisher", "Publisher")):
            spec = self.specs[name]
            schemes = spec["components"]["securitySchemes"]
            self.assertEqual(set(schemes), {scheme})
            self.assertEqual(schemes[scheme]["type"], "mutualTLS")
            for methods in spec["paths"].values():
                for op in methods.values():
                    self.assertEqual(op["security"], [{scheme: []}])
        publisher = self.specs["publisher"]
        release = publisher["paths"][CATALOG]["put"]
        self.assertIn({"$ref": "#/components/parameters/Key"}, release["parameters"])
        validator(publisher, body(release["requestBody"])).validate(self.cases["publishCatalog"])
        components = self.me["components"]
        self.assertEqual(components["securitySchemes"], {
            "WebSession": {"type": "apiKey", "in": "cookie", "name": "__Host-store-v2"},
            "WebCsrf": {"type": "apiKey", "in": "header", "name": "X-CSRF-Token"},
            "Business": {"type": "http", "scheme": "bearer", "bearerFormat": "JWT"},
        })
        params = components["parameters"]
        self.assertEqual(params["Key"], publisher["components"]["parameters"]["Key"])
        self.assertEqual(params["Key"]["schema"]["format"], "uuid")
        self.assertEqual({key: (p["name"], p["in"], p["required"]) for key, p in params.items()}, {
            "Context": ("X-Context-Version", "header", True),
            "Reference": ("X-Session-Ref", "header", True),
            "Key": ("Idempotency-Key", "header", True),
        })
        for path, methods in self.me["paths"].items():
            for method, op in methods.items():
                cookie = {"WebSession": []} if method == "get" else {"WebSession": [], "WebCsrf": []}
                self.assertEqual(op["security"], [cookie, {"Business": []}])
                keys = [] if path == ME else ["Reference", "Context"]
                if method == "put":
                    keys.append("Key")
                self.assertCountEqual([p["$ref"] for p in op["parameters"] if "$ref" in p],
                                      ["#/components/parameters/" + key for key in keys])
                headers = op["responses"]["200"]["headers"]
                self.assertEqual(set(headers), {"X-Context-Version", "X-Session-Ref"})
                for key, field in (("Context", "context_version"), ("Reference", "session_ref")):
                    header = headers[params[key]["name"]]
                    self.assertTrue(header["required"])
                    self.assertEqual(header["schema"], params[key]["schema"])
                    self.assertEqual(header["schema"], components["schemas"]["Profile"]["properties"][field])

    def test_profile_and_decisions(self):
        profile = self.cases["Profile"]
        for path, method in ((ME, "get"), (ME + "/context", "put")):
            schema = body(self.me["paths"][path][method]["responses"]["200"])
            check = validator(self.me, schema)
            check.validate(profile)
            for value in (8, "0", "08", "1" * 20):
                self.assertFalse(check.is_valid({**profile, "context_version": value}))
            self.assertFalse(check.is_valid({**profile, "session_ref": "a" * 63}))
        check_op = self.internal["paths"][INTERNAL + "check"]["post"]
        validator(self.internal, body(check_op["requestBody"])).validate(self.cases["Check"])
        for endpoint, name in (("check", "Decision"), ("scope", "ScopeDescriptor")):
            success = self.internal["paths"][INTERNAL + endpoint]["post"]["responses"]["200"]
            check = validator(self.internal, body(success))
            check.validate(self.cases[name])
            for seconds in (-1, 31):
                self.assertFalse(check.is_valid({**self.cases[name], "max_age_seconds": seconds}))
        self.assertFalse(self.cases["Decision"]["allowed"])
        self.assertEqual(self.cases["Decision"]["restriction"], "DENY")

    def test_snapshot_times_and_versions(self):
        success = self.internal["paths"][INTERNAL + "auth-state"]["post"]["responses"]["200"]
        check = validator(self.internal, body(success))
        state = self.cases["AuthStateSnapshot"]
        check.validate(state)
        check.validate({**state, "subscription_expires_at": None})
        for field in state:
            with self.subTest(field=field):
                self.assertFalse(check.is_valid({k: v for k, v in state.items() if k != field}))
                if field.endswith("_version"):
                    check.validate({**state, field: 2**53 - 1})
                    invalid = [0, 2**53, "1", None]
                else:
                    # UTC Unix 秒，不接受毫秒或日期字符串，仅订阅截止允许 null。
                    check.validate({**state, field: 253402300799})
                    invalid = [-1, 253402300800, state[field] * 1000, "2027-01-01T00:00:00Z"]
                    if field != "subscription_expires_at":
                        invalid.append(None)
                for value in invalid:
                    self.assertFalse(check.is_valid({**state, field: value}), value)
        node = self.cases["Node"]
        for spec in (self.internal, self.me):
            check = validator(spec, {"$ref": "#/components/schemas/Node"})
            check.validate(node)
            for field in ("planned_opening_date", "actual_opening_date"):
                check.validate({**node, field: None})
                for value in ("2027-02-29", "2027-03-01T00:00:00Z", 1798761600):
                    self.assertFalse(check.is_valid({**node, field: value}))

    def test_failure_envelopes(self):
        expected = {
            "INVALID_REQUEST": 400, "SESSION_REVOKED": 401, "REAUTH_REQUIRED": 401,
            "ACCESS_DENIED": 403, "PRODUCT_NOT_SUBSCRIBED": 403, "SCOPE_DENIED": 403,
            "NOT_FOUND": 404, "VERSION_CONFLICT": 409, "ROLE_CONTEXT_CHANGED": 409,
            "CURSOR_STALE": 409, "REQUEST_CONFLICT": 409, "RATE_LIMITED": 429,
            "AUTH_STATE_UNAVAILABLE": 503, "INTERNAL_ERROR": 500,
        }
        self.assertEqual({k: v["status"] for k, v in self.errors.items()}, expected)
        for spec in self.specs.values():
            failure = spec["components"]["responses"]["Failure"]
            self.assertEqual(body(failure), {"$ref": "#/components/schemas/Error"})
            error = spec["components"]["schemas"]["Error"]["properties"]
            self.assertCountEqual(error["code"]["enum"], expected)
            header = failure["headers"]["Retry-After"]
            self.assertFalse(header["required"])
            check = validator(spec, body(failure))
            retry = validator(spec, header["schema"])
            for code, case in self.errors.items():
                self.assertEqual(code, case["body"]["code"])
                check.validate(case["body"])
                if case["status"] in (429, 503):
                    seconds = case["headers"]["Retry-After"]
                    retry.validate(seconds)
                    self.assertEqual(seconds, case["body"]["retry_after"])
            sample = self.errors["AUTH_STATE_UNAVAILABLE"]["body"]
            for seconds in (0, 86400):
                retry.validate(seconds)
                check.validate({**sample, "retry_after": seconds})
            for seconds in (-1, 86401, "15"):
                self.assertFalse(retry.is_valid(seconds))
                self.assertFalse(check.is_valid({**sample, "retry_after": seconds}))
            self.assertFalse(check.is_valid({**sample, "code": "UNKNOWN"}))

    def test_candidate_policy_and_actor(self):
        for endpoint, name in CANDIDATES.items():
            request = self.internal["paths"][INTERNAL + endpoint]["post"]["requestBody"]
            self.assertTrue(request["required"])
            self.assertEqual(body(request), {"$ref": "#/components/schemas/" + name})
            check = validator(self.internal, body(request))
            props = self.internal["components"]["schemas"][name]["properties"]
            for field, choices in (("candidate_scope", ["ALLOW_SELF", "EXCLUDE_SELF"]),
                                   ("purpose", PURPOSES)):
                self.assertCountEqual(props[field]["enum"], choices)
                self.assertNotIn("default", props[field])
            cases = self.cases[name]
            valid = cases["valid"]
            self.assertEqual(valid["operator"]["candidate_scope"], "ALLOW_SELF")
            self.assertEqual(valid["management"]["candidate_scope"], "EXCLUDE_SELF")
            self.assertIn("job_purpose", valid["job"])
            for value in valid.values():
                check.validate(value)
                for purpose in PURPOSES:
                    check.validate({**value, "purpose": purpose})
            # 区分互斥、必填与未知字段，不能靠另一个无关错误使反例通过。
            operator = valid["operator"]
            invalid = cases["invalid"]
            self.assertEqual(invalid["both"], {**operator, "job_purpose": valid["job"]["job_purpose"]})
            self.assertEqual(invalid["legacy_allow"], {**operator, "allow_self_scope": True})
            self.assertEqual(invalid["legacy_exclude"], {**operator, "exclude_self": False})
            for label, field in (("missing_scope", "candidate_scope"), ("missing_purpose", "purpose"),
                                 ("neither", "operator")):
                self.assertEqual(invalid[label], {k: v for k, v in operator.items() if k != field})
            reasons = {"both": "oneOf", "neither": "oneOf", "missing_scope": "required",
                       "missing_purpose": "required", "unknown_scope": "enum",
                       "legacy_allow": "additionalProperties", "legacy_exclude": "additionalProperties"}
            for label, reason in reasons.items():
                with self.subTest(model=name, case=label):
                    failures = list(check.iter_errors(invalid[label]))
                    self.assertEqual([e.validator for e in failures], [reason])
            for field in ("candidate_scope", "purpose"):
                for value in (None, False, "", "UNKNOWN"):
                    self.assertFalse(check.is_valid({**valid["operator"], field: value}))
        query = self.cases["CandidateQuery"]["valid"]["operator"]
        batch = self.cases["CandidateBatch"]["valid"]["operator"]
        self.assertEqual(query, {k: v for k, v in batch.items() if k != "membership_ids"})

    def test_eligibility_memberships(self):
        request = self.internal["paths"][INTERNAL + "eligibility"]["post"]["requestBody"]
        check = validator(self.internal, body(request))
        query = self.cases["CandidateQuery"]["valid"]["operator"]
        self.assertFalse(check.is_valid(query))
        ids = [f"77777777-7777-4777-8777-{i:012d}" for i in range(201)]
        for values in (ids[:1], ids[:200]):
            check.validate({**query, "membership_ids": values})
        for values in ([], ids, ids[:1] * 2):
            self.assertFalse(check.is_valid({**query, "membership_ids": values}))

    def test_q25_node_purpose(self):
        request = self.internal["paths"][INTERNAL + "nodes"]["post"]["requestBody"]
        self.assertTrue(request["required"])
        params = self.me["paths"][ME + "/nodes"]["get"]["parameters"]
        query = [p for p in params if p.get("in") == "query"]
        get = {"type": "object", "properties": {p["name"]: p["schema"] for p in query},
               "required": [p["name"] for p in query if p["required"]]}
        for operation, spec, schema in (("getNodes", self.me, get),
                                        ("searchNodes", self.internal, body(request))):
            self.assertIn("purpose", schema["required"])
            purpose = schema["properties"]["purpose"]
            self.assertEqual(purpose["type"], "string")
            self.assertCountEqual(purpose["enum"], PURPOSES)
            self.assertNotIn("default", purpose)
            check = validator(spec, schema)
            cases = self.cases[operation]
            self.assertCountEqual([case["purpose"] for case in cases["valid"]], PURPOSES)
            for value in cases["valid"]:
                check.validate(value)
            base = {k: v for k, v in cases["valid"][0].items() if k != "purpose"}
            for value in (base, {**base, "purpose": ""}, {**base, "purpose": "UNKNOWN"}):
                self.assertIn(value, cases["invalid"])
                self.assertFalse(check.is_valid(value))
        actions = self.me["paths"][ME + "/actions"]["post"]["requestBody"]
        self.assertEqual(body(actions)["properties"]["purpose"]["default"], "OPEN")


if __name__ == "__main__":
    if sys.argv[1:] == ["--generate"]:
        generate()
    else:
        unittest.main()
