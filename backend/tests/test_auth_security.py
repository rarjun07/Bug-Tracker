from datetime import UTC, datetime, timedelta

import jwt
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy.exc import OperationalError
from sqlalchemy import select
from starlette.requests import Request

from app.core.config import Settings, get_settings
from app.core import rate_limit
from app.core.security import get_jwt_secret_key
from app.models.auth_rate_limit import AuthRateLimitBucket
from app.models.user import User
from app.main import app


def configure(monkeypatch: pytest.MonkeyPatch, **values: str) -> None:
    for name, value in values.items():
        monkeypatch.setenv(name, value)
    get_settings.cache_clear()


def register(client: TestClient, username: str, email: str):
    return client.post(
        "/auth/register",
        json={"username": username, "email": email, "password": "secure-password-123"},
    )


def test_login_limit_returns_429_and_retry_after(client: TestClient, monkeypatch) -> None:
    assert register(client, "member", "member@example.com").status_code == 202
    configure(
        monkeypatch,
        AUTH_LOGIN_RATE_LIMIT="2",
        AUTH_LOGIN_RATE_WINDOW_SECONDS="3600",
    )

    wrong_password = client.post(
        "/auth/token", data={"username": "member", "password": "wrong-password"}
    )
    valid_login = client.post(
        "/auth/token", data={"username": "member", "password": "secure-password-123"}
    )
    limited = client.post(
        "/auth/token", data={"username": "member", "password": "secure-password-123"}
    )

    assert wrong_password.status_code == 401
    assert valid_login.status_code == 200
    assert limited.status_code == 429
    assert 1 <= int(limited.headers["retry-after"]) <= 3600
    assert "member@example.com" not in limited.text


def test_registration_limit_and_independent_client_ips(
    client: TestClient, client_for_ip, monkeypatch
) -> None:
    configure(
        monkeypatch,
        AUTH_REGISTRATION_RATE_LIMIT="1",
        AUTH_REGISTRATION_RATE_WINDOW_SECONDS="3600",
    )
    with client_for_ip("198.51.100.10") as first_ip:
        assert register(first_ip, "first", "first@example.com").status_code == 202
        limited = register(first_ip, "second", "second@example.com")
    with client_for_ip("198.51.100.11") as second_ip:
        independent = register(second_ip, "third", "third@example.com")

    assert limited.status_code == 429
    assert "retry-after" in limited.headers
    assert independent.status_code == 202


def test_untrusted_forwarded_headers_do_not_change_client_bucket(
    client: TestClient, monkeypatch
) -> None:
    configure(
        monkeypatch,
        AUTH_REGISTRATION_RATE_LIMIT="1",
        AUTH_REGISTRATION_RATE_WINDOW_SECONDS="3600",
        TRUSTED_PROXY_CIDRS="",
    )
    first = client.post(
        "/auth/register",
        json={"username": "first", "email": "first@example.com", "password": "secure-password-123"},
        headers={"X-Forwarded-For": "198.51.100.1"},
    )
    second = client.post(
        "/auth/register",
        json={"username": "second", "email": "second@example.com", "password": "secure-password-123"},
        headers={"X-Forwarded-For": "198.51.100.2"},
    )

    assert first.status_code == 202
    assert second.status_code == 429


def test_trusted_proxy_chain_uses_first_untrusted_address(
    client: TestClient, client_for_ip, monkeypatch
) -> None:
    configure(
        monkeypatch,
        AUTH_REGISTRATION_RATE_LIMIT="1",
        AUTH_REGISTRATION_RATE_WINDOW_SECONDS="3600",
        TRUSTED_PROXY_CIDRS="10.0.0.0/8",
    )
    with client_for_ip("10.0.0.2") as proxy_request:
        first = proxy_request.post(
            "/auth/register",
            json={"username": "first", "email": "first@example.com", "password": "secure-password-123"},
            headers={"X-Forwarded-For": "198.51.100.1, 10.0.0.2"},
        )
    with client_for_ip("10.0.0.2") as proxy_request:
        second = proxy_request.post(
            "/auth/register",
            json={"username": "second", "email": "second@example.com", "password": "secure-password-123"},
            headers={"X-Forwarded-For": "198.51.100.2, 10.0.0.3"},
        )

    assert first.status_code == 202
    assert second.status_code == 202


def test_rate_limit_backend_failure_fails_closed(client: TestClient, monkeypatch) -> None:
    def unavailable(*args, **kwargs):
        raise OperationalError("rate-limit write", {}, Exception("private backend detail"))

    monkeypatch.setattr(rate_limit, "_record_attempt", unavailable)
    response = register(client, "member", "member@example.com")

    assert response.status_code == 503
    assert response.json()["detail"] == "Authentication is temporarily unavailable"
    assert "private backend detail" not in response.text


def test_registration_can_be_disabled_without_disabling_login(
    client: TestClient, monkeypatch
) -> None:
    assert register(client, "member", "member@example.com").status_code == 202
    configure(monkeypatch, REGISTRATION_ENABLED="false")

    disabled = register(client, "another", "another@example.com")
    login = client.post(
        "/auth/token", data={"username": "member", "password": "secure-password-123"}
    )

    assert disabled.status_code == 403
    assert disabled.json()["detail"] == "Public registration is currently disabled"
    assert "another@example.com" not in disabled.text
    assert login.status_code == 200


def test_duplicate_registration_response_does_not_disclose_account_identity(
    client: TestClient,
) -> None:
    assert register(client, "member", "member@example.com").status_code == 202
    response = register(client, "different-name", "member@example.com")
    repeated_username = register(client, "member", "different@example.com")

    assert response.status_code == 202
    assert response.json()["detail"] == "If registration was available for these details, you can now try to sign in."
    assert repeated_username.status_code == response.status_code
    assert repeated_username.json() == response.json()
    assert "member@example.com" not in response.text
    assert "already registered" not in response.text


def test_login_failures_are_identical_for_unknown_wrong_password_and_inactive(
    client: TestClient, db_session
) -> None:
    assert register(client, "inactive", "inactive@example.com").status_code == 202
    assert register(client, "active", "active@example.com").status_code == 202
    inactive_user = db_session.scalar(select(User).where(User.username == "inactive"))
    assert inactive_user is not None
    inactive_user.is_active = False
    db_session.commit()

    unknown = client.post(
        "/auth/token", data={"username": "unknown", "password": "secure-password-123"}
    )
    wrong_password = client.post(
        "/auth/token", data={"username": "active", "password": "incorrect-password"}
    )
    inactive = client.post(
        "/auth/token", data={"username": "inactive", "password": "secure-password-123"}
    )

    assert unknown.status_code == wrong_password.status_code == inactive.status_code == 401
    assert unknown.json() == wrong_password.json() == inactive.json()
    assert unknown.headers["www-authenticate"] == wrong_password.headers["www-authenticate"]
    assert inactive.headers["www-authenticate"] == unknown.headers["www-authenticate"]


def test_rate_limit_bucket_key_is_keyed_stable_and_domain_separated() -> None:
    secret = "test-only-rate-limit-hmac-key-0123456789abcdef"
    key = rate_limit.bucket_key_for("login", "192.0.2.1", 123, secret)

    assert key == rate_limit.bucket_key_for("login", "192.0.2.1", 123, secret)
    assert key != rate_limit.bucket_key_for("registration", "192.0.2.1", 123, secret)
    assert key != rate_limit.bucket_key_for("login", "192.0.2.2", 123, secret)
    assert key != rate_limit.bucket_key_for("login", "192.0.2.1", 124, secret)
    assert key != rate_limit.bucket_key_for("login", "192.0.2.1", 123, secret + "x")
    assert "192.0.2.1" not in key
    assert secret not in key
    with pytest.raises(ValueError):
        rate_limit.bucket_key_for("login", "192.0.2.1", 123, "short")


def test_hmac_key_is_not_disclosed_in_responses_or_logs(
    client: TestClient, monkeypatch, caplog
) -> None:
    secret = "private-test-rate-limit-key-0123456789abcdef"
    configure(
        monkeypatch,
        RATE_LIMIT_HMAC_KEY=secret,
        AUTH_REGISTRATION_RATE_LIMIT="1",
        AUTH_REGISTRATION_RATE_WINDOW_SECONDS="3600",
    )
    first = register(client, "first", "first@example.com")
    limited = register(client, "second", "second@example.com")

    assert first.status_code == 202
    assert limited.status_code == 429
    assert secret not in first.text
    assert secret not in limited.text
    assert secret not in caplog.text


def test_attempts_inside_window_increment_existing_sqlite_bucket(db_session) -> None:
    window_start = datetime(2030, 1, 1, tzinfo=UTC)
    address = "198.51.100.44"
    secret = "deterministic-window-test-hmac-key-0123456789"
    first_count, _ = rate_limit._record_attempt(
        db_session,
        action="login",
        address=address,
        limit=5,
        window_seconds=60,
        hmac_key=secret,
        now=window_start + timedelta(seconds=1),
    )
    second_count, _ = rate_limit._record_attempt(
        db_session,
        action="login",
        address=address,
        limit=5,
        window_seconds=60,
        hmac_key=secret,
        now=window_start + timedelta(seconds=30),
    )

    buckets = db_session.scalars(select(AuthRateLimitBucket)).all()
    expected_key = rate_limit.bucket_key_for(
        "login", address, int(window_start.timestamp()) // 60, secret
    )
    assert (first_count, second_count) == (1, 2)
    assert len(buckets) == 1
    assert buckets[0].bucket_key == expected_key
    assert buckets[0].count == 2
    assert address not in buckets[0].bucket_key
    assert secret not in buckets[0].bucket_key


def test_new_window_uses_new_bucket_and_resets_count(db_session) -> None:
    window_start = datetime(2030, 1, 1, tzinfo=UTC)
    address = "198.51.100.45"
    secret = "deterministic-window-test-hmac-key-0123456789"
    counts = [
        rate_limit._record_attempt(
            db_session,
            action="login",
            address=address,
            limit=5,
            window_seconds=60,
            hmac_key=secret,
            now=instant,
        )[0]
        for instant in (
            window_start + timedelta(seconds=1),
            window_start + timedelta(seconds=59),
            window_start + timedelta(seconds=60),
        )
    ]

    buckets = db_session.scalars(select(AuthRateLimitBucket)).all()
    old_key = rate_limit.bucket_key_for(
        "login", address, int(window_start.timestamp()) // 60, secret
    )
    new_key = rate_limit.bucket_key_for(
        "login", address, int((window_start + timedelta(seconds=60)).timestamp()) // 60, secret
    )
    assert counts == [1, 2, 1]
    assert old_key != new_key
    assert len(buckets) == 1  # the previous bucket expires at this exact boundary
    assert buckets[0].bucket_key == new_key
    assert buckets[0].count == 1


def test_expired_buckets_are_removed_on_rate_limit_attempt(db_session) -> None:
    now = datetime(2030, 1, 1, 12, 1, tzinfo=UTC)
    db_session.add_all(
        [
            AuthRateLimitBucket(
                bucket_key="expired-bucket-test",
                count=9,
                expires_at=now - timedelta(microseconds=1),
            ),
            AuthRateLimitBucket(
                bucket_key="live-bucket-test",
                count=3,
                expires_at=now + timedelta(seconds=1),
            ),
        ]
    )
    db_session.commit()

    rate_limit._record_attempt(
        db_session,
        action="registration",
        address="198.51.100.46",
        limit=5,
        window_seconds=60,
        hmac_key="deterministic-window-test-hmac-key-0123456789",
        now=now,
    )

    remaining_keys = set(db_session.scalars(select(AuthRateLimitBucket.bucket_key)).all())
    assert "expired-bucket-test" not in remaining_keys
    assert "live-bucket-test" in remaining_keys


def test_requests_before_and_at_window_boundary_reset_limit(
    db_session, monkeypatch: pytest.MonkeyPatch
) -> None:
    boundary = datetime(2030, 1, 1, tzinfo=UTC)
    frozen = [boundary - timedelta(microseconds=1)]
    address = "198.51.100.47"
    secret = "deterministic-window-test-hmac-key-0123456789"

    class FrozenClock:
        @classmethod
        def now(cls, _tz=UTC):
            return frozen[0]

        @staticmethod
        def fromtimestamp(timestamp, tz=UTC):
            return datetime.fromtimestamp(timestamp, tz=tz)

    monkeypatch.setattr(rate_limit, "datetime", FrozenClock)
    request = Request(
        {
            "type": "http",
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/auth/token",
            "raw_path": b"/auth/token",
            "query_string": b"",
            "headers": [],
            "client": (address, 50000),
            "server": ("testserver", 80),
            "root_path": "",
        }
    )

    def enforce_at_frozen_time() -> None:
        rate_limit.enforce_rate_limit(
            db_session,
            request,
            action="login",
            limit=1,
            window_seconds=60,
            trusted_proxy_cidrs="",
            hmac_key=secret,
        )

    enforce_at_frozen_time()  # last instant of prior window is allowed
    with pytest.raises(HTTPException) as limited_before_boundary:
        enforce_at_frozen_time()
    assert limited_before_boundary.value.status_code == 429

    frozen[0] = boundary  # exact boundary begins a fresh fixed window
    enforce_at_frozen_time()
    with pytest.raises(HTTPException) as limited_after_boundary:
        enforce_at_frozen_time()
    assert limited_after_boundary.value.status_code == 429


@pytest.mark.parametrize(
    ("field", "minimum", "maximum"),
    [
        ("auth_login_rate_limit", 1, 1000),
        ("auth_registration_rate_limit", 1, 100),
        ("auth_login_rate_window_seconds", 1, 86400),
        ("auth_registration_rate_window_seconds", 1, 604800),
    ],
)
def test_rate_limit_configuration_accepts_minimum_and_maximum(
    field: str, minimum: int, maximum: int
) -> None:
    common = {"_env_file": None, "jwt_secret_key": "test-only-jwt-secret-0123456789abcdef"}
    assert getattr(Settings(**common, **{field: minimum}), field) == minimum
    assert getattr(Settings(**common, **{field: maximum}), field) == maximum


@pytest.mark.parametrize(
    ("field", "invalid"),
    [
        ("auth_login_rate_limit", 0),
        ("auth_login_rate_limit", -1),
        ("auth_login_rate_limit", 1001),
        ("auth_registration_rate_limit", 0),
        ("auth_registration_rate_limit", -1),
        ("auth_registration_rate_limit", 101),
        ("auth_login_rate_window_seconds", 0),
        ("auth_login_rate_window_seconds", -1),
        ("auth_login_rate_window_seconds", 86401),
        ("auth_registration_rate_window_seconds", 0),
        ("auth_registration_rate_window_seconds", -1),
        ("auth_registration_rate_window_seconds", 604801),
        ("auth_login_rate_limit", "many"),
    ],
)
def test_invalid_rate_limit_configuration_is_rejected(field: str, invalid) -> None:
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            jwt_secret_key="test-only-jwt-secret-0123456789abcdef",
            **{field: invalid},
        )


def test_short_hmac_key_is_rejected_and_jwt_fallback_is_supported() -> None:
    with pytest.raises(ValidationError):
        Settings(_env_file=None, jwt_secret_key="", rate_limit_hmac_key="")
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            jwt_secret_key="test-only-jwt-secret-0123456789abcdef",
            rate_limit_hmac_key="too-short",
        )

    settings = Settings(
        _env_file=None,
        jwt_secret_key="test-only-jwt-secret-0123456789abcdef",
        rate_limit_hmac_key="",
    )
    assert settings.effective_rate_limit_hmac_key == "test-only-jwt-secret-0123456789abcdef"


def test_security_headers_and_documentation_csp(client: TestClient, monkeypatch) -> None:
    api_response = client.get("/health")
    handled_error = client.get("/path-that-does-not-exist")
    docs_response = client.get("/docs")

    assert api_response.headers["x-content-type-options"] == "nosniff"
    assert api_response.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert api_response.headers["x-frame-options"] == "DENY"
    assert "default-src 'none'" in api_response.headers["content-security-policy"]
    assert handled_error.status_code == 404
    assert handled_error.headers["x-content-type-options"] == "nosniff"
    assert "content-security-policy" in handled_error.headers
    assert "strict-transport-security" not in api_response.headers
    assert docs_response.status_code == 200
    docs_csp = docs_response.headers["content-security-policy"]
    assert "https://cdn.jsdelivr.net" in docs_csp
    assert "'unsafe-inline'" in docs_csp
    assert "frame-ancestors 'none'" in docs_csp

    configure(monkeypatch, ENABLE_HSTS="true")
    secure_response = client.get("/health")
    assert secure_response.headers["strict-transport-security"] == "max-age=31536000"


def test_unhandled_500_includes_security_headers(client: TestClient) -> None:
    path = "/_test_unhandled_security_error"

    def raise_unhandled_error():
        raise RuntimeError("test-only unhandled error")

    app.add_api_route(path, raise_unhandled_error, methods=["GET"], include_in_schema=False)
    try:
        with TestClient(app, raise_server_exceptions=False) as error_client:
            response = error_client.get(path)
    finally:
        app.router.routes[:] = [
            route for route in app.router.routes if getattr(route, "path", None) != path
        ]

    assert response.status_code == 500
    assert response.json() == {"detail": "Internal Server Error"}
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert response.headers["x-frame-options"] == "DENY"
    assert "default-src 'none'" in response.headers["content-security-policy"]


def test_invalid_trusted_proxy_configuration_is_rejected() -> None:
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            jwt_secret_key="test-only-jwt-secret-0123456789abcdef",
            trusted_proxy_cidrs="not-an-ip-range",
        )


def test_tampered_and_expired_jwts_are_rejected(client: TestClient) -> None:
    assert register(client, "member", "member@example.com").status_code == 202
    token_response = client.post(
        "/auth/token", data={"username": "member", "password": "secure-password-123"}
    )
    token = token_response.json()["access_token"]
    header, payload, signature = token.split(".")
    tampered_signature = ("a" if signature[0] != "a" else "b") + signature[1:]
    tampered_token = f"{header}.{payload}.{tampered_signature}"
    expired_token = jwt.encode(
        {"sub": "1", "exp": datetime.now(UTC) - timedelta(minutes=1)},
        get_jwt_secret_key(),
        algorithm="HS256",
    )

    tampered = client.get("/auth/me", headers={"Authorization": f"Bearer {tampered_token}"})
    expired = client.get("/auth/me", headers={"Authorization": f"Bearer {expired_token}"})

    assert token_response.status_code == 200
    assert tampered.status_code == 401
    assert expired.status_code == 401
