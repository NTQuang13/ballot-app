from unittest.mock import Mock
import socket

import pytest
from redis.exceptions import ConnectionError

from app import create_app


@pytest.fixture()
def service():
    redis = Mock()
    app = create_app(redis)
    app.config["TESTING"] = True
    return app.test_client(), redis


def test_vote_then_change_uses_same_voter(service):
    client, redis = service
    first = client.post("/", data={"vote": "a"})
    assert first.status_code == 200
    first_fields = redis.xadd.call_args.args[1]
    second = client.post("/", data={"vote": "b"})
    assert second.status_code == 200
    assert redis.xadd.call_args.args[1] == {"voter_id": first_fields["voter_id"], "vote": "b"}
    assert len(first_fields["voter_id"]) == 32
    assert "HttpOnly" in first.headers["Set-Cookie"]
    assert socket.gethostname().encode() in first.data


@pytest.mark.parametrize("value", [None, "", "c", "a' OR 1=1"])
def test_invalid_vote_is_not_queued(service, value):
    client, redis = service
    assert client.post("/", data={} if value is None else {"vote": value}).status_code == 400
    redis.xadd.assert_not_called()


def test_dependency_failure_does_not_fail_liveness(service):
    client, redis = service
    redis.ping.side_effect = ConnectionError()
    redis.xadd.side_effect = ConnectionError()
    assert client.get("/healthz").status_code == 200
    assert client.get("/readyz").status_code == 503
    assert client.post("/", data={"vote": "a"}).status_code == 503
    redis.ping.side_effect = None
    assert client.get("/readyz").status_code == 200


def test_labels_and_secure_cookie(service, monkeypatch):
    client, _ = service
    monkeypatch.setenv("OPTION_A", "Cats")
    monkeypatch.setenv("OPTION_B", "Dogs")
    monkeypatch.setenv("COOKIE_SECURE", "true")
    response = client.get("/")
    assert b"Cats" in response.data and b"Dogs" in response.data
    assert "Secure" in response.headers["Set-Cookie"]
