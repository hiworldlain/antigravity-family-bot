#!/usr/bin/env python3
"""Runs the full unittest suite in parallel across isolated worker processes."""

from __future__ import annotations

import concurrent.futures
import io
import os
import sys
import time
import unittest
from pathlib import Path

TEST_DIR = Path(__file__).resolve().parent
ROOT_DIR = TEST_DIR.parent
for p in (str(ROOT_DIR), str(TEST_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)


def ids(suite):
    for item in suite:
        yield from ids(item) if isinstance(item, unittest.TestSuite) else [item.id()]


def run_one(test_id: str) -> tuple[str, float, bool, int, str]:
    t0 = time.monotonic()
    buf = io.StringIO()
    try:
        suite = unittest.defaultTestLoader.loadTestsFromName(test_id)
    except Exception as exc:
        return test_id, time.monotonic() - t0, False, 0, f"{type(exc).__name__}: {exc}\n"
    result = unittest.TextTestRunner(stream=buf, verbosity=0).run(suite)
    return test_id, time.monotonic() - t0, result.wasSuccessful(), len(result.skipped), buf.getvalue()


def main() -> int:
    discovered = list(ids(unittest.defaultTestLoader.discover(str(TEST_DIR))))
    if bad := [t for t in discovered if "unittest.loader._FailedTest" in t]:
        print(f"Test discovery failed: {bad}", file=sys.stderr)
        return 1
    test_ids = discovered
    workers = int(os.environ.get("TEST_WORKERS") or min(4, os.cpu_count() or 4))
    per_test_timeout = float(os.environ.get("TEST_TIMEOUT") or 180)
    t0 = time.monotonic()
    failures: list[tuple[str, str]] = []
    skipped_total = 0
    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as pool:
        future_to_id = {pool.submit(run_one, tid): tid for tid in test_ids}
        for fut in concurrent.futures.as_completed(future_to_id):
            tid = future_to_id[fut]
            try:
                tid, dt, ok, skipped, out = fut.result(timeout=per_test_timeout)
            except Exception as exc:
                dt, ok, skipped, out = time.monotonic() - t0, False, 0, f"{type(exc).__name__}: {exc}\n"
            skipped_total += skipped
            status = f"skipped ({skipped})" if (ok and skipped) else ("ok" if ok else "FAIL")
            print(f"{tid} ... {status} ({dt:.2f}s)", flush=True)
            if not ok:
                failures.append((tid, out))
    total = time.monotonic() - t0
    print("-" * 70)
    extra = f" ({skipped_total} skipped)" if skipped_total else ""
    print(f"Ran {len(test_ids)} tests across {workers} workers in {total:.2f}s{extra}")
    if failures:
        for tid, out in failures:
            print(f"\n=== FAILURE: {tid} ===\n{out}")
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
