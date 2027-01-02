"""将已有双仓消费子集和版本锁检查纳入统一契约测试入口。"""
from pathlib import Path
import unittest


def load_tests(loader, tests, pattern):
    suite = Path(__file__).resolve().parents[2] / "server/test/platform-v2"
    return unittest.TestLoader().discover(str(suite), pattern="test_subset.py")
