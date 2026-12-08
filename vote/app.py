import logging
import os
import secrets
import socket

from flask import Flask, make_response, render_template, request
from redis import Redis
from redis.exceptions import RedisError


def create_app(redis_client=None):
    app = Flask(__name__)
    app.logger.setLevel(logging.INFO)
    client = redis_client if redis_client is not None else Redis(
        host=os.getenv("REDIS_HOST", "redis"),
        port=int(os.getenv("REDIS_PORT", "6379")),
        db=int(os.getenv("REDIS_DB", "0")),
        username=os.getenv("REDIS_USER") or None,
        password=os.getenv("REDIS_PASSWORD") or None,
        socket_connect_timeout=2,
        socket_timeout=2,
    )
    stream = os.getenv("VOTE_STREAM", "votes")

    @app.get("/healthz")
    def health():
        return {"status": "ok"}

    @app.get("/readyz")
    def ready():
        try:
            client.ping()
            return {"status": "ready"}
        except RedisError:
            return {"status": "unavailable"}, 503

    @app.route("/", methods=["GET", "POST"])
    def hello():
        voter_id = request.cookies.get("voter_id")
        if not voter_id or len(voter_id) > 255:
            voter_id = secrets.token_hex(16)
        vote = None
        if request.method == "POST":
            vote = request.form.get("vote")
            if vote not in ("a", "b"):
                return {"error": "vote must be a or b"}, 400
            try:
                client.xadd(stream, {"voter_id": voter_id, "vote": vote})
            except RedisError:
                app.logger.warning("Unable to queue vote")
                return {"error": "Voting temporarily unavailable"}, 503
        response = make_response(render_template(
            "index.html",
            option_a=os.getenv("OPTION_A", "Male"),
            option_b=os.getenv("OPTION_B", "Female"),
            hostname=socket.gethostname(),
            vote=vote,
        ))
        response.set_cookie(
            "voter_id", voter_id, httponly=True, samesite="Lax",
            secure=os.getenv("COOKIE_SECURE", "false").lower() == "true",
        )
        return response

    return app


app = create_app()

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.getenv("PORT", "8080")))
