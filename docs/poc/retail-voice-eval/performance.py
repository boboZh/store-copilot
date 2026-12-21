import math
from statistics import mean


def distribution(times):
    if not times:
        return {}
    times = sorted(times)
    return dict(
        avg=mean(times),
        max=times[-1],
        **{
            f"p{p}": times[math.ceil(p / 100 * len(times)) - 1]
            for p in (50, 90, 95, 99)
        },
    )


def charge(usage, pricing):
    if not usage or not pricing:
        return None
    n, m = usage.get("prompt_tokens"), usage.get("completion_tokens")
    if n is None or m is None:
        return None
    for tier in pricing["tiers"]:
        if tier["max_input"] is None or n <= tier["max_input"]:
            cached = usage.get("cached_tokens", 0)
            if type(cached) is not int or not 0 <= cached <= n:
                return None
            input_cost = (n - cached) * tier["input"]
            input_cost += cached * tier.get("cached_input", tier["input"])
            return tier.get("fixed", 0) + (input_cost + m * tier["output"]) / 1_000_000
    return None


def performance(rows, pricing):
    attempts = [a for row in rows for a in row["attempts"]]
    fees = [charge(a["usage"], pricing) for a in attempts]
    total = sum(fees) if fees and None not in fees else None
    result = dict(
        latency_ms=distribution([r["latency_ms"] for r in rows]),
        response_ms=distribution([a["ms"] for a in attempts if not a["error"]]),
        attempt_ms=distribution([a["ms"] for a in attempts]),
        first_ms=distribution(
            [a["first_ms"] for a in attempts if a["first_ms"] is not None]
        ),
        timeouts=sum(a["error"] == "timeout" for a in attempts),
        failed_attempts=sum(bool(a["error"]) for a in attempts),
        failed=sum(bool(r["error"]) for r in rows),
        retries=len(attempts) - len(rows),
        currency=pricing["currency"] if pricing else None,
        total=total,
        per_attempt=total / len(fees) if total is not None else None,
        per_1000=total * 1000 / len(rows) if total is not None else None,
    )
    for key in ("prompt_tokens", "completion_tokens", "reasoning_tokens"):
        counts = [(a["usage"] or {}).get(key) for a in attempts]
        known = [n for n in counts if n is not None]
        result[key] = dict(
            total=sum(known) if known and None not in counts else None,
            avg=mean(known) if known and None not in counts else None,
            observed=sum(known),
            coverage=[len(known), len(counts)],
        )
    return result


def validate_prices(prices):
    """拒绝缺项或顺序不确定的阶梯，避免误计成本。"""
    if not isinstance(prices, dict):
        raise ValueError("prices.json 应为模型映射")
    for model, price in prices.items():
        try:
            if not price["currency"] or not price["tiers"]:
                raise ValueError
            previous = -1
            for tier in price["tiers"]:
                limit = tier["max_input"]
                if limit is not None and type(limit) is not int:
                    raise ValueError
                upper = math.inf if limit is None else limit
                if upper <= previous:
                    raise ValueError
                previous = upper
                for v in (tier["input"], tier["output"], tier.get("cached_input", 0), tier.get("fixed", 0)):
                    if type(v) not in (float, int) or v < 0 or not math.isfinite(v):
                        raise ValueError
        except (ValueError, KeyError, TypeError):
            raise ValueError(f"请检查 {model} 的价格档位") from None
