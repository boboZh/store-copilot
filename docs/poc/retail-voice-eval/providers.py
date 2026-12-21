"""模型适配层。调用接口仅接收 messages 和 schema。"""

import asyncio
import os
import time
from urllib.parse import urlsplit

import aiohttp
from dotenv import load_dotenv

from dataset import ROOT, encode


MODEL_KEYS = {
    "primary": "TEXT_MODEL_MAJOR",
    "backup": "TEXT_MODEL_FALLBACK_1",
    "backup2": "TEXT_MODEL_FALLBACK_2",
}


def configure(role, mock):
    if mock:
        return {"name": "mock-" + role, "provider": "MOCK"}, "", []
    load_dotenv(ROOT.parents[2] / "server" / ".env", override=False, interpolate=False)
    prefix = "EVAL_" + role.upper() + "_"
    env = os.getenv
    model = env(prefix + "MODEL") or env(MODEL_KEYS[role])
    if role == "backup" and not model:
        model = env("TEXT_MODEL_FALLBACK")
    key = env(prefix + "API_KEY") or env("TEXT_API_KEY") or env("DASHSCOPE_API_KEY")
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
    return (
        dict(
            name=model,
            provider="chat.completions",
            url=url,
            format=mode,
            stream=False,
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


def request_body(config, messages, spec):
    fmt = {"type": config["format"]}
    if fmt["type"] == "json_schema":
        fmt["json_schema"] = dict(name="retail", strict=True, schema=spec)
    body = dict(
        model=config["name"],
        messages=messages,
        response_format=fmt,
        stream=False,
    )
    if config.get("enable_thinking") is False:
        body["enable_thinking"] = False
    return body


async def chat(session, config, key, messages, spec):
    if config["provider"] == "MOCK":
        return mock_output(messages, spec)
    body = request_body(config, messages, spec)
    async with session.post(
        config["url"] + "/chat/completions",
        json=body,
        headers={"Authorization": "Bearer " + key},
        allow_redirects=False,
    ) as response:
        if not 200 <= response.status < 300:
            await response.read()
            raise RequestFailure("http_" + str(response.status))
        data = await response.json(content_type=None)
        return data["choices"][0]["message"]["content"] or "", data.get("usage"), None


def token_usage(usage):
    if not isinstance(usage, dict):
        return None
    counts = {
        k: usage[k]
        for k in ("prompt_tokens", "completion_tokens")
        if type(usage.get(k)) is int
    }
    details = usage.get("prompt_tokens_details")
    cached = details.get("cached_tokens") if isinstance(details, dict) else None
    if type(cached) is int:
        counts["cached_tokens"] = cached
    completion = usage.get("completion_tokens_details")
    reasoning = usage.get("reasoning_tokens")
    if isinstance(completion, dict):
        reasoning = completion.get("reasoning_tokens", reasoning)
    if type(reasoning) is int and reasoning >= 0:
        counts["reasoning_tokens"] = reasoning
    return counts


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
        ) or (error and error.startswith("http_5"))
        more = bool(retryable and len(attempts) < retries)
        attempts.append(
            dict(
                ms=(end - before) * 1000,
                first_ms=first,
                error=error,
                usage=token_usage(usage),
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
