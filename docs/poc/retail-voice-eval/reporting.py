from dataset import encode, write, read
from performance import performance
from scoring import ratios, score

CORE = [
    "api",
    "json",
    "schema",
    "required",
    "count_exact",
    "cards.precision",
    "cards.recall",
    "cards.f1",
    "overall.category",
    "matched.category",
    "inspect_mode",
]


def summarize(rows, predictions, pricing):
    return dict(
        requests=len(rows),
        unique=len({r["id"] for r in rows}),
        reviewed=len({r["id"] for r in rows if r["reviewed"]}),
        scored=sum(r["scored"] for r in rows),
        illegal=sum(r["illegal"] for r in rows),
        ratios=ratios(rows),
        performance=performance(predictions, pricing),
        **{
            k: sum(len(r.get("match", {}).get(k, [])) for r in rows)
            for k in ("missing", "extra", "duplicates", "uncertain")
        },
    )


def display(group, key):
    ratio = group["ratios"].get(key)
    if not ratio or not ratio["d"]:
        return "—"
    return f'{ratio["rate"]:.2%} ({ratio["n"]}/{ratio["d"]})'


def table(groups, keys):
    lines = ["|指标|" + "|".join(groups) + "|", "|---|" + "---|" * len(groups)]
    for key in keys:
        lines.append(
            "|"
            + key
            + "|"
            + "|".join(display(group, key) for group in groups.values())
            + "|"
        )
    return lines


def conclusion(group, meta):
    perf = group["performance"]
    category = group["ratios"].get("overall.category", {}).get("rate")
    p95 = perf["latency_ms"]["p95"]
    accuracy = "未知" if category is None else ("达到" if category >= 0.95 else "低于")
    latency = "达到" if p95 <= 8000 else "超过"
    note = f"大类 {accuracy} 95% 目标，P95 {p95:.1f} ms {latency} 8s 目标。"
    if meta["mock"]:
        return "MOCK 仅验证工具链，无模型结论。"
    if (
        meta["exploratory"]
        or group["reviewed"] < 50
        or group["unique"] != group["reviewed"]
        or group["requests"] != len(meta["ids"]) * meta["repeat"]
        or perf["failed_attempts"]
        or group["ratios"]["schema"]["rate"] != 1
        or group["uncertain"]
        or category is None
    ):
        return note + " 证据不足或待复核，不判通过。"
    return note + " M0 模拟语料观察，不能替代真实语料验收。"


def jsonl(path, rows):
    tmp = path.with_suffix(".tmp")
    tmp.write_text("".join(encode(r) + "\n" for r in rows), encoding="utf8")
    tmp.replace(path)


def diagnostics(path, predictions):
    lines = ["", "## 逐次请求诊断", ""]
    if (path / "prompts.json").exists():
        lines.extend(["[完整提示词和请求体](prompts.json) 按模型角色、轮次、样本 ID 查询。", ""])
    lines.extend([
        "业务 P95 含失败及重试，8 秒为项目目标。超时耗时只表示等到取消所用的时间。"
        "response_ms 仅统计完整接收的成功调用。推理 Token 属于输出，未返回的用量显示为 —。",
        "",
        "|模型角色|轮次|样本|尝试|状态|耗时 (ms)|输入 Token|输出 Token|推理 Token|",
        "|---|---:|---|---:|---|---:|---:|---:|---:|",
    ])
    for row in predictions:
        for index, attempt in enumerate(row["attempts"], 1):
            usage = attempt["usage"] or {}
            values = [
                row["model"], row["round"], row["id"], index,
                attempt["error"] or "成功", f'{attempt["ms"]:.1f}',
                usage.get("prompt_tokens", "—"), usage.get("completion_tokens", "—"),
                usage.get("reasoning_tokens", "—"),
            ]
            lines.append("|" + "|".join(map(str, values)) + "|")
    return lines


def report(path, meta, cases, answers, predictions):
    rows = [
        score(p, cases[p["id"]], answers.get(p["id"]), meta["exploratory"])
        for p in predictions
    ]
    jsonl(path / "scores.jsonl", rows)
    errors = [r for r in rows if r["errors"] or r.get("match", {}).get("uncertain")]
    jsonl(path / "errors.jsonl", errors)
    mode = (
        ("MOCK" if meta["mock"] else "API")
        + " · "
        + ("候选探索" if meta["exploratory"] else "仅人工审核")
    )
    lines = [
        f"# M0 模拟文本评测 · {mode} · {path.name}",
        "",
        "参数与版本",
        "~~~json",
        encode({k: v for k, v in meta.items() if k not in ("jobs", "ids", "prices")}),
        "~~~",
        "",
        "## 模型对比",
        "",
    ]
    summary = {}
    for role, cfg in meta["models"].items():
        pricing = None if meta["mock"] else meta["prices"].get(cfg["name"])
        groups = {}
        for flow in ("all", "A", "B"):
            ix = [
                i
                for i, r in enumerate(rows)
                if r["model"] == role and flow in ("all", r["workflow"])
            ]
            if ix:
                groups[flow] = summarize(
                    [rows[i] for i in ix], [predictions[i] for i in ix], pricing
                )
        if not groups:
            continue
        group = groups["all"]
        group["conclusion"] = conclusion(group, meta)
        groups["round_cost"] = {
            str(n): performance(
                [p for p in predictions if p["model"] == role and p["round"] == n],
                pricing,
            )["total"]
            for n in range(1, meta["repeat"] + 1)
        }
        summary[role] = groups
    lines += table({role: g["all"] for role, g in summary.items()}, CORE)
    for key in ("avg", "p95", "p99"):
        lines.append(
            "|业务 "
            + key
            + " (ms)|"
            + "|".join(
                format(g["all"]["performance"]["latency_ms"][key], ".3f")
                for g in summary.values()
            )
            + "|"
        )
    for key in ("failed", "timeouts", "total", "currency", "per_1000"):
        lines.append(
            "|"
            + key
            + "|"
            + "|".join(
                (
                    str(g["all"]["performance"][key])
                    if g["all"]["performance"][key] is not None
                    else "未知"
                )
                for g in summary.values()
            )
            + "|"
        )
    lines.extend(diagnostics(path, predictions))
    for role, data in summary.items():
        groups = {k: v for k, v in data.items() if k != "round_cost"}
        main = groups["all"]
        lines += [
            "",
            f"## {role} · {meta['models'][role]['name']}",
            main["conclusion"],
            "",
            "各轮成本 " + encode(data["round_cost"]),
            "",
            "耗时单位 ms，— 表示无观测值或不适用。",
            "",
            "|指标|" + "|".join(groups) + "|",
            "|---|" + "---|" * len(groups),
        ]
        for key, label in [
            ("unique", "样本数"),
            ("reviewed", "人工审核样本"),
            ("requests", "业务请求"),
            ("scored", "计分请求"),
            ("illegal", "非法枚举"),
            ("missing", "漏拆"),
            ("extra", "多拆"),
            ("duplicates", "疑似重复"),
            ("uncertain", "配对待复核"),
        ]:
            lines.append(
                "|" + label + "|" + "|".join(str(g[key]) for g in groups.values()) + "|"
            )

        def render(v):
            if v is None:
                return "—"
            if isinstance(v, float):
                return format(v, ".6g")
            return str(v)

        for key, metrics in main["performance"].items():
            for sub in (list(metrics) if isinstance(metrics, dict) else [None]):
                values = [g["performance"][key] for g in groups.values()]
                if sub:
                    values = [v.get(sub) for v in values]
                lines.append(
                    "|"
                    + key
                    + ("." + sub if sub else "")
                    + "|"
                    + "|".join(map(render, values))
                    + "|"
                )
        lines += [
            "",
            "### 业务指标与分类明细",
            "",
            "matched 为已配对口径，overall 计入漏卡。括号内为分子/分母。",
            "",
        ]
        keys = sorted(set().union(*(g["ratios"] for g in groups.values())))
        lines += table(groups, keys)
    lines += [
        "",
        "## 未评分及待人工复核",
        "",
        "未评分 " + ", ".join(sorted({r["id"] for r in rows if not r["scored"]})),
        "未经人工审核 "
        + ", ".join(sorted({r["id"] for r in rows if not r["reviewed"]})),
        "摘要、事实遗漏和幻觉需逐条查看 scores.jsonl。",
        "",
        "## 错误与配对复核",
        "",
        "完整原文、标准、实际输出、相似度矩阵和错误见 [errors.jsonl](errors.jsonl)。",
    ]
    for r in errors:
        lines.append(
            f'- {r["model"]} R{r["round"]} {r["id"]} {r["latency_ms"]:.1f} ms '
            + encode(r["errors"])
            + " 待核 "
            + encode(r.get("match", {}).get("uncertain", []))
        )
    write(path / "summary.json", summary)
    (path / "report.md").write_text("\n".join(lines) + "\n", encoding="utf8")


def compare(left, right):
    a, b = [read(p / "metadata.json") for p in (left, right)]
    if any(a[k] != b[k] for k in ("mock", "exploratory")):
        raise ValueError("禁止跨 MOCK/API 或探索/人工口径比较")
    print(
        "MOCK" if a["mock"] else "API",
        "探索" if a["exploratory"] else "人工",
        left.name,
        "→",
        right.name,
    )
    if a["answer_hash"] != b["answer_hash"] or a["jobs"] != b["jobs"]:
        print(
            "警告：标注或任务集不同，汇总不可直接归因。错误变化只比较共同且评分状态相同的任务。"
        )
    old, new = [read(p / "summary.json") for p in (left, right)]
    if not old.keys() & new.keys():
        raise ValueError("没有相同模型角色")
    for role in old.keys() & new.keys():

        def values(data):
            g = data[role]["all"]
            perf = g["performance"]
            return [
                g["ratios"].get("overall.category", {}).get("rate"),
                perf["latency_ms"]["p95"],
                perf["total"],
                perf["currency"],
                perf["per_1000"],
            ]

        print(
            role, "大类、P95(ms)、总成本、币种、千次成本", values(old), "→", values(new)
        )

    def issues(p):
        import json

        result = {}
        for line in (p / "scores.jsonl").read_text(encoding="utf8").splitlines():
            r = json.loads(line)
            k = (r["model"], r["round"], r["id"], r["scored"])
            result[k] = {encode(e) for e in r["errors"]}
            if r.get("match", {}).get("uncertain"):
                result[k].add("配对待复核")
        return result

    x, y = issues(left), issues(right)
    for k in sorted(x.keys() & y.keys()):
        for name, diff in [("新增", y[k] - x[k]), ("修复", x[k] - y[k])]:
            if diff:
                print(name, k, sorted(diff))
