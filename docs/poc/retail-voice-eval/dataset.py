"""文本输入、独立人工标注和工作流白名单。"""

import hashlib
import html
import json
import re
from datetime import datetime
from pathlib import Path

from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parent
SCHEMA_VERSION = "cards-v1"


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def write(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf8",
    )
    tmp.replace(path)


def obj(fields):
    return dict(
        type="object",
        properties=fields,
        required=list(fields),
        additionalProperties=False,
    )


def schema(flow, ctx, tags):
    string = {"type": "string"}
    strings = {"type": "array", "items": string}
    date = {"type": ["string", "null"]}
    fields = dict(
        category={"type": "string", "enum": list(tags)},
        tags=strings,
        risk_level={
            "type": "string",
            "enum": ["FOOD_SAFETY_REDLINE", "NORMAL_ISSUE", "NEUTRAL", "POSITIVE"],
        },
        summary=string,
        free_keywords=strings,
    )
    result = {"cards": {"type": "array"}}
    if flow == "B":
        refs = [x["ref"] for x in ctx["store_roster"]] + [ctx["supervisor"]["ref"]]
        fields.update(
            generate_action={"type": "boolean"},
            suggested_action_type={
                "type": ["string", "null"],
                "enum": [
                    "COMPLIANCE_FIX",
                    "ACTION_PLAN",
                    "SOP_SUGGESTION",
                    "NEW_STORE_PREP",
                    None,
                ],
            },
            assignee_ref={"type": ["string", "null"], "enum": refs + [None]},
            target_refs={"type": "array", "items": {"type": "string", "enum": refs}},
            deadline_at=date,
            execution_due_at=date,
        )
        result["inspect_mode"] = {"type": "string", "enum": ["ONSITE", "REMOTE"]}
    result["cards"]["items"] = obj(fields)
    return obj(result)


def validate(value, case):
    spec = case["schema"]
    errors = []

    def issue(path, kind):
        errors.append({"field": path, "type": kind})

    for err in Draft202012Validator(spec).iter_errors(value):
        issue(
            err.json_path,
            err.validator
            + (":" + err.message.split(" ")[0] if err.validator == "required" else ""),
        )
    if not isinstance(value, dict) or not isinstance(value.get("cards"), list):
        return errors
    for i, card in enumerate(value["cards"]):
        if not isinstance(card, dict):
            continue
        prefix = f"cards[{i}]."
        if isinstance(card.get("summary"), str) and not card["summary"].strip():
            issue(prefix + "summary", "blank")
        for key in ("tags", "free_keywords", "target_refs"):
            items = card.get(key)
            if isinstance(items, list) and all(isinstance(x, str) for x in items):
                if len(set(items)) != len(items) or any(not x.strip() for x in items):
                    issue(prefix + key, "duplicate_or_blank")
                if key == "tags":
                    if not items:
                        issue(prefix + key, "empty")
                    for tag in items:
                        if tag not in case["tags"].get(str(card.get("category")), []):
                            issue(prefix + key, "enum")
                    if "其他" in items and not card.get("free_keywords"):
                        issue(prefix + "free_keywords", "empty")
        if case["workflow"] == "B":
            action = card.get("suggested_action_type")
            if card.get("generate_action") != (action is not None):
                issue(prefix + "suggested_action_type", "action_conflict")
            if not action and card.get("assignee_ref") is not None:
                issue(prefix + "assignee_ref", "archive")
            for key in ("deadline_at", "execution_due_at"):
                val = card.get(key)
                if val is None:
                    continue
                if not action or (
                    key == "execution_due_at" and action != "ACTION_PLAN"
                ):
                    issue(prefix + key, "inapplicable")
                try:
                    if datetime.fromisoformat(val).isoformat(
                        timespec="seconds"
                    ) != val or not val.endswith("+08:00"):
                        raise ValueError
                except (ValueError, TypeError):
                    issue(prefix + key, "date")
    return errors


def parse(raw, case):
    try:
        value = json.loads(raw)
        encode(value).encode("utf8")  # 拒绝非有限数值和孤立代理字符
        return value, True, validate(value, case)
    except (ValueError, TypeError, RecursionError):
        return None, False, [{"type": "invalid_json", "field": "$"}]


def annotations(cases):
    answers = {}
    for sid, case in cases.items():
        path = ROOT / "annotations" / (sid + ".json")
        if not path.exists():
            continue
        item = read(path)
        if (
            item["input_hash"] != case["input_hash"]
            or item["transcript"] != case["transcript"]
        ):
            raise ValueError(f"{sid} 标注与输入不一致")
        if item["annotation_status"] not in ("pending", "reviewed"):
            raise ValueError(f"{sid} 请核对审核状态")
        errors = validate(item["expected"], case)
        if errors:
            raise ValueError(f"{sid} 标注错误 {errors}")
        answers[sid] = item
    return answers


def dataset(version="v1"):
    config = read(ROOT / "contexts.json")
    dictionary = read(ROOT / "dictionary.json")
    templates = {
        f: (ROOT / "prompts" / version / (f + ".md")).read_text(encoding="utf8")
        for f in "AB"
    }
    cases = {}
    for line in (ROOT / "samples.jsonl").read_text(encoding="utf8").splitlines():
        sample = json.loads(line)
        sid, flow, transcript = (sample[k] for k in ("id", "workflow", "transcript"))
        if (
            sid in cases
            or flow not in ("A", "B")
            or not re.fullmatch(flow + r"\d+", sid)
            or not transcript.strip()
        ):
            raise ValueError("样本 ID、工作流或原文异常")
        merged = {**config["defaults"], **config["contexts"][sample["context_id"]]}
        keys = [
            "timezone",
            "reference_time",
            "store_name",
            "lifecycle_stage",
            "image_urls",
        ]
        if flow == "B":
            keys += ["store_roster", "supervisor", "inspect_mode"]
        ctx = {k: merged[k] for k in keys}
        ctx["reference_time"] = config.get("reference_time_overrides", {}).get(
            sid, ctx["reference_time"]
        )
        datetime.fromisoformat(ctx["reference_time"])
        tags = dictionary[flow]
        if not tags or any(
            "其他" not in t or len(t) != len(set(t)) or len(t) > 20
            for t in tags.values()
        ):
            raise ValueError("字典异常")
        spec = schema(flow, ctx, tags)
        template = templates[flow]
        for key, data in (("context", ctx), ("dictionary", tags), ("schema", spec)):
            token = "{{" + key + "}}"
            if token not in template:
                raise ValueError(f"Prompt 缺少 {token}")
            template = template.replace(token, encode(data))
        messages = [
            dict(role="system", content=template),
            dict(
                role="user",
                content="<transcript>" + html.escape(transcript) + "</transcript>",
            ),
        ]
        cases[sid] = dict(
            workflow=flow,
            transcript=transcript,
            tags=tags,
            schema=spec,
            messages=messages,
            input_hash=digest([flow, transcript, ctx]),
        )
    versions = dict(
        dataset=config["dataset_id"],
        source=config["source"],
        prompt=version,
        dictionary=dictionary["version"],
        schema=SCHEMA_VERSION,
        inputs_sha256=digest(cases),
    )
    return cases, versions
