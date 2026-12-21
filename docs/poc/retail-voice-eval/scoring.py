"""按摘要内容对齐。保存每个分子分母，汇总时先加总再相除。"""

import re
from collections import defaultdict

import numpy as np
from scipy.optimize import linear_sum_assignment

from dataset import parse


def grams(card):
    text = re.sub(r"[^\w]", "", card["summary"].lower())
    return {text[i : i + 2] for i in range(len(text) - 1)} or {text}


def similarity(a, b):
    return 2 * len(a & b) / (len(a) + len(b))


def align(expected, actual):
    a, b = list(map(grams, expected)), list(map(grams, actual))
    weights = np.zeros((len(a), len(b)))
    for i, left in enumerate(a):
        for j, right in enumerate(b):
            weights[i, j] = similarity(left, right)
    # 零权占位允许任意一侧落空。分数过近时保留候选矩阵供人工判断。
    rows, cols = linear_sum_assignment(
        np.where(weights >= 0.2, weights, 0), maximize=True
    )
    pairs, review = {}, []
    for i, j in zip(rows.tolist(), cols.tolist()):
        score = weights[i, j]
        if score < 0.2:
            continue
        alt = max([0, *np.delete(weights[i], j), *np.delete(weights[:, j], i)])
        if score < 0.35 or score - alt < 0.08:
            review.append([i, j])
        pairs[i] = j
    missing = sorted(set(range(len(a))) - pairs.keys())
    extra = sorted(set(range(len(b))) - set(pairs.values()))
    duplicates = [
        j
        for index, j in enumerate(extra)
        if any(
            similarity(b[j], b[k]) >= 0.85
            for k in set(pairs.values()) | set(extra[:index])
        )
    ]
    return dict(
        pairs=list(map(list, pairs.items())),
        matrix=weights.round(4).tolist(),
        uncertain=review,
        missing=missing,
        extra=extra,
        duplicates=duplicates,
    )


def fields(card):
    result = {k: card[k] for k in ("category", "risk_level")}
    if "generate_action" in card:
        plan = card["suggested_action_type"] == "ACTION_PLAN"
        result.update(
            generate_action=card["generate_action"],
            suggested_action_type=card["suggested_action_type"],
            assignee_ref=card["assignee_ref"],
            due=card["execution_due_at"] if plan else card["deadline_at"],
            review_at=card["deadline_at"] if plan else None,
            target_refs=sorted(card["target_refs"]) or None,
        )
    return result


def score(pred, case, answer, exploratory):
    value, parsed, errors = parse(pred["raw"], case)
    valid = parsed and not errors and not pred["error"]
    if pred["error"]:
        errors.append(dict(type=pred["error"], field="api"))
    specs = case["schema"]["properties"]
    cards = value.get("cards") if isinstance(value, dict) else None
    present = sum(k in value for k in specs) if isinstance(value, dict) else 0
    required = len(specs)
    if isinstance(cards, list):
        keys = specs["cards"]["items"]["required"]
        required += len(cards) * len(keys)
        present += sum(k in c for c in cards if isinstance(c, dict) for k in keys)
    reviewed = bool(answer and answer["annotation_status"] == "reviewed")
    eligible = reviewed or (exploratory and bool(answer))
    result = dict(
        id=pred["id"],
        model=pred["model"],
        round=pred["round"],
        workflow=case["workflow"],
        api=not pred["error"],
        reviewed=reviewed,
        scored=eligible,
        parsed=parsed,
        valid=valid,
        required=[present, required],
        illegal=sum(e["type"] == "enum" for e in errors),
        errors=errors,
        latency_ms=pred["latency_ms"],
        transcript=case["transcript"],
        expected=answer["expected"] if answer else None,
        actual=value if parsed else pred["raw"],
    )
    if not eligible:
        return result
    expected = answer["expected"]
    gold = expected["cards"]
    actual = cards if valid else []
    match = align(gold, actual)
    result["match"] = match
    pairs = dict(match["pairs"])
    for kind in ("missing", "extra", "duplicates"):
        if match[kind]:
            errors.append(dict(type=kind, indices=match[kind]))
    metrics = defaultdict(lambda: [0, 0])

    def add(key, n, d=1):
        metrics[key][0] += int(n)
        metrics[key][1] += d

    add("count_exact", valid and len(gold) == len(actual))
    add("cards.precision", len(pairs), len(actual))
    add("cards.recall", len(pairs), len(gold))
    if case["workflow"] == "B":
        correct = valid and expected["inspect_mode"] == value["inspect_mode"]
        add("inspect_mode", correct)
        if not correct:
            errors.append(dict(type="field", field="inspect_mode"))
    for i, card in enumerate(gold):
        other = actual[pairs[i]] if i in pairs else None
        got = fields(other) if other else {}
        add("category/" + card["category"], got.get("category") == card["category"])
        for key, wanted in fields(card).items():
            if wanted is None and got.get(key) is None:
                continue
            correct = other is not None and got[key] == wanted
            add("overall." + key, correct)
            if other:
                add("matched." + key, correct)
                if not correct:
                    errors.append(dict(type="field", card=i, field=key))
        truth, guess = set(card["tags"]), set(other["tags"]) if other else set()
        for scope in (["overall", "matched"] if other else ["overall"]):
            add(scope + ".tags.precision", len(truth & guess), len(guess))
            add(scope + ".tags.recall", len(truth & guess), len(truth))
        if other and truth != guess:
            errors.append(dict(type="field", card=i, field="tags"))
    for j in match["extra"]:
        add("overall.tags.precision", 0, len(actual[j]["tags"]))
    for scope in ("matched", "overall"):
        for key in ("category", "risk_level", "tags.precision", "tags.recall"):
            add(scope + "." + key, 0, 0)
        if case["workflow"] == "B":
            for key in (
                "generate_action",
                "suggested_action_type",
                "assignee_ref",
                "due",
                "review_at",
                "target_refs",
            ):
                add(scope + "." + key, 0, 0)
    result["metrics"] = dict(metrics)
    return result


def ratios(scores):
    sums = defaultdict(lambda: [0, 0])
    for row in scores:
        for name, (n, d) in row.get("metrics", {}).items():
            sums[name][0] += n
            sums[name][1] += d
        for name, val in (
            ("api", row["api"]),
            ("json", row["parsed"]),
            ("schema", row["valid"]),
        ):
            sums[name][0] += int(val)
            sums[name][1] += 1
        for i, val in enumerate(row["required"]):
            sums["required"][i] += val
    for key in ("cards", "matched.tags", "overall.tags"):
        p, r = sums[key + ".precision"], sums[key + ".recall"]
        sums[key + ".f1"] = [2 * p[0], p[1] + r[1]]
    return {k: dict(n=n, d=d, rate=n / d if d else None) for k, (n, d) in sums.items()}
