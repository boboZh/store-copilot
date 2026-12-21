import asyncio
import json
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch, AsyncMock, MagicMock

import evaluate
from dataset import ROOT, annotations, dataset, encode, parse, read, write
from performance import distribution, performance, charge
from providers import chat, invoke, RequestFailure, token_usage
from scoring import score, ratios, align


class EvaluationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cases, _ = dataset()
        cls.answers = annotations(cls.cases)

    def run_score(self, sid, change=lambda value: None, exploratory=True):
        answer = self.answers[sid]
        value = deepcopy(answer["expected"])
        change(value["cards"])
        pred = dict(
            id=sid,
            raw=encode(value),
            model="primary",
            round=1,
            error=None,
            latency_ms=1,
        )
        return score(pred, self.cases[sid], answer, exploratory)

    def test_dataset(self):
        self.assertEqual(len(self.cases), 50)
        self.assertEqual(len(self.answers), 50)
        self.assertEqual(
            sum(len(a["expected"]["cards"]) for a in self.answers.values()), 79
        )

    def test_reviewed_card_boundaries(self):
        tags = self.cases["A15"]["tags"]
        self.assertEqual([k for k, v in tags.items() if "下架品余量" in v], ["报损与库存"])
        self.assertEqual(len(self.answers["A20"]["expected"]["cards"]), 2)
        self.assertEqual(len(self.answers["A22"]["expected"]["cards"]), 1)
        self.assertEqual(
            [card["tags"] for card in self.answers["B09"]["expected"]["cards"]],
            [["能耗/维修异常"], ["设备维保"]],
        )

    def test_context(self):
        for sid, hour in [
            ("A05", "22"),
            ("A07", "14"),
            ("A18", "14"),
            ("B14", "14"),
            ("B19", "10"),
        ]:
            system, user = self.cases[sid]["messages"]
            prompt = system["content"]
            self.assertIn("2026-12-16T" + hour + ":00:00+08:00", prompt)
            self.assertEqual("store_roster" in prompt, sid.startswith("B"))
            self.assertNotIn("{{", prompt)
            self.assertNotIn("scenario", prompt)
            self.assertNotIn("expected", prompt)
            self.assertNotIn("annotation_status", prompt)
            self.assertTrue(user["content"].startswith("<transcript>"))
        self.assertNotIn("MANAGER", prompt)
        self.assertIn("周宁", prompt)
        self.assertIn("万达店", prompt)

    def test_schema(self):
        case = self.cases["B01"]
        for raw in (
            "",
            "NaN",
            "null",
            "{}",
            "[]",
            '{"cards":[{}]}',
            '{"cards":"x"}',
            "bad",
        ):
            self.assertTrue(parse(raw, case)[2])
        for key, value in [
            ("category", "未知"),
            ("risk_level", "bad"),
            ("tags", ["会员转化"]),
            ("assignee_ref", "U99"),
            ("deadline_at", "2026-02-30T00:00:00+08:00"),
            ("generate_action", 1),
            ("extra", "x"),
        ]:
            row = self.run_score("B01", lambda c: c[0].update({key: value}))
            self.assertFalse(row["valid"])
            self.assertEqual(row["metrics"]["overall.category"], [0, 2])
        row = self.run_score("A01", lambda c: c[0].pop("summary"))
        self.assertEqual(row["required"], [5, 6])

    def test_same_topic_and_order(self):
        row = self.run_score("B18", lambda c: c.reverse())
        self.assertFalse(row["errors"])
        self.assertEqual(row["match"]["pairs"], [[0, 2], [1, 1], [2, 0]])

    def test_class_not_in_matching(self):
        row = self.run_score(
            "A01", lambda c: c[0].update(category="报损与库存", tags=["操作破损"])
        )
        self.assertEqual(row["metrics"]["matched.category"], [0, 1])
        self.assertEqual(ratios([row])["overall.tags.f1"]["rate"], 0)

    def test_missing(self):
        row = self.run_score("B18", lambda c: c.pop())
        rates = ratios([row])
        self.assertEqual(rates["cards.precision"]["rate"], 1)
        self.assertAlmostEqual(rates["cards.recall"]["rate"], 2 / 3)
        self.assertEqual(rates["cards.f1"]["rate"], 0.8)
        self.assertEqual(rates["overall.category"]["d"], 3)
        self.assertEqual(rates["matched.category"]["d"], 2)

    def test_duplicate(self):
        row = self.run_score("A20", lambda c: c.append(c[0]))
        self.assertEqual(len(row["match"]["duplicates"]), 1)
        self.assertEqual(len(row["match"]["extra"]), 1)
        self.assertTrue(row["match"]["uncertain"])
        self.assertEqual(ratios([row])["overall.tags.precision"]["d"], 3)

    def test_unrelated(self):
        m = align([dict(summary="牛奶过期")], [dict(summary="地板漏水")])
        self.assertEqual((m["missing"], m["extra"], m["duplicates"]), ([0], [0], []))

    def test_assignee_and_date(self):
        row = self.run_score(
            "B22", lambda c: c[0].update(assignee_ref="U2", deadline_at=None)
        )
        self.assertEqual({e["field"] for e in row["errors"]}, {"assignee_ref", "due"})
        row = self.run_score("B04", lambda c: c[1].update(execution_due_at=None))
        self.assertEqual(row["metrics"]["overall.review_at"], [1, 1])
        self.assertEqual(row["metrics"]["overall.due"], [1, 2])

    def test_null(self):
        row = self.run_score("B16")
        self.assertEqual(row["metrics"]["overall.review_at"], [0, 0])
        row = self.run_score(
            "B16", lambda c: c[0].update(deadline_at="2026-12-16T23:59:59+08:00")
        )
        self.assertEqual(row["metrics"]["overall.review_at"], [0, 1])

    def test_review_gate(self):
        sample = deepcopy(self.answers["A01"])
        sample.update(annotation_status="pending")
        with patch.dict(self.answers, A01=sample):
            self.assertFalse(self.run_score("A01", exploratory=False)["scored"])
            sample.update(annotation_status="reviewed")
            self.assertTrue(self.run_score("A01", exploratory=False)["scored"])
        with patch("dataset.read", return_value=sample):
            self.assertIn("A01", annotations({"A01": self.cases["A01"]}))
        sample["annotation_status"] = "invalid"
        with patch("dataset.read", return_value=sample), self.assertRaises(ValueError):
            annotations({"A01": self.cases["A01"]})

    def test_percentile(self):
        self.assertEqual(distribution(range(1, 51))["p95"], 48)

    def test_model_prices(self):
        prices = read(ROOT / "prices.json")
        usage = token_usage(dict(
            prompt_tokens=1000, completion_tokens=100,
            prompt_tokens_details={"cached_tokens": 400},
        ))
        self.assertAlmostEqual(charge(usage, prices["qwen3.8-flash"]), 0.00079)
        self.assertAlmostEqual(charge(usage, prices["glm-5.4"]), 0.0084)
        plus = prices["qwen3.7-plus"]
        self.assertAlmostEqual(charge(usage, plus), 0.00216)
        self.assertIsNone(charge(dict(usage, cached_tokens=1001), plus))
        self.assertIsNone(charge(dict(usage, prompt_tokens=262145), plus))
        self.assertAlmostEqual(
            charge(dict(prompt_tokens=262144, completion_tokens=0), plus), 0.524288
        )

    def test_diagnostic_usage(self):
        self.assertEqual(token_usage({"reasoning_tokens": 0})["reasoning_tokens"], 0)
        self.assertNotIn("reasoning_tokens", token_usage({}))
        usage = token_usage(dict(
            prompt_tokens=100, completion_tokens=60,
            completion_tokens_details={"reasoning_tokens": 40},
        ))
        attempt = dict(ms=15000, usage=usage, error=None, first_ms=None)
        expired = dict(attempt, ms=60000, usage=None, error="timeout")
        rows = [dict(latency_ms=a["ms"], attempts=[a], error=a["error"])
                for a in (attempt, expired)]
        stats = performance(rows, None)
        self.assertEqual(stats["response_ms"]["p95"], 15000)
        self.assertEqual(stats["latency_ms"]["p95"], 60000)
        self.assertEqual(stats["reasoning_tokens"]["coverage"], [1, 2])
        self.assertEqual(stats["reasoning_tokens"]["observed"], 40)
        self.assertIsNone(stats["reasoning_tokens"]["total"])

    def test_no_thinking(self):
        env = dict(TEXT_MODEL_MAJOR="qwen3.8-flash", TEXT_MODEL_FALLBACK_1="qwen3.7-plus",
                   TEXT_MODEL_FALLBACK_2="glm-5.4", TEXT_API_KEY="fixture",
                   TEXT_BASE_URL="https://example.invalid/v1")
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            evaluate, "RESULTS", Path(tmp)
        ), patch("providers.load_dotenv"), patch.dict("os.environ", env, clear=True), patch.object(
            evaluate, "chat", return_value=("{}", None, None)
        ) as call:
            path = evaluate.main(["--model", "all", "--ids", "A01", "--no-thinking"])
            prompts = read(path / "prompts.json")
            self.assertEqual(set(prompts), {"primary_1_A01", "backup_1_A01"})
            for body in prompts.values():
                self.assertIs(body["enable_thinking"], False)
            evaluate.main(["--resume", path.name])
            with self.assertRaisesRegex(ValueError, "不支持关闭思考"):
                evaluate.main(["--model", "backup2", "--no-thinking"])
            self.assertEqual(call.await_count, 2)

    def test_diagnostic_prompt(self):
        cfg = dict(provider="chat", name="demo", url="https://example.invalid",
                   format="json_schema", stream=False)
        usage = dict(prompt_tokens=100, completion_tokens=60,
                     completion_tokens_details={"reasoning_tokens": 40})
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            evaluate, "RESULTS", Path(tmp)
        ), patch.object(evaluate, "configure", return_value=(cfg, "test-secret", [])), patch.object(
            evaluate, "chat", return_value=("{}", usage, None)
        ) as call:
            path = evaluate.main(["--ids", "A01", "--timeout", "60", "--retries", "0"])
            call.assert_awaited_once()
            self.assertEqual(read(path / "metadata.json")["timeout"], 60)
            body = read(path / "prompts.json")["primary_1_A01"]
            self.assertNotIn("enable_thinking", body)
            self.assertNotIn("test-secret", encode(body))
            self.assertEqual(body["messages"], self.cases["A01"]["messages"])
            self.assertEqual(body["response_format"]["json_schema"]["schema"],
                             self.cases["A01"]["schema"])
            report = (path / "report.md").read_text()
            self.assertIn("(prompts.json)", report)
            self.assertIn("|100|60|40|", report)

    def test_cost(self):
        price = dict(
            currency="TEST",
            tiers=[
                dict(max_input=1, input=1, output=1),
                dict(max_input=None, input=2, output=3, fixed=0.1),
            ],
        )
        usage = dict(prompt_tokens=100, completion_tokens=20)
        self.assertAlmostEqual(charge(usage, price), 0.10026)
        self.assertIsNone(charge(usage, None))
        a = dict(usage=usage, ms=5, first_ms=1, error=None)
        p = dict(attempts=[a], error=None, latency_ms=6)
        self.assertAlmostEqual(performance([p], price)["per_1000"], 100.26)
        p["attempts"].append(dict(a, usage=None, error="timeout"))
        self.assertIsNone(performance([p], price)["total"])

    def test_timeout_retry(self):
        call = AsyncMock(side_effect=[asyncio.TimeoutError(), ("ok", None, 1)])
        saved = []
        with patch("providers.asyncio.sleep", new_callable=AsyncMock):
            result = asyncio.run(
                invoke(call, 1, 1, lambda r: saved.append(deepcopy(r)))
            )
        self.assertTrue(saved[0]["attempts"][0]["retry"])
        self.assertEqual(result["raw"], "ok")
        self.assertEqual(performance([result], None)["timeouts"], 1)
        self.assertEqual(len(result["attempts"]), 2)
        self.assertGreaterEqual(
            result["latency_ms"], sum(a["ms"] for a in result["attempts"])
        )

    def test_complete_response(self):
        session = MagicMock()
        resp = session.post.return_value.__aenter__.return_value
        resp.status = 200
        resp.json.return_value = {
            "choices": [{"message": {"content": "{}"}}],
            "usage": {"prompt_tokens": 12},
        }
        cfg = dict(
            provider="chat",
            name="demo",
            url="https://example.invalid",
            format="json_schema",
            stream=True,
        )
        raw, usage, first = asyncio.run(chat(session, cfg, "", [], {}))
        self.assertEqual(raw, "{}")
        self.assertEqual(usage["prompt_tokens"], 12)
        self.assertIsNone(first)
        body = session.post.call_args.kwargs["json"]
        self.assertIs(body["stream"], False)
        self.assertNotIn("stream_options", body)
        resp.json.assert_awaited_once()
        self.assertTrue(
            session.post.call_args.kwargs["json"]["response_format"]["json_schema"][
                "strict"
            ]
        )
        resp.status = 429
        with self.assertRaises(RequestFailure):
            asyncio.run(chat(session, cfg, "", [], {}))

    def test_review_filter(self):
        answers = deepcopy(self.answers)
        answers["A01"]["annotation_status"] = "pending"
        answers["B25"]["annotation_status"] = "reviewed"
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            evaluate, "RESULTS", Path(tmp)
        ), patch.object(evaluate, "annotations", return_value=answers), patch.object(
            evaluate, "chat", wraps=evaluate.chat
        ) as calls:
            with self.assertRaisesRegex(ValueError, "没有已复核"):
                evaluate.main(["--mock", "--ids", "A01"])
            calls.assert_not_called()
            path = evaluate.main(["--mock", "--ids", "A01,B25", "--limit", "1"])
            calls.assert_awaited_once()
            self.assertEqual(read(path / "metadata.json")["ids"], ["B25"])

    def test_numbered_models(self):
        env = dict(
            EVAL_PRIMARY_STREAM="1",
            TEXT_MODEL_MAJOR="main",
            TEXT_MODEL_FALLBACK="legacy",
            TEXT_MODEL_FALLBACK_1="first",
            TEXT_MODEL_FALLBACK_2="second",
            TEXT_BASE_URL="https://example.invalid/v1",
            TEXT_API_KEY="fixture",
        )
        with patch("providers.load_dotenv"), patch.dict("os.environ", env, clear=True):
            for role, name in (
                ("primary", "main"),
                ("backup", "first"),
                ("backup2", "second"),
            ):
                cfg, key, missing = evaluate.configure(role, False)
                self.assertEqual((cfg["name"], key, missing), (name, "fixture", []))
                self.assertIs(cfg["stream"], False)
                self.assertNotIn(key, encode(cfg))
            with patch.dict(
                "os.environ", TEXT_MODEL_FALLBACK_1="", TEXT_MODEL_FALLBACK_2=""
            ):
                self.assertEqual(
                    evaluate.configure("backup", False)[0]["name"], "legacy"
                )
                self.assertIn(
                    "EVAL_BACKUP2_MODEL", evaluate.configure("backup2", False)[2]
                )

    def test_history(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            evaluate, "RESULTS", Path(tmp)
        ):
            path = evaluate.main(
                [
                    "--mock",
                    "--exploratory",
                    "--model",
                    "all",
                    "--ids",
                    "A01,B25",
                    "--repeat",
                    "2",
                    "--concurrency",
                    "2",
                ]
            )
            self.assertEqual(
                len((path / "predictions.jsonl").read_text().splitlines()), 12
            )
            self.assertIn("MOCK", (path / "report.md").read_text())
            file = next((path / "records").glob("*.json"))
            record = read(file)
            record["raw"] = "invalid"
            write(file, record)
            with patch.object(evaluate, "chat", side_effect=AssertionError) as calls:
                result = evaluate.main(["--rescore", path.name, "--exploratory"])
                evaluate.main(["--resume", path.name])
                calls.assert_not_called()
            self.assertIn("invalid_json", (result / "errors.jsonl").read_text())
            retry = evaluate.main(["--failed-only", path.name])
            self.assertEqual(len(read(retry / "metadata.json")["jobs"]), 1)
            evaluate.main(["--compare", path.name, retry.name])
            with patch.object(
                evaluate,
                "annotations",
                return_value={
                    "A01": dict(self.answers["A01"], annotation_status="reviewed")
                },
            ):
                formal = evaluate.main(["--rescore", path.name, "--no-exploratory"])
            self.assertEqual(len(evaluate.stored(formal)), 6)
            with self.assertRaises(ValueError):
                evaluate.main(["--compare", path.name, formal.name])

    def test_resume_partial(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(
            evaluate, "RESULTS", Path(tmp)
        ):
            path = evaluate.main(["--mock", "--exploratory", "--ids", "A01,B25"])
            file = next((path / "records").glob("*.json"))
            file.unlink()
            with patch.object(evaluate, "chat", wraps=evaluate.chat) as calls:
                evaluate.main(["--resume", path.name])
                calls.assert_awaited_once()
            self.assertTrue(file.exists())

    def test_perfect_roundtrip(self):
        rows = [self.run_score(sid, lambda c: c.reverse()) for sid in self.cases]
        self.assertFalse([r["id"] for r in rows if r["errors"]])
        for metric in ratios(rows).values():
            if metric["d"]:
                self.assertEqual(metric["rate"], 1)

    def test_unscored_failure(self):
        sample = deepcopy(self.answers["A01"])
        sample.update(annotation_status="pending")
        pred = dict(
            model="primary",
            id="A01",
            round=1,
            latency_ms=10000,
            raw="",
            error="timeout",
        )
        row = score(pred, self.cases["A01"], sample, False)
        self.assertFalse(row["scored"])
        self.assertNotIn("overall.category", ratios([row]))
        self.assertEqual(ratios([row])["api"]["rate"], 0)
        self.assertEqual(ratios([row])["schema"]["rate"], 0)
