import re

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded

from app.api.auth import router as auth_router
from app.api.health import router as health_router
from app.api.vaults import LEGACY_RECORD_MAX_BODY_BYTES, SYNC_PUSH_MAX_BODY_BYTES
from app.api.vaults import router as vaults_router
from app.middleware import BodySizeRule, RequestBodySizeLimitMiddleware
from app.rate_limit import limiter

app = FastAPI(
    title="KeyNest AI API",
    description=(
        "Backend for KeyNest AI. Stores only ciphertext and the metadata "
        "docs/crypto-design.md already treats as visible to storage — "
        "never a key capable of decrypting vault content. "
        "See docs/threat-model.md and docs/architecture.md."
    ),
    version="0.1.0",
)

app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
BODY_SIZE_RULES = [
    BodySizeRule(
        method="POST",
        path_pattern=re.compile(r"/api/v1/vaults/[^/]+/sync/push"),
        max_bytes=SYNC_PUSH_MAX_BODY_BYTES,
    ),
    BodySizeRule(
        method="POST",
        path_pattern=re.compile(r"/api/v1/vaults/[^/]+/records"),
        max_bytes=LEGACY_RECORD_MAX_BODY_BYTES,
    ),
    BodySizeRule(
        method="PUT",
        path_pattern=re.compile(r"/api/v1/vaults/[^/]+/records/[^/]+"),
        max_bytes=LEGACY_RECORD_MAX_BODY_BYTES,
    ),
    BodySizeRule(
        method="DELETE",
        path_pattern=re.compile(r"/api/v1/vaults/[^/]+/records/[^/]+"),
        max_bytes=LEGACY_RECORD_MAX_BODY_BYTES,
    ),
]

app.add_middleware(RequestBodySizeLimitMiddleware, rules=BODY_SIZE_RULES)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(
    request: Request, exc: RequestValidationError
) -> JSONResponse:
    return JSONResponse(status_code=422, content={"detail": "Invalid request"})


app.include_router(health_router)
app.include_router(auth_router)
app.include_router(vaults_router)
