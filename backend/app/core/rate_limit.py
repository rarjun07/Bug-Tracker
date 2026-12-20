from datetime import UTC, datetime
from hashlib import sha256
from hmac import new as hmac_new
from ipaddress import ip_address, ip_network
from math import ceil

from fastapi import HTTPException, Request, status
from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert as postgresql_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.auth_rate_limit import AuthRateLimitBucket


def bucket_key_for(action: str, address: str, window_number: int, hmac_key: str) -> str:
    if len(hmac_key) < 32:
        raise ValueError("Rate-limit HMAC key must contain at least 32 characters")
    key_material = f"{action}:{address}:{window_number}".encode()
    # Domain-separate this purpose so the configured secret is not reused as a
    # raw key for another HMAC use in the application.
    return hmac_new(
        hmac_key.encode(), b"bug-tracker:auth-rate-limit-bucket:v1:" + key_material, sha256
    ).hexdigest()


def client_ip(request: Request, trusted_proxy_cidrs: str = "") -> str:
    """Resolve the client address while ignoring forwarded headers from untrusted peers."""
    peer = request.client.host if request.client else "unknown"
    try:
        peer_address = ip_address(peer)
    except ValueError:
        return peer

    trusted_networks = [
        ip_network(cidr.strip(), strict=False)
        for cidr in trusted_proxy_cidrs.split(",")
        if cidr.strip()
    ]
    if not any(peer_address in network for network in trusted_networks):
        return str(peer_address)

    forwarded = request.headers.get("x-forwarded-for", "")
    if not forwarded:
        return str(peer_address)
    try:
        forwarded_addresses = [ip_address(part.strip()) for part in forwarded.split(",")]
    except ValueError:
        return str(peer_address)

    for address in reversed([*forwarded_addresses, peer_address]):
        if any(address in network for network in trusted_networks):
            continue
        return str(address)
    return str(peer_address)


def _record_attempt(
    db: Session,
    *,
    action: str,
    address: str,
    limit: int,
    window_seconds: int,
    hmac_key: str,
    now: datetime,
) -> tuple[int, datetime]:
    window_number = int(now.timestamp()) // window_seconds
    expires_at = datetime.fromtimestamp((window_number + 1) * window_seconds, tz=UTC)
    bucket_key = bucket_key_for(action, address, window_number, hmac_key)
    table = AuthRateLimitBucket.__table__

    # Purge expired buckets so the shared table stays bounded by recent traffic.
    db.execute(delete(AuthRateLimitBucket).where(AuthRateLimitBucket.expires_at <= now))

    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        insert = postgresql_insert
    elif dialect == "sqlite":
        insert = sqlite_insert
    else:
        raise SQLAlchemyError(f"Unsupported rate-limit database dialect: {dialect}")

    statement = (
        insert(table)
        .values(bucket_key=bucket_key, count=1, expires_at=expires_at)
        .on_conflict_do_update(
            index_elements=[table.c.bucket_key],
            set_={"count": table.c.count + 1},
        )
        .returning(table.c.count)
    )
    count = db.scalar(statement)
    if count is None:
        raise SQLAlchemyError("Rate-limit counter update returned no result")
    db.commit()
    return count, expires_at


def enforce_rate_limit(
    db: Session,
    request: Request,
    *,
    action: str,
    limit: int,
    window_seconds: int,
    trusted_proxy_cidrs: str,
    hmac_key: str,
) -> None:
    address = client_ip(request, trusted_proxy_cidrs)
    now = datetime.now(UTC)
    try:
        count, expires_at = _record_attempt(
            db,
            action=action,
            address=address,
            limit=limit,
            window_seconds=window_seconds,
            hmac_key=hmac_key,
            now=now,
        )
    except SQLAlchemyError:
        db.rollback()
        # Fail closed: an unavailable shared limiter must not disable protection.
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Authentication is temporarily unavailable",
        ) from None

    if count > limit:
        retry_after = max(1, ceil((expires_at - now).total_seconds()))
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many authentication attempts. Try again later.",
            headers={"Retry-After": str(retry_after)},
        )
