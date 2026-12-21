"""模型适配层。调用接口仅接收 messages 和 schema。"""

import asyncio
import json
import os
import time
from urllib.parse import urlsplit

import aiohttp
from dotenv import load_dotenv

from dataset import ROOT, encode


def configure(role, mock):
    if mock:
        return {"name": "mock-" + role, "provider": "MOCK"}, "", []
    load_dotenv(ROOT.parents[2] / "server" / ".env", override=False, interpolate=False)
    prefix = "EVAL_" + role.upper() + "_"
    env = os.getenv
    model = env(prefix + "MODEL") or env(
        "TEXT_MODEL_MAJOR" if role == "primary" else "TEXT_MODEL_FALLBACK"
    )
    key = env(prefix + "API_KEY") or env("TEXT-API-KEY") or env("DASHSCOPE_API_KEY")
    url = (env(prefix + "BASE_URL") or env("TEXT_BASE_URL", "")).rstrip("/")
    mode = env(prefix + "FORMAT", "json_schema")
    problems = []
    parts = urlsplit(url)
    if (
        not parts.hostname
        or parts.scheme != "https"
        or parts.username
        or parts.query
        or parts.fragment
    ):
        problems.append(prefix + "BASE_URL")
    if key and (key in url or key in (model or "")):
        raise ValueError("配置中包含凭据，请检查地址和模型名")
    if not model:
        problems.append(prefix + "MODEL")
    if not key:
        problems.append(prefix + "API_KEY")
    if mode not in ("json_schema", "json_object"):
        problems.append(prefix + "FORMAT")
    stream = env(prefix + "STREAM", "1")
    if stream not in ("0", "1"):
        problems.append(prefix + "STREAM")
    return (
        dict(
            name=model,
            provider="chat.completions",
            url=url,
            format=mode,
            stream=stream == "1",
        ),
        key,
        problems,
    )


def mock_output(messages, spec):
    # 固定的简陋模型，只输出一张卡，用于演示错误和漏拆。
    text = messages[-1]["content"][12:-13]
    result = dict(cards=[])
    props = spec["properties"]
    flow_b = "inspect_mode" in props
    card = dict(
        category="其他巡查事项" if flow_b else "其他备忘",
        tags=["其他"],
        free_keywords=["模拟"],
        summary=text,
        risk_level="NEUTRAL",
    )
    if flow_b:
        result["inspect_mode"] = "REMOTE"
        card.update(
            generate_action=False,
            suggested_action_type=None,
            deadline_at=None,
            execution_due_at=None,
            assignee_ref=None,
            target_refs=[],
        )
    result["cards"].append(card)
    return encode(result), {"prompt_tokens": 100, "completion_tokens": 50}, None


class RequestFailure(Exception):
    pass


async def chat(session, config, key, messages, spec):
    if config["provider"] == "MOCK":
        return mock_output(messages, spec)
    fmt = {"type": config["format"]}
    if fmt["type"] == "json_schema":
        fmt["json_schema"] = dict(name="retail", strict=True, schema=spec)
    body = dict(
        model=config["name"],
        messages=messages,
        response_format=fmt,
        stream=config["stream"],
    )
    if config["stream"]:
        body["stream_options"] = {"include_usage": True}
    start = time.monotonic()
    async with session.post(
        config["url"] + "/chat/completions",
        json=body,
        headers={"Authorization": "Bearer " + key},
        allow_redirects=False,
    ) as response:
        if not 200 <= response.status < 300:
            await response.read()
            raise RequestFailure("http_" + str(response.status))
        if not config["stream"]:
            data = await response.json(content_type=None)
            return (
                data["choices"][0]["message"]["content"] or "",
                data.get("usage"),
                None,
            )
        usage, first, done = None, None, False
        content = []
        async for line in response.content:
            if not line.startswith(b"data:"):
                continue
            payload = line[5:].strip()
            if payload == b"[DONE]":
                done = True
                continue
            chunk = json.loads(payload)
            if "error" in chunk:
                raise RequestFailure("stream_error")
            if chunk.get("usage"):
                usage = chunk["usage"]
            if chunk.get("choices"):
                delta = chunk["choices"][0]["delta"]
                if first is None and (
                    delta.get("content") or delta.get("reasoning_content")
                ):
                    first = (time.monotonic() - start) * 1000
                content.append(delta.get("content") or "")
        if not done:
            raise RequestFailure("stream_incomplete")
        return "".join(content), usage, first


async def invoke(call, timeout, retries, save, previous=None):
    attempts = list(previous or [])
    start = time.monotonic()
    spent = sum(a["ms"] for a in attempts)
    while True:
        raw, usage, first, error = "", None, None, None
        before = time.monotonic()
        try:
            raw, usage, first = await asyncio.wait_for(call(), timeout)
            if not isinstance(raw, str):
                raw = encode(raw)
                raise RequestFailure("invalid_content")
            raw = raw.encode("utf8", errors="backslashreplace").decode()
        except asyncio.TimeoutError:
            error = "timeout"
        except RequestFailure as exc:
            error = str(exc)
        except aiohttp.ClientError:
            error = "network"
        except Exception as exc:
            error = "protocol_" + type(exc).__name__
        end = time.monotonic()
        retryable = error in (
            "timeout",
            "network",
            "http_429",
            "stream_incomplete",
        ) or (error and error.startswith("http_5"))
        more = bool(retryable and len(attempts) < retries)
        attempts.append(
            dict(
                ms=(end - before) * 1000,
                first_ms=first,
                error=error,
                usage=(
                    {
                        k: usage.get(k)
                        for k in ("prompt_tokens", "completion_tokens")
                        if type(usage.get(k)) is int
                    }
                    if isinstance(usage, dict)
                    else None
                ),
                retry=more,
            )
        )
        record = dict(
            raw=raw,
            attempts=attempts,
            error=error,
            latency_ms=spent + (end - start) * 1000,
        )
        save(record)
        if not more:
            return record
        await asyncio.sleep(min(4, 0.5 * 2 ** (len(attempts) - 1)))
