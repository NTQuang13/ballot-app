"""Real-container smoke test: HTTP -> Redis Streams -> worker -> DB -> Socket.IO."""
import http.cookiejar
import json
import time
import urllib.error
import urllib.parse
import urllib.request

import psycopg
from redis import Redis
from websocket import create_connection


def eventually(check, timeout=90):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = check()
            if value:
                return value
        except Exception as exc:
            last_error = exc
        time.sleep(0.5)
    raise AssertionError(f"Condition timed out; last error: {last_error}")


def status(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as response:
            return response.status
    except urllib.error.HTTPError as error:
        return error.code


def counts():
    with psycopg.connect(connect_timeout=3) as conn:
        return dict(conn.execute("SELECT vote, count(*) FROM votes GROUP BY vote").fetchall())


def socket_scores(expected):
    ws = create_connection("ws://result:8080/socket.io/?EIO=4&transport=websocket", timeout=5)
    try:
        assert ws.recv().startswith("0")
        ws.send("40")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            packet = ws.recv()
            if packet == "2":
                ws.send("3")
            elif packet.startswith("42"):
                event, payload = json.loads(packet[2:])
                if event == "scores" and json.loads(payload) == expected:
                    return True
        return False
    finally:
        ws.close()


for service in ("vote", "result", "worker"):
    eventually(lambda: status(f"http://{service}:8080/readyz") == 200)

client = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def cast(vote):
    request = urllib.request.Request("http://vote:8080/", data=urllib.parse.urlencode({"vote": vote}).encode())
    with client.open(request, timeout=5) as response:
        assert response.status == 200


before = counts()
cast("a")
eventually(lambda: counts().get("a", 0) == before.get("a", 0) + 1)
cast("b")
eventually(lambda: counts().get("b", 0) == before.get("b", 0) + 1 and counts().get("a", 0) == before.get("a", 0))
assert sum(counts().values()) == sum(before.values()) + 1
redis = Redis(host="redis", decode_responses=True)
# A pending message owned by a dead worker must be reclaimed after CLAIM_IDLE_MS.
redis.eval("""
redis.call('XADD', KEYS[1], '*', 'voter_id', 'recovery-test', 'vote', 'a')
return redis.call('XREADGROUP', 'GROUP', 'vote-workers', 'dead-test-worker', 'COUNT', 1, 'STREAMS', KEYS[1], '>')
""", 1, "votes")
eventually(lambda: redis.xpending("votes", "vote-workers")["pending"] == 0)
with psycopg.connect() as conn:
    assert conn.execute("SELECT vote FROM votes WHERE id='recovery-test'").fetchone() == ("a",)

# Replay an older message after a newer vote: it must not revert the latest choice.
redis.eval("""
redis.call('XADD', KEYS[1], '*', 'voter_id', 'ordering-test', 'vote', 'a')
return redis.call('XREADGROUP', 'GROUP', 'vote-workers', 'dead-ordering-worker', 'COUNT', 1, 'STREAMS', KEYS[1], '>')
""", 1, "votes")
redis.xadd("votes", {"voter_id": "ordering-test", "vote": "b"})
eventually(lambda: redis.xlen("votes") == 0)
with psycopg.connect() as conn:
    assert conn.execute("SELECT vote FROM votes WHERE id='ordering-test'").fetchone() == ("b",)

expected = {"a": 0, "b": 0} | counts()
assert socket_scores(expected)
print("PASS: HTTP vote, same-cookie update, DB persistence, pending recovery, ordering and live Socket.IO results")
