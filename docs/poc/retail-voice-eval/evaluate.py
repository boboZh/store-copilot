#!/usr/bin/env python3
import argparse
import asyncio
from datetime import datetime
import re
import sys

import aiohttp

from dataset import ROOT, annotations, dataset, digest, parse, read, write
from providers import MODEL_KEYS, chat, configure, invoke, request_body
from performance import validate_prices
from reporting import compare, jsonl, report

RESULTS = ROOT / "results"


def history(name):
    if not re.fullmatch(r"[0-9_]+", name):
        raise ValueError("无效 run_id")
    return RESULTS / name


def job_id(job):
    return f'{job["model"]}_{job["round"]}_{job["id"]}'


def stored(path):
    return [read(f) for f in sorted((path / "records").glob("*.json"))]


async def execute(path, meta, cases, secrets):
    pool = asyncio.Semaphore(meta["concurrency"])
    async with aiohttp.ClientSession() as session:

        async def run(job):
            file = path / "records" / (job_id(job) + ".json")
            previous = read(file)["attempts"] if file.exists() else []
            if previous and not previous[-1]["retry"]:
                return
            role = job["model"]
            case = cases[job["id"]]

            async def call():
                raw, usage, first = await chat(
                    session,
                    meta["models"][role],
                    secrets[role],
                    case["messages"],
                    case["schema"],
                )
                if secrets[role] and isinstance(raw, str):
                    raw = raw.replace(secrets[role], "[REDACTED]")
                return raw, usage, first

            def save(record):
                write(file, {**job, **record})

            async with pool:
                await invoke(call, meta["timeout"], meta["retries"], save, previous)

        await asyncio.gather(*(run(job) for job in meta["jobs"]))


def options(argv):
    parser = argparse.ArgumentParser(description="M0 模拟口述拆卡离线评测")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--dry-run", action="store_true")
    modes.add_argument("--resume")
    modes.add_argument("--rescore")
    modes.add_argument("--failed-only")
    modes.add_argument("--compare", nargs=2)
    parser.add_argument("--no-thinking", action="store_true", help="关闭思考，all 跳过 glm-5.4")
    parser.add_argument("--mock", action="store_true")
    parser.add_argument(
        "--exploratory", action=argparse.BooleanOptionalAction, default=None
    )
    parser.add_argument("--model", choices=[*MODEL_KEYS, "all"], default="primary")
    parser.add_argument("--workflow", choices=["A", "B"])
    parser.add_argument("--ids")
    parser.add_argument("--limit", type=int)
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--timeout", type=float, default=10)
    parser.add_argument("--retries", type=int, default=1)
    parser.add_argument("--prompt", default="v1")
    args = parser.parse_args(argv)
    if (
        min(args.repeat, args.concurrency) < 1
        or not 0 < args.timeout < float("inf")
        or not 0 <= args.retries <= 5
        or (args.limit is not None and args.limit < 1)
        or not re.fullmatch(r"[\w-]+", args.prompt)
    ):
        parser.error("检查正数参数、重试次数 0~5 与 Prompt 版本")
    return args


def reviewed(answers, sid):
    return answers.get(sid, {}).get("annotation_status") == "reviewed"


def main(argv=None):
    args = options(argv)
    if args.no_thinking and (args.resume or args.failed_only or args.rescore or args.compare or args.mock):
        raise ValueError("--no-thinking 仅用于新建 API 评测，历史任务沿用原思考配置")
    if args.compare:
        return compare(*map(history, args.compare))
    parent = args.resume or args.failed_only or args.rescore
    secrets = {}
    if parent:
        source = history(parent)
        meta = read(source / "metadata.json")
        cases = read(source / "inputs.json")
        if args.mock and not meta["mock"]:
            raise ValueError("不能把 API 运行切换为 Mock")
        if args.resume:
            answers = read(source / "answers.json")
            if not meta["exploratory"]:
                current = annotations(cases)
                if any(
                    not reviewed(current, sid) or not reviewed(answers, sid)
                    for sid in meta["ids"]
                ):
                    raise ValueError("历史任务含未复核样本，请重新发起正式评测")
        else:
            answers = annotations(cases)
            meta["parent"] = parent
            if args.exploratory is not None:
                meta["exploratory"] = args.exploratory
            records = stored(source)
            if not meta["exploratory"]:
                records = [r for r in records if reviewed(answers, r["id"])]
            if args.failed_only:
                records = [
                    r
                    for r in records
                    if r["error"] or parse(r["raw"], cases[r["id"]])[2]
                ]
            if args.failed_only or not meta["exploratory"]:
                meta["jobs"] = [
                    {k: r[k] for k in ("id", "round", "model")} for r in records
                ]
                meta["ids"] = sorted({r["id"] for r in records})
                meta["models"] = {
                    r["model"]: meta["models"][r["model"]] for r in records
                }
                cases = {sid: cases[sid] for sid in meta["ids"]}
                answers = {sid: answers[sid] for sid in meta["ids"] if sid in answers}
            if not records:
                raise ValueError("没有符合条件的历史结果")
        if not args.rescore:
            for role, cfg in meta["models"].items():
                if cfg.get("stream"):
                    if args.resume:
                        raise ValueError("旧流式任务不能原地续跑，请新建非流式评测或使用 --failed-only")
                    # failed-only 写入新目录，保留原任务的流式快照。
                    cfg["stream"] = False
                current, secrets[role], missing = configure(role, meta["mock"])
                if cfg.get("enable_thinking") is False:
                    current["enable_thinking"] = False
                if cfg != current or missing:
                    raise ValueError(f"{role} 配置缺失或与快照不一致")
    else:
        cases, versions = dataset(args.prompt)
        answers = annotations(cases)
        ids = args.ids.split(",") if args.ids else list(cases)
        if set(ids) - cases.keys() or len(set(ids)) != len(ids):
            raise ValueError("未知或重复 ID")
        ids = [
            i for i in ids if not args.workflow or cases[i]["workflow"] == args.workflow
        ]
        if not args.dry_run and not args.exploratory:
            ids = [sid for sid in ids if reviewed(answers, sid)]
            if not ids:
                raise ValueError(
                    "没有已复核样本，未发起请求。请先在 annotations 中将复核完成的样本标为 reviewed"
                )
        ids = ids[: args.limit]
        if not ids:
            raise ValueError("筛选后无样本")
        cases = {i: cases[i] for i in ids}
        answers = {i: answers[i] for i in ids if i in answers}
        models = {}
        for role in (MODEL_KEYS if args.model == "all" else [args.model]):
            config, key, missing = configure(role, args.mock)
            if args.model == "all" and role == "backup2" and not config["name"]:
                continue
            if args.no_thinking:
                if config["name"] == "glm-5.4":
                    if args.model != "all":
                        raise ValueError("glm-5.4 不支持关闭思考")
                    print("跳过", role, "glm-5.4 不支持关闭思考")
                    continue
                config["enable_thinking"] = False
            models[role], secrets[role] = config, key
            if missing:
                print("缺少或无效配置", *missing)
                if not args.dry_run:
                    raise ValueError("未发起请求")
        if not models:
            raise ValueError("没有可评测的模型")
        prices = read(ROOT / "prices.json")
        validate_prices(prices)
        if args.dry_run:
            for role, config in models.items():
                print(role, config["name"] or "未配置")
            print(
                versions,
                len(ids),
                "条",
                len(answers),
                "份标注",
                sum(a["annotation_status"] == "reviewed" for a in answers.values()),
                "人工审核",
            )
            return
        jobs = [
            dict(model=role, id=sid, round=n)
            for n in range(1, args.repeat + 1)
            for sid in ids
            for role in models
        ]
        meta = dict(
            versions=versions,
            models=models,
            ids=ids,
            jobs=jobs,
            repeat=args.repeat,
            concurrency=args.concurrency,
            timeout=args.timeout,
            retries=args.retries,
            mock=args.mock,
            exploratory=bool(args.exploratory),
            prices=prices,
        )
    if args.resume:
        path = source
    else:
        path = RESULTS / datetime.now().strftime("%Y%m%d_%H%M%S_%f")
        (path / "records").mkdir(parents=True)
        meta["scorer_version"] = "dice-v1"
        meta["answer_hash"] = digest(answers)
        meta["operation"] = (
            "rescore" if args.rescore else "failed-only" if args.failed_only else "run"
        )
        write(path / "inputs.json", cases)
        write(path / "answers.json", answers)
        write(path / "metadata.json", meta)
    if not args.rescore and not meta["mock"]:
        # 同一任务的各次尝试共用请求体。仅保存 JSON，不记录鉴权头。
        prompts = {}
        for job in meta["jobs"]:
            case = cases[job["id"]]
            cfg = meta["models"][job["model"]]
            prompts[job_id(job)] = request_body(cfg, case["messages"], case["schema"])
        write(path / "prompts.json", prompts)
    print("MOCK" if meta["mock"] else "API", path, flush=True)
    if args.rescore:
        for record in records:
            write(path / "records" / (job_id(record) + ".json"), record)
    else:
        if meta["operation"] == "rescore":
            raise ValueError("重评分没有新请求，请恢复原始运行")
        asyncio.run(execute(path, meta, cases, secrets))
    predictions = stored(path)
    jsonl(path / "predictions.jsonl", predictions)
    report(path, meta, cases, answers, predictions)
    return path


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("已中断，原始运行可用 --resume 恢复")
    except (ValueError, KeyError, OSError) as exc:
        sys.exit(str(exc))
