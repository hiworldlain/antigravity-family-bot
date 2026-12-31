import datetime
import io
import json
import operator
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from collections import namedtuple
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[1]
if str(PROJECT) not in sys.path:
    sys.path.insert(0, str(PROJECT))

from relay import main as relay_main  # noqa: E402


def serve(test, server):
    """Runs a test HTTP server until the test ends, and returns its base URL."""
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    test.addCleanup(server.server_close)
    test.addCleanup(server.shutdown)
    return f"http://127.0.0.1:{server.server_address[1]}"


FakeFieldFilter = namedtuple("FakeFieldFilter", "field_path op_string value")


class FakeSnap:
    def __init__(self, data: dict | None, reference=None):
        self._data = dict(data) if data is not None else None
        self.exists = data is not None
        self.reference = reference

    def to_dict(self):
        return dict(self._data) if self._data is not None else None


class FakeQuery:
    _OPS = {">=": operator.ge, "<": operator.lt}

    def __init__(self, entries: list[tuple[str, dict, "FakeDocRef"]]):
        self._entries = entries

    def where(self, *, filter):
        assert filter.field_path == "__name__", f"Firestore Enterprise queries must use primary key __name__, got {filter.field_path}"
        assert isinstance(filter.value, FakeDocRef), f"__name__ filter value must be a DocumentReference, got {type(filter.value)}"
        op = self._OPS[filter.op_string]
        return FakeQuery([e for e in self._entries if op(e[0], filter.value._path)])

    def order_by(self, field: str, direction: str = "ASCENDING"):
        assert field == "__name__", f"Firestore Enterprise order_by must use __name__, got {field}"
        return FakeQuery(sorted(self._entries, key=lambda e: e[0], reverse=direction == "DESCENDING"))

    def limit(self, count: int):
        return FakeQuery(self._entries[:count])

    def stream(self):
        return [FakeSnap(data, reference=ref) for _, data, ref in self._entries]


class FakeDocRef:
    def __init__(self, store: dict, path: str):
        self._store, self._path = store, path

    def get(self, transaction=None):
        return FakeSnap(self._store.get(self._path), reference=self)

    def set(self, data: dict):
        self._store[self._path] = dict(data)

    def delete(self):
        self._store.pop(self._path, None)

    def collection(self, name: str):
        return FakeColRef(self._store, f"{self._path}/{name}")


class FakeColRef:
    def __init__(self, store: dict, prefix: str):
        self._store, self._prefix = store, prefix

    def document(self, doc_id: str):
        return FakeDocRef(self._store, f"{self._prefix}/{doc_id}")

    def where(self, **kwargs):
        head = self._prefix + "/"
        entries = [(k, v, FakeDocRef(self._store, k)) for k, v in self._store.items()
                   if k.startswith(head) and "/" not in k[len(head):]]
        return FakeQuery(entries).where(**kwargs)


class FakeWriteBatch(list):
    delete = list.append

    def commit(self):
        for ref in self:
            ref.delete()


class FakeFirestoreClient:
    def __init__(self, database=None):
        self.docs: dict[str, dict] = {}
        self._lock = threading.Lock()
        self.tx_count = 0

    def collection(self, name: str):
        return FakeColRef(self.docs, name)

    def transaction(self):
        self.tx_count += 1
        return self

    def set(self, ref: FakeDocRef, data: dict):
        ref.set(data)

    def batch(self):
        return FakeWriteBatch()


class FakeFirestoreModule:
    Client = FakeFirestoreClient
    FieldFilter = FakeFieldFilter

    @staticmethod
    def transactional(fn):
        def wrapped(tx: FakeFirestoreClient):
            with tx._lock:
                return fn(tx)
        return wrapped


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.now = 1_770_000_000.0
        self.store = relay_main.MemoryStore(clock=lambda: self.now)
        self.base = serve(self, relay_main.create_server(store=self.store))

    def req(self, path: str, method: str = "GET", body: bytes | None = None, token: str | None = None,
            headers: dict | None = None, base: str | None = None) -> tuple[int, str]:
        hdrs = dict(headers or {})
        if token is not None:
            hdrs["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(f"{base or self.base}{path}", data=body, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.read().decode("utf-8")
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read().decode("utf-8")

    def claim(self, tok: str, base: str | None = None, bearer: str | None = None, **extra) -> int:
        return self.req("/_claim", "POST", json.dumps({"token": tok, **extra}).encode(), token=bearer, base=base)[0]

    def claim_new(self, base: str | None = None) -> str:
        tok = secrets.token_urlsafe(24)
        self.assertEqual(self.claim(tok, base=base), 200)
        return tok

    def messages(self, path: str, tok: str) -> list[str]:
        code, body = self.req(path, token=tok)
        self.assertEqual(code, 200)
        return [json.loads(line)["message"] for line in body.splitlines()]

    def test_health_requires_no_token_before_and_after_claim(self):
        self.assertEqual(self.req("/_health"), (200, "ok\n"))
        self.claim_new()
        self.assertEqual(self.req("/_health"), (200, "ok\n"))
        self.assertEqual(self.req("/_health", token="wrong-token-123"), (200, "ok\n"))

    def test_unclaimed_rejects_traffic_and_first_claim_cannot_be_rotated(self):
        # Before claiming, every read or write gets 403 regardless of Authorization header.
        self.assertEqual(self.req("/topic1/json?poll=1&since=all")[0], 403)
        self.assertEqual(self.req("/topic1/json?poll=1&since=all", token="some-token-123")[0], 403)
        self.assertEqual(self.req("/topic1", "POST", b"hello", token="some-token-123")[0], 403)

        # Invalid claim payloads are rejected with 400 and leave the relay unclaimed.
        for bad in (b"not-json", b"[]", b"{}", b'{"token":"short"}', b'{"token":"bad token with spaces"}'):
            self.assertEqual(self.req("/_claim", "POST", bad)[0], 400)
        self.assertEqual(self.req("/topic1/json?poll=1&since=all", token="some-token-123")[0], 403)

        # Concurrent first-claim race: 10 threads try to claim simultaneously; exactly 1 wins (200), 9 get 409.
        tokens = [f"candidate-token-{i:02d}-{secrets.token_hex(4)}" for i in range(10)]
        barrier = threading.Barrier(10)
        with ThreadPoolExecutor(10) as pool:
            results = list(pool.map(lambda c: (barrier.wait(), self.claim(c))[1], tokens))
        self.assertEqual(sorted(results), [200] + [409] * 9)
        tok1 = tokens[results.index(200)]

        # Once claimed, any repeat /_claim is rejected with 409, even with the active member Bearer token.
        tok2 = secrets.token_urlsafe(24)
        self.assertEqual(self.claim(tok2), 409)
        self.assertEqual(self.claim(tok2, bearer="wrong-old-token"), 409)
        self.assertEqual(self.claim(tok2, bearer=tok1), 409)
        self.assertEqual(self.req("/topic1", "POST", b"still-valid", token=tok1)[0], 200)
        self.assertEqual(self.req("/topic1/json?poll=1&since=all", token=tok2)[0], 401)

    def test_claim_secret_required_and_fail_closed_on_cloud_run(self):
        base = serve(self, relay_main.create_server(store=relay_main.MemoryStore(), claim_secret="deploy-secret-99"))
        tok = secrets.token_urlsafe(24)
        for bad in ({}, {"claim": "wrong"}, {"claim": 123}):
            self.assertEqual(self.claim(tok, base=base, **bad), 401)
        self.assertEqual(self.req("/t1/json?poll=1&since=all", token=tok, base=base)[0], 403)

        self.assertEqual(self.claim(tok, base=base, claim="deploy-secret-99"), 200)
        self.assertEqual(self.claim(tok, base=base, claim="deploy-secret-99"), 409)
        # Once claimed, /_claim always returns 409 without leaking whether a guessed claim secret matched.
        self.assertEqual(self.claim(tok, base=base, claim="wrong"), 409)
        self.assertEqual(self.claim(tok, base=base), 409)
        self.assertEqual(self.req("/t1", "POST", b"ok", token=tok, base=base)[0], 200)

        # Cloud Run (require_claim_secret=True) fails closed when CLAIM_SECRET is empty.
        closed = serve(self, relay_main.create_server(store=relay_main.MemoryStore(), claim_secret="", require_claim_secret=True))
        self.assertEqual(self.claim(tok, base=closed), 503)
        self.assertEqual(self.req("/t1/json?poll=1&since=all", token=tok, base=closed)[0], 403)

    def test_publish_and_poll_multi_topic_ndjson_and_since_modes(self):
        tok = self.claim_new()

        self.assertEqual(self.req("/t1", "POST", b"x")[0], 401)
        self.assertEqual(self.req("/t1", "POST", b"x", token="wrong-token-000")[0], 401)
        self.assertEqual(self.req("/t1", "POST", b"x", headers={"Authorization": f"Basic {tok}"})[0], 401)

        self.now = 1_770_000_100.0
        c1, b1 = self.req("/t1", "POST", b'{"use":[[0,"gemini",1,100,0,10]]}', token=tok)
        self.assertEqual(c1, 200)
        m1 = json.loads(b1)
        self.assertEqual((m1["event"], m1["topic"], m1["time"]), ("message", "t1", 1_770_000_100))
        self.assertTrue(m1["id"])

        self.req("/t1-pause", "POST", b'{"gemini":{"until":1900000000}}', token=tok)
        self.req("/t1-pause", "POST", b"{}", token=tok)  # Same unix second.

        self.now = 1_770_003_700.0  # +1 hour
        self.req("/t2", "POST", b"msg-t2", token=tok)
        self.req("/t3", "POST", b"msg-t3", token=tok)
        self.now = 1_770_007_300.0  # +2 hours
        self.req("/t1", "POST", b"msg-t1-later", token=tok)

        code, body = self.req("/t1,t2,t1/json?poll=1&since=12h", token=tok)
        self.assertEqual(code, 200)
        self.assertEqual([(r["topic"], r["message"]) for r in map(json.loads, body.splitlines())], [
            ("t1", '{"use":[[0,"gemini",1,100,0,10]]}'), ("t2", "msg-t2"), ("t1", "msg-t1-later"),
        ])
        self.assertEqual(self.messages("/t1,t2/json?poll=1&since=1770003700", tok), ["msg-t2", "msg-t1-later"])
        self.now = 1_770_007_301.0
        self.assertEqual(self.messages("/t1,t2/json?poll=1&since=1h", tok), ["msg-t1-later"])
        self.assertEqual(self.messages("/t1-pause/json?poll=1&since=latest", tok), ["{}"])

    def test_twenty_four_hour_retention_cutoff(self):
        tok = self.claim_new()
        self.now = 1_770_000_000.0
        self.req("/t1", "POST", b"expired-soon", token=tok)
        self.now += 12 * 3600
        self.req("/t1", "POST", b"still-fresh", token=tok)
        self.now += 12 * 3600 - 1  # 24h - 1s after first message: still readable.
        self.assertEqual(self.messages("/t1/json?poll=1&since=all", tok), ["expired-soon", "still-fresh"])
        self.assertEqual(self.messages("/t1/json?poll=1&since=24h", tok), ["expired-soon", "still-fresh"])

        self.now += 6  # 24h + 5s after first message: expired.
        for query in ("since=all", "since=48h", "since=24h", "since=0", "since=latest"):
            self.assertEqual(self.messages(f"/t1/json?poll=1&{query}", tok), ["still-fresh"])

    def test_topic_validation_body_size_limits_and_poll_validation(self):
        tok = self.claim_new()

        for bad_path in ("/_health", "/__name__", "/__reserved__", "/bad..dot", "/" + "a" * 65, "/bad$char"):
            self.assertEqual(self.req(bad_path, "POST", b"x", token=tok)[0], 400, bad_path)
        self.assertEqual(self.req("/nested/path", "POST", b"x", token=tok)[0], 404)

        many = ",".join(f"t{i}" for i in range(31))
        self.assertEqual(self.req(f"/{many}/json?poll=1&since=all", token=tok)[0], 400)
        for query in ("/_health/json?poll=1&since=all", "/_claim/json?poll=1&since=all", "/__name__/json?poll=1&since=all",
                      "/t1/json?poll=0&since=all", "/t1/json?poll=1&since=bogus", "/t1/json?poll=1&since=9999999999",
                      "/t1/json?poll=1&since=99999999999", "/t1/json?poll=1&since=1234567890123", "/t1/json?poll=1&since=1000000h"):
            self.assertEqual(self.req(query, token=tok)[0], 400, query)

        self.assertEqual(self.req("/t1", "POST", b"a" * 32768, token=tok)[0], 200)
        self.assertEqual(self.req("/t1", "POST", b"a" * 32769, token=tok)[0], 413)
        underscore_topic = "_" + "A" * 31
        self.assertEqual(self.req(f"/{underscore_topic}", "POST", b"ok", token=tok)[0], 200)
        self.assertEqual(self.req(f"/{underscore_topic}/json?poll=1&since=latest", token=tok)[0], 200)

        # Truncated POST body (Content-Length: 20, closes after 4 bytes) returns 400 and is not stored.
        host, port = "127.0.0.1", int(self.base.rsplit(":", 1)[1])
        for raw_req in (
            f"POST /t-trunc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nContent-Length: 20\r\n\r\nhalf".encode(),
            f"POST /t-trunc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nContent-Length: +2\r\n\r\nhi".encode(),
            f"POST /t-trunc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nContent-Length: \xd9\xa2\r\n\r\nhi".encode("latin1", errors="ignore"),
            f"POST /t-trunc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\nhi".encode(),
            f"POST /t-trunc HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {tok}\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\nhi".encode(),
        ):
            with socket.create_connection((host, port), timeout=5) as sock:
                sock.sendall(raw_req)
                sock.shutdown(socket.SHUT_WR)
                raw_resp = sock.recv(4096).decode("utf-8", errors="ignore")
            self.assertIn("400", raw_resp)
        self.assertEqual(self.messages("/t-trunc/json?poll=1&since=all", tok), [])

    def test_server_side_rate_limit_and_sanitized_storage_errors(self):
        store = relay_main.MemoryStore(clock=lambda: self.now, max_posts_per_topic_day=2)
        base = serve(self, relay_main.create_server(store=store))
        tok = self.claim_new(base)
        self.assertEqual(self.req("/t1", "POST", b"one", token=tok, base=base)[0], 200)
        self.assertEqual(self.req("/t1", "POST", b"two", token=tok, base=base)[0], 200)
        self.assertEqual(self.req("/t1", "POST", b"three", token=tok, base=base)[0], 429)
        self.assertEqual(self.req("/t2", "POST", b"other-topic", token=tok, base=base)[0], 200)
        self.now += 86400
        self.assertEqual(self.req("/t1", "POST", b"next-day", token=tok, base=base)[0], 200)

        # Storage failure returns 503 JSON and never leaks secret topic name into stderr.
        secret_topic = "secret_user_topic_xyz987"
        store.poll = lambda *_a, **_kw: (_ for _ in ()).throw(
            RuntimeError(f"Firestore 429 at projects/p/databases/db/documents/topics/{secret_topic}/messages/1"))
        err_buf = io.StringIO()
        with redirect_stderr(err_buf):
            code, body = self.req(f"/{secret_topic}/json?poll=1&since=all", token=tok, base=base)
        self.assertEqual((code, json.loads(body)), (503, {"error": "storage_unavailable"}))
        self.assertIn("RuntimeError", err_buf.getvalue())
        self.assertNotIn(secret_topic, err_buf.getvalue())

    def test_firestore_store_primary_key_queries_and_opportunistic_cleanup(self):
        fs_store = relay_main.FirestoreStore(
            FakeFirestoreModule, prefix="smoke_", clock=lambda: self.now, cleanup_interval=0.0, cleanup_batch=2,
        )
        reads = []
        config = fs_store._config
        fs_store._config = lambda: reads.append(1) or config()

        h1, h2 = relay_main.sha256_hex("token-one-12345"), relay_main.sha256_hex("token-two-67890")
        # A placeholder relay/config doc without token_sha256 is still unclaimed and can be claimed cleanly.
        fs_store._client.docs["smoke_relay/config"] = {"note": "placeholder"}
        self.assertEqual(fs_store.verify_token(h1), "unclaimed")
        self.assertTrue(fs_store.claim(h1))
        tx_after_claim = fs_store._client.tx_count
        self.assertFalse(fs_store.claim(h2))
        self.assertEqual(fs_store._client.tx_count, tx_after_claim)
        self.assertEqual(fs_store.verify_token(h1), "ok")
        # Another instance whose cached _hash is still None warms _hash immediately if claim() sees Firestore already claimed.
        peer_store = relay_main.FirestoreStore(FakeFirestoreModule, prefix="smoke_", clock=lambda: self.now)
        peer_store._client = fs_store._client
        peer_store._hash, peer_store._hash_at = None, relay_main.time.monotonic()
        self.assertFalse(peer_store.claim(h2))
        self.assertEqual(peer_store.verify_token(h1), "ok")
        reads.clear()
        for _ in range(20):
            self.assertEqual(fs_store.verify_token(h2), "unauthorized")
        self.assertEqual(reads, [])

        m1 = fs_store.publish("sam", "old-1")
        m2 = fs_store.publish("sam", "old-2")
        m3 = fs_store.publish("sam", "old-3")
        self.assertEqual(fs_store._client.docs[f"smoke_topics/sam/messages/{m2['id']}"]["expire_at"].tzinfo, datetime.timezone.utc)
        self.assertEqual([m["message"] for m in fs_store.poll(["sam"], 0)], ["old-1", "old-2", "old-3"])
        self.assertEqual([m["message"] for m in fs_store.poll(["sam"], None)], ["old-3"])

        self.now += 12 * 3600 + 5  # Still within 24h retention: old messages remain readable.
        self.assertEqual([m["message"] for m in fs_store.poll(["sam"], 0)], ["old-1", "old-2", "old-3"])

        self.now += 12 * 3600  # Now 24h + 5s after old-1..old-3: expired and swept in batches of 2.
        m4 = fs_store.publish("sam", "fresh-4")
        self.assertEqual([m["message"] for m in fs_store.poll(["sam"], 0)], ["fresh-4"])
        self.assertEqual([m["message"] for m in fs_store.poll(["sam"], None)], ["fresh-4"])
        remaining_ids = [k.rsplit("/", 1)[1] for k in fs_store._client.docs if k.startswith("smoke_topics/sam/messages/")]
        self.assertEqual(remaining_ids, [m4["id"]], (m1["id"], m3["id"]))

    def test_deploy_sh_lossless_redeploy_preserves_claim_secret(self):
        bash_bin = shutil.which("bash") or (r"C:\Program Files\Git\bin\bash.exe" if os.name == "nt" and Path(r"C:\Program Files\Git\bin\bash.exe").exists() else None)
        if not bash_bin:
            self.skipTest("bash is not installed")
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            deploy_sh = tmp_path / "deploy.sh"
            deploy_sh.write_text((PROJECT / "relay/deploy.sh").read_text(encoding="utf-8"), encoding="utf-8", newline="\n")
            deploy_sh.chmod(0o755)
            fake_bin, gcloud_log, state_file = tmp_path / "bin", tmp_path / "gcloud.log", tmp_path / "deployed"
            fake_bin.mkdir()
            (fake_bin / "gcloud").write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"$*\" >> {json.dumps(gcloud_log.as_posix())}\n"
                "case \"$*\" in\n"
                "  'config get project --quiet') echo 'demo-proj' ;;\n"
                "  'alpha run --help') exit 0 ;;\n"
                "  'resource-manager tags bindings list'*'managedBy/GCP-SaaS'*) echo 'google/system:managedBy/GCP-SaaS' ;;\n"
                "  'resource-manager tags bindings list'*'preferred-region'*) echo 'p/gcp-preferred-region/us-east1' ;;\n"
                "  'firestore databases describe'*) echo 'NOT_FOUND: database does not exist' >&2; exit 1 ;;\n"
                "  'run services describe'*)\n"
                "    [ -z \"${SIMULATE_RUN_ERR:-}\" ] || { echo 'PERMISSION_DENIED: auth failed' >&2; exit 1; }\n"
                f"    [ -f {json.dumps(state_file.as_posix())} ] && echo 'https://family-relay.run.app' || {{ echo 'Cannot find service' >&2; exit 1; }} ;;\n"
                f"  'alpha run deploy'*) touch {json.dumps(state_file.as_posix())} ;;\n"
                "esac\n", encoding="utf-8", newline="\n")
            (fake_bin / "gcloud").chmod(0o755)
            (fake_bin / "python3").write_text(
                f"#!/usr/bin/env bash\n[ \"${{1:-}} ${{2:-}}\" = '-m pip' ] && {{ mkdir -p vendor; exit 0; }}\nexec {json.dumps(Path(sys.executable).as_posix())} \"$@\"\n",
                encoding="utf-8", newline="\n")
            (fake_bin / "python3").chmod(0o755)
            base_env = {k: v for k, v in os.environ.items() if k != "CLAIM_SECRET"}
            base_env["PATH"] = os.pathsep.join([str(fake_bin), str(Path(bash_bin).parent), base_env.get("PATH", "")])

            def run_deploy(**extra):
                gcloud_log.write_text("", encoding="utf-8")
                res = subprocess.run([bash_bin, deploy_sh.as_posix()], env={**base_env, **extra}, capture_output=True, text=True)
                return res, gcloud_log.read_text(encoding="utf-8")

            first, log1 = run_deploy()
            self.assertEqual(first.returncode, 0, first.stderr)
            self.assertIn("Deployed unclaimed relay at: https://family-relay.run.app", first.stdout)
            self.assertIn("https://family-relay.run.app#", first.stdout)
            self.assertNotIn("--enable-realtime-updates", log1)
            self.assertNotIn("ttls update", log1)
            self.assertIn("CLAIM_SECRET=", log1)

            second, log2 = run_deploy()
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertIn("Updated existing relay at: https://family-relay.run.app", second.stdout)
            self.assertNotIn("Deployed unclaimed relay", second.stdout)
            self.assertNotIn("CLAIM_SECRET=", log2)

            third, log3 = run_deploy(SIMULATE_RUN_ERR="1")
            self.assertNotEqual(third.returncode, 0)
            self.assertIn("PERMISSION_DENIED", third.stderr)
            self.assertNotIn("alpha run deploy", log3)

            fourth, log4 = run_deploy(CLAIM_SECRET="bad,secret")
            self.assertNotEqual(fourth.returncode, 0)
            self.assertIn("must not contain commas", fourth.stderr)
            self.assertNotIn("alpha run deploy", log4)


if __name__ == "__main__":
    unittest.main()
