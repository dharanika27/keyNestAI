import hashlib
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Body, Cookie, Depends, HTTPException, Request, Response
from fastapi.security import OAuth2PasswordRequestForm
from fastapi_users import schemas
from fastapi_users.exceptions import UserAlreadyExists
from pydantic import BaseModel, ConfigDict, EmailStr, Field, SecretStr
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth import (
    UserManager,
    current_active_user,
    get_jwt_strategy,
    get_user_manager,
)
from app.config import get_settings
from app.db import get_db
from app.models import RefreshToken, User
from app.rate_limit import limiter

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])
settings = get_settings()
REFRESH_COOKIE_NAME = "keynest_refresh"
REFRESH_COOKIE_PATH = "/api/v1/auth/refresh"


class AuthRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RegisterRequest(AuthRequest):
    email: EmailStr
    password: SecretStr = Field(min_length=12, max_length=256)


class LoginRequest(AuthRequest):
    email: EmailStr
    password: SecretStr = Field(min_length=1, max_length=256)


class EmptyRequest(AuthRequest):
    pass


class UserResponse(BaseModel):
    id: uuid.UUID
    email: EmailStr


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class CurrentUserResponse(UserResponse):
    pass


def _hash_refresh_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _new_refresh_token(user_id: uuid.UUID) -> tuple[str, RefreshToken]:
    raw_token = secrets.token_urlsafe(64)
    issued_at = datetime.now(UTC)
    row = RefreshToken(
        id=uuid.uuid4(),
        user_id=user_id,
        token_hash=_hash_refresh_token(raw_token),
        issued_at=issued_at,
        expires_at=issued_at + timedelta(days=settings.refresh_token_lifetime_days),
    )
    return raw_token, row


def _set_refresh_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        key=REFRESH_COOKIE_NAME,
        value=token,
        max_age=settings.refresh_token_lifetime_days * 24 * 60 * 60,
        path=REFRESH_COOKIE_PATH,
        secure=True,
        httponly=True,
        samesite="strict",
    )


def _clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        key=REFRESH_COOKIE_NAME,
        path=REFRESH_COOKIE_PATH,
        secure=True,
        httponly=True,
        samesite="strict",
    )


@router.post("/register", status_code=201, response_model=UserResponse)
@limiter.limit("5/hour")
async def register(
    request: Request,
    payload: RegisterRequest,
    manager: Annotated[UserManager, Depends(get_user_manager)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> User:
    account_create = schemas.BaseUserCreate(
        email=str(payload.email).strip().lower(),
        password=payload.password.get_secret_value(),
    )
    try:
        return await manager.create(account_create, safe=True, request=request)
    except UserAlreadyExists:
        raise HTTPException(status_code=400, detail="Unable to register account") from None
    except IntegrityError as exc:
        await db.rollback()
        diagnostic = getattr(exc.orig, "diag", None)
        if (
            getattr(exc.orig, "sqlstate", None) == "23505"
            and getattr(diagnostic, "constraint_name", None) == "ix_users_email"
        ):
            raise HTTPException(
                status_code=400, detail="Unable to register account"
            ) from None
        raise


@router.post("/login", response_model=TokenResponse)
@limiter.limit("10/minute")
async def login(
    request: Request,
    response: Response,
    payload: LoginRequest,
    manager: Annotated[UserManager, Depends(get_user_manager)],
    db: Annotated[AsyncSession, Depends(get_db)],
) -> TokenResponse:
    credentials = OAuth2PasswordRequestForm(
        username=str(payload.email).strip().lower(),
        password=payload.password.get_secret_value(),
    )
    user = await manager.authenticate(credentials)
    if user is None or not user.is_active:
        raise HTTPException(status_code=401, detail="Invalid credentials")

    raw_refresh_token, refresh_row = _new_refresh_token(user.id)
    db.add(refresh_row)
    await db.commit()

    access_token = await get_jwt_strategy().write_token(user)
    _set_refresh_cookie(response, raw_refresh_token)
    return TokenResponse(
        access_token=access_token,
        expires_in=settings.access_token_lifetime_seconds,
    )


@router.post("/refresh", response_model=TokenResponse)
@limiter.limit("20/minute")
async def refresh(
    request: Request,
    response: Response,
    refresh_token: Annotated[str | None, Cookie(alias=REFRESH_COOKIE_NAME)] = None,
    _body: EmptyRequest = Body(default=EmptyRequest()),
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    if refresh_token is None:
        raise HTTPException(status_code=401, detail="Invalid refresh token")

    now = datetime.now(UTC)
    token_hash = _hash_refresh_token(refresh_token)
    reuse_detected = False
    expired = False
    rotated_token: str | None = None
    active_user: User | None = None

    async with db.begin():
        result = await db.execute(
            select(RefreshToken)
            .where(RefreshToken.token_hash == token_hash)
            .with_for_update()
        )
        old_token = result.scalar_one_or_none()
        if old_token is None:
            expired = True
        elif old_token.revoked_at is not None:
            if old_token.replaced_by_token_id is not None:
                await db.execute(
                    update(RefreshToken)
                    .where(
                        RefreshToken.user_id == old_token.user_id,
                        RefreshToken.revoked_at.is_(None),
                    )
                    .values(revoked_at=now)
                )
                reuse_detected = True
        elif old_token.expires_at <= now:
            expired = True
        else:
            active_user = await db.get(User, old_token.user_id)
            if active_user is None or not active_user.is_active:
                expired = True
            else:
                rotated_token, new_token = _new_refresh_token(active_user.id)
                db.add(new_token)
                await db.flush()
                old_token.revoked_at = now
                old_token.replaced_by_token_id = new_token.id

    if reuse_detected or expired or active_user is None or rotated_token is None:
        raise HTTPException(status_code=401, detail="Invalid refresh token")

    access_token = await get_jwt_strategy().write_token(active_user)
    _set_refresh_cookie(response, rotated_token)
    return TokenResponse(
        access_token=access_token,
        expires_in=settings.access_token_lifetime_seconds,
    )


@router.post("/logout", status_code=204)
@limiter.limit("30/minute")
async def logout(
    request: Request,
    response: Response,
    _body: EmptyRequest = Body(default=EmptyRequest()),
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.user_id == user.id,
            RefreshToken.revoked_at.is_(None),
        )
        .values(revoked_at=datetime.now(UTC))
    )
    await db.commit()
    _clear_refresh_cookie(response)
    response.status_code = 204
    return response


@router.get("/me", response_model=CurrentUserResponse)
async def current_user(user: User = Depends(current_active_user)) -> User:
    return user
