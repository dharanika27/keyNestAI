import hashlib
import re
import secrets
import uuid
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Body, Cookie, Depends, HTTPException, Request, Response
from fastapi.security import OAuth2PasswordRequestForm
from fastapi_users import schemas
from fastapi_users.exceptions import UserAlreadyExists
from pydantic import BaseModel, ConfigDict, EmailStr, Field, SecretStr, field_validator
from sqlalchemy import or_, select, update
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
from app.models import Device, RefreshToken, User
from app.rate_limit import limiter

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])
settings = get_settings()
REFRESH_COOKIE_NAME = "keynest_refresh"
REFRESH_COOKIE_PATH = "/api/v1/auth/refresh"

DEVICE_UUIDV4_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def _validate_device_id(value: object) -> object:
    """Rejects non-canonical UUIDv4 strings before pydantic's lenient uuid.UUID parsing
    would otherwise accept them (e.g. uppercase, no hyphens) — same convention as every
    other client-supplied identifier in services/api/app/api/vaults.py."""
    if value is None:
        return None
    if not isinstance(value, str) or not DEVICE_UUIDV4_RE.fullmatch(value):
        raise ValueError("Invalid UUIDv4")
    return value


class AuthRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RegisterRequest(AuthRequest):
    email: EmailStr
    password: SecretStr = Field(min_length=12, max_length=256)


class LoginRequest(AuthRequest):
    email: EmailStr
    password: SecretStr = Field(min_length=1, max_length=256)
    # Optional for backward compatibility with a caller that does not send one — such a
    # session is revocable only in bulk via logout, never independently (Milestone 6.1).
    device_id: uuid.UUID | None = None

    @field_validator("device_id", mode="before")
    @classmethod
    def validate_device_id(cls, value: object) -> object:
        return _validate_device_id(value)


class DeviceScopedRequest(AuthRequest):
    """Shared empty-or-device-tagged request body for /refresh and /logout."""

    device_id: uuid.UUID | None = None

    @field_validator("device_id", mode="before")
    @classmethod
    def validate_device_id(cls, value: object) -> object:
        return _validate_device_id(value)


class UserResponse(BaseModel):
    id: uuid.UUID
    email: EmailStr


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class CurrentUserResponse(UserResponse):
    pass


class DeviceResponse(BaseModel):
    device_id: uuid.UUID
    label: str | None
    created_at: datetime
    last_seen_at: datetime
    revoked_at: datetime | None


def _hash_refresh_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _new_refresh_token(user_id: uuid.UUID, device_id: uuid.UUID | None = None) -> tuple[str, RefreshToken]:
    raw_token = secrets.token_urlsafe(64)
    issued_at = datetime.now(UTC)
    row = RefreshToken(
        id=uuid.uuid4(),
        user_id=user_id,
        token_hash=_hash_refresh_token(raw_token),
        issued_at=issued_at,
        expires_at=issued_at + timedelta(days=settings.refresh_token_lifetime_days),
        device_id=device_id,
    )
    return raw_token, row


async def _resolve_device(
    db: AsyncSession, user_id: uuid.UUID, device_id: uuid.UUID | None, now: datetime
) -> tuple[uuid.UUID | None, bool]:
    """Looks up, or transparently enrolls, the device identified by `device_id` for this
    account. Returns `(device_id, revoked)` — `device_id` is None when the caller sent none
    (an untracked session, kept working for backward compatibility). `revoked` is True when
    a device row for (user_id, device_id) already exists and has been revoked; the caller
    must reject in that case. A revoked device_id is never silently re-enrolled — the only
    way for it to work again is a different device_id, i.e. a genuinely new installation.

    Rows are scoped by (owner_user_id, device_id): the same device_id value used by a
    different account is a fully independent row, never a collision or impersonation —
    this is what the composite foreign key from refresh_tokens enforces structurally, not
    just this function's own logic.

    The lookup locks the row (FOR UPDATE) rather than using a plain get, so a concurrent
    revoke-device request against the same row is forced to serialize against this one —
    whichever transaction commits first is what the other observes, instead of this read
    racing ahead of an in-flight, not-yet-committed revocation.
    """
    if device_id is None:
        return None, False
    existing_result = await db.execute(
        select(Device).where(Device.owner_user_id == user_id, Device.device_id == device_id).with_for_update()
    )
    existing = existing_result.scalar_one_or_none()
    if existing is not None:
        if existing.revoked_at is not None:
            return device_id, True
        existing.last_seen_at = now
        return device_id, False
    db.add(Device(owner_user_id=user_id, device_id=device_id, label=None, created_at=now, last_seen_at=now, revoked_at=None))
    await db.flush()
    return device_id, False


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

    now = datetime.now(UTC)
    resolved_device_id, device_revoked = await _resolve_device(db, user.id, payload.device_id, now)
    if device_revoked:
        # Credentials were correct — distinct from the generic 401 above, so a legitimate
        # user isn't told their password is wrong when the real reason is this device.
        raise HTTPException(status_code=403, detail="This device has been revoked.")

    raw_refresh_token, refresh_row = _new_refresh_token(user.id, resolved_device_id)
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
    _body: DeviceScopedRequest = Body(default=DeviceScopedRequest()),
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    if refresh_token is None:
        raise HTTPException(status_code=401, detail="Invalid refresh token")

    now = datetime.now(UTC)
    token_hash = _hash_refresh_token(refresh_token)
    reuse_detected = False
    expired = False
    device_revoked = False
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
                resolved_device_id: uuid.UUID | None = old_token.device_id
                if old_token.device_id is not None:
                    # Tamper-proof, and race-safe: the device this exact token was
                    # issued/rotated under, as recorded server-side — never anything this
                    # request claims — decides whether rotation is allowed, and a rotated
                    # token always keeps this same device_id. A request cannot retarget an
                    # already-tracked session onto a different device_id merely by naming
                    # one in the body; only a session that has never been device-tracked
                    # (the branch below) can adopt one. FOR UPDATE locks the device row for
                    # the rest of this transaction, so a concurrent revoke-device request
                    # (which also updates this same row) is forced to serialize against
                    # this one — whichever commits first is the one the other observes,
                    # instead of this check racing ahead on a stale, pre-commit read.
                    old_device_result = await db.execute(
                        select(Device)
                        .where(Device.owner_user_id == old_token.user_id, Device.device_id == old_token.device_id)
                        .with_for_update()
                    )
                    old_device = old_device_result.scalar_one_or_none()
                    if old_device is not None and old_device.revoked_at is not None:
                        device_revoked = True
                    elif old_device is not None:
                        old_device.last_seen_at = now
                else:
                    # This session has never been device-tracked. A client upgrading to
                    # send device_id can start tracking it from here, with no fresh login
                    # required — but only while there is no established device to protect.
                    resolved_device_id, new_device_revoked = await _resolve_device(
                        db, active_user.id, _body.device_id, now
                    )
                    device_revoked = new_device_revoked
                if device_revoked:
                    old_token.revoked_at = now
                else:
                    rotated_token, new_token = _new_refresh_token(active_user.id, resolved_device_id)
                    db.add(new_token)
                    await db.flush()
                    old_token.revoked_at = now
                    old_token.replaced_by_token_id = new_token.id

    if reuse_detected or expired or device_revoked or active_user is None or rotated_token is None:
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
    _body: DeviceScopedRequest = Body(default=DeviceScopedRequest()),
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    # Omitting device_id preserves the exact pre-Milestone-6.1 behavior: revoke every active
    # refresh token for the account. Sending it scopes logout to that one device, so signing
    # out on one device no longer silently ends every other device's session too.
    query = update(RefreshToken).where(
        RefreshToken.user_id == user.id,
        RefreshToken.revoked_at.is_(None),
    )
    if _body.device_id is not None:
        # Tokens issued without a device binding (sessions that predate device tracking, or
        # clients that never sent an id) cannot be attributed to any one device, so they are
        # revoked too: leaving a live refresh token behind after an explicit sign-out would be
        # a regression. Tokens bound to OTHER devices are untouched.
        query = query.where(
            or_(RefreshToken.device_id == _body.device_id, RefreshToken.device_id.is_(None))
        )
    await db.execute(query.values(revoked_at=datetime.now(UTC)))
    await db.commit()
    _clear_refresh_cookie(response)
    response.status_code = 204
    return response


@router.get("/me", response_model=CurrentUserResponse)
async def current_user(user: User = Depends(current_active_user)) -> User:
    return user


def _parse_device_id_path_param(value: str) -> uuid.UUID:
    if not DEVICE_UUIDV4_RE.fullmatch(value):
        raise HTTPException(status_code=404, detail="Resource not found")
    return uuid.UUID(value)


@router.get("/devices", response_model=list[DeviceResponse])
async def list_devices(
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> list[DeviceResponse]:
    result = await db.execute(
        select(Device).where(Device.owner_user_id == user.id).order_by(Device.created_at.asc())
    )
    return [
        DeviceResponse(
            device_id=device.device_id,
            label=device.label,
            created_at=device.created_at,
            last_seen_at=device.last_seen_at,
            revoked_at=device.revoked_at,
        )
        for device in result.scalars().all()
    ]


@router.post("/devices/{device_id}/revoke", status_code=204)
@limiter.limit("30/minute")
async def revoke_device(
    request: Request,
    device_id: str,
    user: User = Depends(current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Response:
    parsed_device_id = _parse_device_id_path_param(device_id)
    device = await db.get(Device, (user.id, parsed_device_id))
    if device is None:
        # Not found, or owned by a different account — identical response either way, same
        # fail-closed convention as owner_vault() in app/api/vaults.py.
        raise HTTPException(status_code=404, detail="Resource not found")

    now = datetime.now(UTC)
    if device.revoked_at is None:
        device.revoked_at = now
    # Eagerly revoke this device's currently-active refresh tokens now, rather than relying
    # only on the lazy check in refresh()/login() the next time one is presented — makes the
    # effect of revocation immediately visible in the refresh_tokens table, not just implied.
    await db.execute(
        update(RefreshToken)
        .where(
            RefreshToken.user_id == user.id,
            RefreshToken.device_id == parsed_device_id,
            RefreshToken.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )
    await db.commit()
    return Response(status_code=204)
