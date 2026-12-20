from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import DbSession, get_current_user
from app.core.config import get_settings
from app.core.rate_limit import enforce_rate_limit
from app.core.security import (
    create_access_token,
    hash_password,
    verify_password,
    verify_unknown_user_password,
)
from app.models.user import User
from app.schemas.user import RegistrationResult, Token, UserCreate, UserRead

router = APIRouter(prefix="/auth", tags=["authentication"])


@router.post("/register", response_model=RegistrationResult, status_code=status.HTTP_202_ACCEPTED)
def register_user(
    user_in: UserCreate, request: Request, db: DbSession
) -> RegistrationResult:
    settings = get_settings()
    if not settings.registration_enabled:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Public registration is currently disabled",
        )
    enforce_rate_limit(
        db,
        request,
        action="registration",
        limit=settings.auth_registration_rate_limit,
        window_seconds=settings.auth_registration_rate_window_seconds,
        trusted_proxy_cidrs=settings.trusted_proxy_cidrs,
        hmac_key=settings.effective_rate_limit_hmac_key,
    )
    normalized_email = str(user_in.email).strip().lower()
    username = user_in.username.strip()
    user = User(
        username=username,
        email=normalized_email,
        hashed_password=hash_password(user_in.password),
    )
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
    else:
        db.refresh(user)
    return RegistrationResult(
        detail="If registration was available for these details, you can now try to sign in."
    )


@router.post("/token", response_model=Token)
def login_for_access_token(
    form_data: Annotated[OAuth2PasswordRequestForm, Depends()],
    request: Request,
    db: DbSession,
) -> Token:
    settings = get_settings()
    enforce_rate_limit(
        db,
        request,
        action="login",
        limit=settings.auth_login_rate_limit,
        window_seconds=settings.auth_login_rate_window_seconds,
        trusted_proxy_cidrs=settings.trusted_proxy_cidrs,
        hmac_key=settings.effective_rate_limit_hmac_key,
    )
    identity = form_data.username.strip()
    user = db.scalar(
        select(User).where(
            or_(User.username == identity, User.email == identity.lower())
        )
    )
    if user is None:
        verify_unknown_user_password(form_data.password)
        password_valid = False
    else:
        password_valid = verify_password(form_data.password, user.hashed_password)
    if user is None or not user.is_active or not password_valid:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username/email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return Token(access_token=create_access_token(str(user.id)))


@router.get("/me", response_model=UserRead)
def read_current_user(current_user: Annotated[User, Depends(get_current_user)]) -> User:
    return current_user
