# Login and Auth — End-to-End Technical Deep Dive

Project: `backend-api` (Express + TypeScript + Prisma/PostgreSQL + BullMQ/Redis).
Scope: `POST /auth/register`, `POST /auth/login`, `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`.
Out of scope: the Google OAuth routes in the same router (`/auth/google*`), and RBAC beyond a short mention of `authorize`.

Every route is mounted twice in `src/app.ts`: `/api/v1/auth/*` and `/v1/auth/*`. Both reach the same router.

Legend used in this document:

- **Confirmed**: read directly in the code.
- **Inference**: my reasoning, not stated in the code.
- **Not confirmed from the provided code**: could not be verified.

---

## 1. Purpose and outcome

**Problem.** The API needs to know who is calling, keep them signed in without asking for a password on every request, and let the server end a session.

**Who starts it.** A client (browser app or API client). Registration also starts a background side effect (a welcome email event).

**Success looks like:**

| Endpoint | Success result |
|---|---|
| `POST /auth/register` | `201`, a new `User` row with the `USER` role, a `USER_REGISTERED` outbox row. |
| `POST /auth/login` | `200`, a short-lived access token (JWT) in the JSON body, and a long-lived refresh token in an HttpOnly cookie. A hashed copy of the refresh token is stored in the database. |
| `POST /auth/refresh` | `200`, a new access token in the body, a new refresh cookie. The old refresh token is revoked. |
| `POST /auth/logout` | `200`, the presented refresh token is revoked and the cookie is cleared. |
| `GET /auth/me` | `200`, the caller's profile, read using the access token. |

**Correction to a common assumption.** Logout does not invalidate the access token. It only revokes the refresh token. The access token stays valid until it expires (default 15 minutes) unless the account is `DISABLED` (see section 8).

---

## 2. One-minute explanation

> "Login uses two tokens. After the password is checked with argon2, the API returns a 15-minute JWT access token in the response body and sets a 7-day opaque refresh token as an HttpOnly cookie. The database stores only the SHA-256 hash of the refresh token. When the access token expires, the client calls `/auth/refresh`. In one database transaction the server revokes the old refresh token and inserts a new one, so each refresh token works once. Protected routes use the `authenticate` middleware, which verifies the JWT and then re-reads the user from the database, so a disabled account or changed role takes effect immediately. Credential endpoints are rate limited per IP, and cookie-based endpoints check the `Origin` header against an allow-list. Registration writes the user and a `USER_REGISTERED` outbox event in one transaction, and a worker later turns that event into a welcome email."

---

## 3. Big-picture architecture

### Components

| Component | File | Responsibility |
|---|---|---|
| Express app | `src/app.ts` | Global middleware (helmet, CORS, cookie parser, request id, logging, JSON parser), mounts routes, 404 handler, global error handler. |
| Auth router | `src/modules/auth/auth.routes.ts` | Maps endpoints to middleware and controllers. |
| Rate limiter | `src/middlewares/authRateLimit.ts` | In-memory per-IP limit: 20 requests per 15 minutes. |
| Validators | `src/modules/auth/auth.validate.ts` | Run Zod schemas from `auth.types.ts` before the controller. |
| Controller | `src/modules/auth/auth.controller.ts` | Thin HTTP layer. Moves the refresh token between service and cookie. |
| Cookie helpers | `src/modules/auth/auth.cookies.ts` | Cookie flags, refresh TTL parsing, `requireTrustedOrigin`. |
| Service | `src/modules/auth/auth.service.ts` | Business rules: login checks, token creation, rotation, logout. |
| Repository | `src/modules/auth/auth.repository.ts` | Prisma queries and transactions. Password hashing on create. |
| Token helpers | `src/common/token.ts` | Sign/verify JWT, generate opaque token, SHA-256 hash. |
| `authenticate` | `src/middlewares/auth.ts` | Verifies bearer JWT, re-checks user in DB, sets `req.user`. |
| Profile handler | `src/modules/user/user.controller.ts` (`getMe`), `user.service.ts` (`getUserProfile`) | Returns the caller's profile. |
| Outbox + worker | `src/common/queue/outbox.service.ts`, `src/workers/email.worker.ts` | Deliver `USER_REGISTERED` to BullMQ and send the welcome email. |
| Env config | `src/config/env.ts` | Validated secrets and durations. |
| PostgreSQL | `prisma/schema.prisma` | Tables `User`, `Role`, `UserRole`, `RefreshToken`, `OutboxEvent`. |

### Component diagram

```mermaid
flowchart LR
    C[Client] --> APP[Express app.ts]
    APP --> R[auth.routes.ts]
    R --> RL[authRateLimit]
    R --> V[auth.validate.ts]
    R --> AU[authenticate]
    V --> CT[auth.controller.ts]
    RL --> CT
    CT --> CK[auth.cookies.ts]
    CT --> S[auth.service.ts]
    S --> T[common/token.ts]
    S --> REPO[auth.repository.ts]
    AU --> T
    AU --> REPO
    REPO --> DB[(PostgreSQL)]
```

### Registration side effect (separate, smaller diagram)

```mermaid
flowchart LR
    REPO[createUser transaction] --> OB[(OutboxEvent)]
    OB --> W[email.worker.ts poller, 3s]
    W --> Q[BullMQ queue ecommerce-events]
    Q --> W2[processEmailJob]
    W2 --> E[Email transport: log or webhook]
```

---

## 4. Important concepts and terminology

| Term | Meaning in this project |
|---|---|
| Access token | A JWT (JSON Web Token), HS256, signed with `JWT_SECRET`. Claims: `userId`, `email`, `roles`, plus `iss=backend-api`, `aud=backend-api-client`, `exp`. Default life `JWT_EXPIRES_IN=15m`. Sent by the client as `Authorization: Bearer <jwt>`. |
| Refresh token | A random 80-character hex string (40 random bytes) from `generateOpaqueRefreshToken()`. Contains no data. Lives in the `refreshToken` cookie. Default life `JWT_REFRESH_EXPIRES_IN=7d`. |
| `tokenHash` | SHA-256 hex of the refresh token (`hashToken`). The only form stored in `RefreshToken`. |
| Rotation | Every refresh revokes the used token and issues a new one. Each refresh token works once. |
| `revokedAt` | Timestamp on `RefreshToken`. `null` means still usable. |
| `UserStatus` | Enum `ACTIVE` or `DISABLED`. |
| Origin check | `requireTrustedOrigin`: if the request has an `Origin` header, it must be in `CORS_ORIGINS`. |
| Outbox | Table `OutboxEvent`. Events are written in the same transaction as the data change and published later by a worker. |
| `AppError` | Base class for expected errors. Subclasses carry `statusCode` and `code`. The global handler in `app.ts` turns them into JSON. |
| Opaque token | A token the client cannot read. The server looks it up in the database. |
| argon2 | Password hashing algorithm, deliberately slow and memory-hard. The code calls `argon2.hash(password)` with library defaults. |

---

## 5. End-to-end flow

### 5.0 Shared pipeline (every request)

Order in `app.ts`: `helmet` → `cors` (allow-list from `CORS_ORIGINS`, `credentials: true`) → `cookieParser` → `requestIdMiddleware` → `requestLoggerMiddleware` → `express.json` (100 kb limit) → router → 404 handler → global error handler.

Error response shape (global handler): `{ "code": "...", "message": "...", "errors": [...] }`. `errors` appears only when the error has `details`.

### Stage 1 — Register (`POST /auth/register`)

- **Route:** `router.post("/register", authRateLimit, validateUserRegister, registerUser)`.
- **Input:** `{ "email": "a@b.com", "password": "at-least-10-chars" }`.
- **Steps:**
  1. `authRateLimit` counts the request for the client IP.
  2. `validateUserRegister` runs `registerSchema`: valid email, password 10 to 100 characters. On success `req.body` is replaced by the parsed data.
  3. Controller `registerUser` calls service `registerUser`.
  4. Service lowercases and trims the email, then calls `findUserByEmail`. If found, throws `ConflictError`.
  5. Service calls repository `createUser`:
     - Upserts the `USER` role.
     - Hashes the password with argon2 **before** opening the transaction, so a slow hash does not hold a DB connection.
     - In one `$transaction`: re-checks the email, creates the `User` with a `UserRole` link, creates an `OutboxEvent` with `sourceId = "user:<id>:registered"` and `eventType = "USER_REGISTERED"`.
     - A Prisma `P2002` (unique constraint) error from a concurrent signup is mapped to `ConflictError`.
  6. Service returns `{ id, email, status, roles }`. The hash is never returned.
- **Success:** `201 { "message": "User registered successfully", "user": { ... } }`.
- **Failure:** `422 VALIDATION_ERROR`, `409 CONFLICT`, `429 RATE_LIMIT`.
- **Not applied here:** `requireTrustedOrigin` is not called on register, because no cookie is set.

### Stage 2 — Login (`POST /auth/login`)

- **Route:** `router.post("/login", authRateLimit, validateUserLogin, loginUser)`.
- **Input:** `{ "email": "a@b.com", "password": "..." }`.
- **Steps:**
  1. Rate limit, then `loginSchema` (valid email, password 6 to 100 characters). This is looser than registration on purpose: the real check is argon2.
  2. Controller calls `requireTrustedOrigin(req)`. An untrusted `Origin` gives `403`. A missing `Origin` is allowed.
  3. Service `loginUser` finds the user by email (with roles).
  4. Service rejects with the same `UnauthorizedError("Invalid email or password")` when: user not found, status `DISABLED`, no `passwordHash` (social-only account), or `argon2.verify` fails. The real reason goes to logs only (`user_not_found`, `account_disabled`, `wrong_password`, `social_only_account`).
  5. Service builds `roles` from `user.roles`, then `generateAccessToken({ userId, email, roles })`.
  6. Service creates a refresh token, computes `expiresAt = now + refreshTtlMs()`, and calls `createRefreshToken`, which stores `{ userId, tokenHash, expiresAt }`.
  7. Controller calls `setRefreshCookie` and returns the access token.
- **Success response:**

```json
{
  "message": "Login successful",
  "data": {
    "accessToken": "<jwt>",
    "user": { "id": "<uuid>", "email": "a@b.com", "roles": ["USER"] }
  }
}
```

  The response header also has `Set-Cookie: refreshToken=<opaque>; HttpOnly; SameSite=Lax; Path=/; Max-Age=...` (plus `Secure` in production).
- **Failure:** `422` validation, `403` untrusted origin, `401 UNAUTHORIZED`, `429`.

### Stage 3 — Call a protected route (`GET /auth/me`)

- **Route:** `router.get("/me", authenticate, getMe)`. The route comment calls it a "profile endpoint alias". `src/modules/user/user.routes.ts` also has `GET /me` under `/users`.
- **`authenticate` steps:**
  1. Requires `Authorization: Bearer <jwt>`. Otherwise `401 "Authentication token missing or invalid"`.
  2. `verifyAccessToken`: algorithm pinned to HS256, checks signature, expiry, issuer, audience, and the claim shape. Failure gives `401 "Invalid or expired token"`.
  3. Calls `findUserById(decoded.userId)`. If the user exists and is `DISABLED`, `401 "Account has been disabled"`. Otherwise `userRoles` is replaced by the roles currently in the database.
  4. If that DB read throws, it logs a warning and **keeps the roles from the token**. See section 8 for the consequence.
  5. Sets `req.user = { userId, email, roles }`.
- **`getMe`:** reads `userId` from `req.user` (never from the URL), calls `getUserProfile`, which re-reads the user, returns `404` if missing, `401` if disabled, else `{ id, email, status, roles, createdAt, updatedAt }`.
- **Success:** `200 { "status": "success", "data": { ... } }`. Note this response shape differs from login (`message` + `data`).

### Stage 4 — Refresh (`POST /auth/refresh`)

- **Route:** `router.post("/refresh", authRateLimit, refreshAccessToken)`. No Zod validator, no body.
- **Steps:**
  1. Rate limit, then `requireTrustedOrigin`.
  2. Controller reads `req.cookies.refreshToken`. Missing or empty gives `401 "Refresh cookie required"`.
  3. Service `refreshAccessToken` generates a new refresh token and expiry.
  4. Repository `rotateRefreshTokenAtomic(old, new, newExpiresAt)` runs one transaction:
     1. Find the row by `tokenHash` (with user and roles). Reject if missing, `revokedAt` set, or `expiresAt <= now` → `"Invalid or expired refresh token"`.
     2. Reject if the user is `DISABLED` → `"Account has been disabled"`.
     3. `updateMany` where `id` matches, `revokedAt` is null and `expiresAt > now`, set `revokedAt = now`. If `count !== 1`, throw `"Refresh token already consumed"`. This conditional update is what stops two parallel requests from both succeeding.
     4. Insert the new `RefreshToken` row.
     5. Return the user.
  5. Service builds a new access token from the roles just read, so role changes show up at refresh.
  6. Controller sets the new cookie and returns `{ message: "Token refreshed", data: { accessToken } }`.
- **Failure:** all token problems give `401`. The service logs the reason and re-throws.

### Stage 5 — Logout (`POST /auth/logout`)

- **Route:** `router.post("/logout", logoutUser)`. No rate limit and no `authenticate`.
- **Steps:** `requireTrustedOrigin`; if the cookie is present, `revokeRefreshToken(raw)` does `updateMany` by hash and sets `revokedAt` (unknown tokens are ignored); `clearRefreshCookie`; return `200 "Logged out successfully"`.
- Idempotent: logging out twice, or without a cookie, still returns `200`.
- Only the presented token is revoked. Other devices stay logged in. `revokeAllUserTokens` exists in the repository but nothing in the files I read calls it (not confirmed that nothing else does; I did not search every module).

### Main successful path

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Express + auth router
    participant S as auth.service
    participant R as auth.repository
    participant DB as PostgreSQL

    C->>A: POST /auth/login {email, password}
    A->>A: authRateLimit, validateUserLogin, requireTrustedOrigin
    A->>S: loginUser(input)
    S->>R: findUserByEmail
    R->>DB: SELECT user + roles
    S->>S: argon2.verify, sign JWT, make opaque token
    S->>R: createRefreshToken(raw, userId, expiresAt)
    R->>DB: INSERT RefreshToken(tokenHash)
    A-->>C: 200 body: accessToken. Cookie: refreshToken

    C->>A: GET /auth/me (Bearer JWT)
    A->>R: findUserById (inside authenticate)
    A-->>C: 200 profile

    Note over C,A: Access token expires after ~15 min
    C->>A: POST /auth/refresh (cookie)
    A->>R: rotateRefreshTokenAtomic(old, new)
    R->>DB: TX: revoke old, insert new
    A-->>C: 200 new accessToken, new cookie

    C->>A: POST /auth/logout (cookie)
    A->>R: revokeRefreshToken
    A-->>C: 200, cookie cleared
```

### Key branch: refresh token replay

```mermaid
flowchart TD
    A[POST /auth/refresh] --> B{Origin trusted?}
    B -- no --> X1[403]
    B -- yes --> C{Cookie present?}
    C -- no --> X2[401 Refresh cookie required]
    C -- yes --> D{Row found, not revoked, not expired?}
    D -- no --> X3[401 Invalid or expired]
    D -- yes --> E{User DISABLED?}
    E -- yes --> X4[401 Account disabled]
    E -- no --> F{Conditional revoke count == 1?}
    F -- no --> X5[401 already consumed]
    F -- yes --> G[Insert new token, return 200]
```

---

## 6. Data and state changes

### Tables (from `prisma/schema.prisma`)

| Table | Important fields | Notes |
|---|---|---|
| `User` | `id` (uuid), `email` (unique), `passwordHash` (nullable), `status` (`ACTIVE`/`DISABLED`), `createdAt`, `updatedAt` | `passwordHash` is null for social-only accounts. |
| `Role` | `id`, `name` (unique) | `USER` is created on demand with `upsert`. |
| `UserRole` | composite key `(userId, roleId)` | Cascade delete from both sides. |
| `RefreshToken` | `id`, `userId`, `tokenHash` (unique), `expiresAt`, `revokedAt?`, `createdAt` | Index on `userId`. Cascade delete with the user. |
| `OutboxEvent` | `id`, `sourceId` (unique), `eventType`, `payload` (JSON), `publishedAt?`, `attempts`, `lastError?` | Index on `(publishedAt, createdAt)`. |

### What each endpoint changes

| Endpoint | Writes |
|---|---|
| register | `User`, `UserRole`, `OutboxEvent(USER_REGISTERED)` (one transaction). Possibly `Role` upsert (outside the transaction). |
| login | `RefreshToken` insert. |
| refresh | `RefreshToken`: old row `revokedAt` set, new row inserted (one transaction). |
| logout | `RefreshToken.revokedAt` set. |
| `/me`, `authenticate` | Reads only. |

### Refresh token states

A token has no status column. State is derived from `revokedAt` and `expiresAt`.

```mermaid
stateDiagram-v2
    [*] --> Active: login or refresh inserts row
    Active --> Revoked: refresh (rotation) sets revokedAt
    Active --> Revoked: logout sets revokedAt
    Active --> Expired: expiresAt passes
    Revoked --> [*]
    Expired --> [*]
```

### Outbox event states

```mermaid
stateDiagram-v2
    [*] --> Pending: created with user (publishedAt null)
    Pending --> Pending: enqueue fails, attempts+1, lastError set
    Pending --> Published: enqueue ok, publishedAt set
```

### Sample cookie and token facts

- Cookie name `refreshToken`; flags `httpOnly: true`, `sameSite: "lax"`, `path: "/"`, `secure` only when `NODE_ENV === "production"`, `maxAge` = refresh TTL.
- Cookie lifetime and the database `expiresAt` use the same `refreshTtlMs()` value.

---

## 7. Error handling and failure scenarios

| Scenario | Behavior (confirmed) |
|---|---|
| Invalid body | `ValidationError`, HTTP **422**, code `VALIDATION_ERROR`, `errors: [{field, message}]`. Comments in `auth.validate.ts` say "400"; the real status comes from `AppError.ts` and is 422. |
| Malformed JSON | `400 BAD_JSON` from the global handler. Body over 100 kb: `413 PAYLOAD_TOO_LARGE`. |
| Rate limit exceeded | `429 { code: "RATE_LIMIT", message: "Too many authentication attempts" }`. This response is sent directly, not via `AppError`. |
| Duplicate email on register | `409 CONFLICT`. Covers the early check, the in-transaction check, and Prisma `P2002`. |
| Bad login (any reason) | `401 UNAUTHORIZED "Invalid email or password"`. |
| Untrusted Origin | `403 FORBIDDEN "Untrusted request origin"`. |
| Refresh: missing/unknown/expired/revoked token | `401`. |
| Two parallel refreshes with the same token | One wins. The other gets `401 "Refresh token already consumed"` (or "Invalid or expired" if it reads after the winner commits). |
| Refresh transaction fails midway | Whole transaction rolls back, so the old token stays valid. Not separately tested. |
| Disabled account | Login `401`; refresh `401`; `authenticate` `401` (when the DB is reachable). |
| DB error in `authenticate` | Falls back to JWT claims. See section 8. |
| Registration crash after commit | Outbox row exists, so the event is still published later. |
| Enqueue to Redis fails | `flushOutboxBatch` records `attempts` and `lastError` (200 chars), stops the batch, and retries on the next 3-second poll. |
| Duplicate event delivery | Possible (at-least-once). Outbox code comment says consumers must tolerate it. The job id is the outbox row id and is sent as an `idempotency-key` header to the email API. |
| Email delivery failure | Worker throws, BullMQ retries "per the attempts set at enqueue". The attempts value is set in `bullmqQueue.service.ts`, which I did not read. **Not confirmed from the provided code.** |
| Dead-letter handling | **Not confirmed from the provided code.** The worker only logs `failed` events. |
| Unexpected error | `500 INTERNAL_ERROR`, generic message, full error logged. |

**Misconception to avoid:** a replayed (already used) refresh token does **not** revoke the user's other tokens. The repository comment says so explicitly. Many systems do "reuse detection" and revoke the whole token family. This one does not.

---

## 8. Security and reliability

### Protections that exist

| Area | Evidence |
|---|---|
| Password storage | argon2 hash (`argon2.hash`, library defaults). `passwordHash` is never returned. |
| Refresh token storage | Only SHA-256 hash stored. SHA-256 is acceptable because the token is 40 random bytes (confirmed rationale in the code comment). |
| Refresh token transport | Cookie only, `HttpOnly`, never in JSON bodies. Test asserts `logged.body.data.refreshToken` is undefined. |
| Refresh rotation | Single-use, atomic via conditional `updateMany`. |
| JWT verification | Algorithm pinned to HS256, issuer and audience required, claim shape checked. `JWT_SECRET` must be at least 32 characters (Zod, fails fast at startup). |
| Email enumeration on login | One generic message for all failures. |
| CSRF (Cross-Site Request Forgery) | `SameSite=Lax` plus `requireTrustedOrigin` on login, refresh, logout. |
| Rate limiting | 20 requests per IP per 15 minutes on register, login, refresh. |
| Live account checks | `authenticate` reads the DB on every request, so disabling a user or changing roles applies immediately. |
| Input limits | JSON body limited to 100 kb. Password max 100 characters. |
| Log hygiene | pino `redact` list for auth headers, cookies, and token/password keys (configured in `src/common/logger.ts`; I saw only the first paths). |
| Headers | `helmet()` and an explicit CORS origin allow-list. |

### Weaknesses and gaps visible in the code

1. **Rate limiter is per process, in memory.** Code comment: not distributed; production multi-instance needs a gateway, WAF or Redis. State is lost on restart.
2. **Client IP key.** The limiter uses `req.ip`. I found no `trust proxy` setting in `src`, so behind a load balancer `req.ip` would likely be the proxy address and all users could share one bucket. Inference; confirm the deployment.
3. **No per-account lockout.** The limit is per IP only, so a distributed attack on one account is not limited.
4. **Logout has no rate limit and no authentication.** Low risk, but it differs from the other endpoints.
5. **Missing `Origin` is allowed.** Non-browser clients and some same-origin requests omit it. That is intentional (code comment), but it means the check protects only browser requests that send `Origin`.
6. **`authenticate` fails open on DB errors.** If `findUserById` throws, it uses token roles and skips the `DISABLED` check, for up to the token lifetime. The code comment says this is for "DB offline or mock test token". Also, if the user row does not exist (`findUserById` returns null) the request still passes with token claims. A deleted user keeps access until the JWT expires.
7. **Access tokens cannot be revoked** at logout.
8. **No refresh-token family revocation** on replay (see section 7).
9. **Login timing.** An unknown email returns before any argon2 work, so response time may reveal whether the email exists. Inference; not measured.
10. **Register reveals existing emails** through `409`. Typical trade-off, but it contradicts the login's enumeration protection.
11. **Role upsert and password hash happen before the transaction.** If the transaction fails, the upserted role stays. Harmless here.
12. **Expired or revoked `RefreshToken` rows cleanup:** I saw no cleanup job in the files I read. Not confirmed that none exists.
13. **Password reset, email verification, account lockout, logout-all:** no code found. The project doc `docs/security/authentication.md` lists password reset and logout-all as future work.

### Reliability notes

- The outbox pattern keeps user creation independent of Redis availability.
- The worker's poll has an overlap guard (`pollInProgress`).
- `JWT_REFRESH_EXPIRES_IN` is validated at startup by regex `^\d+[smhd]$`.

---

## 9. Observability and testing

### Logging (pino, structured)

- `requestLoggerMiddleware`: one line per request with `requestId`, `userId`, method, path, status, duration. Level follows status class.
- Service logs: `Processing user login attempt`, `Login failed` with `reason`, `Login successful`, token refresh rejected/succeeded.
- `authenticate` logs warnings for missing token, invalid token, disabled account, and DB fallback.
- Caution: `loginUser` and `registerUser` log the email address in plain text (`logger.info({ email }, ...)`). Whether that is acceptable depends on your privacy policy.
- Metrics, traces, alerts: **Not confirmed from the provided code.** I found none in the files I read.

### Tests that touch this flow

| Test | File | Covers |
|---|---|---|
| "rotates refresh cookies once and revokes on logout" | `src/tests/commerce.integration.test.ts` | Login 200, no refresh token in body, cookie set, refresh 200, replay 401, logout 200, refresh after logout 401. Skipped when PostgreSQL is not reachable on port 5433. |
| "does not accept a mock Google identity via callback" | same | Google callback, not this flow. |
| `USER_REGISTERED` publish tests | `src/tests/queue.test.ts` | Service-level publish via injected queue: published after commit, not on duplicate, not on DB failure. Note this tests the injected-queue path, not the outbox path used in real registration. |
| `authorize` and `/admin` tests | `src/tests/rbac-admin.test.ts` | 401/403/200 behavior of role checks. |

Test runner: `npm test` → `tsx --test src/tests/*.test.ts` (Node's built-in test runner). `jest` is in dependencies but the script uses `tsx --test`.

### Gaps (no test found in the files I searched)

- Wrong password, unknown email, and disabled-account login all returning the same 401.
- Rate limit returning 429 after 20 requests.
- `requireTrustedOrigin` returning 403.
- Expired or tampered JWT on `/auth/me`.
- Concurrent refresh with the same token (the race the atomic update is meant to solve).
- Registration writing the outbox row, and `flushOutboxBatch` retry behavior.
- Cookie flags (`HttpOnly`, `SameSite`, `Secure`).

---

## 10. Important design decisions and trade-offs

| Decision | Confirmed rationale (from code comments) | Benefit | Drawback / interviewer angle |
|---|---|---|---|
| Short JWT access + opaque refresh | Short-lived JWT verified per request; refresh is random with no data | Stateless access checks; refresh can be revoked | Access token cannot be revoked early. The code partly offsets this with the DB lookup in `authenticate`. |
| Refresh token in HttpOnly cookie | Limits theft via XSS | JavaScript cannot read it | Cookie-based, so CSRF defenses are needed (done via `SameSite=Lax` and Origin check). |
| Hash refresh tokens with SHA-256 | DB leak does not expose usable tokens; token is random so a fast hash is fine | Fast lookup by unique hash | None significant for high-entropy tokens. |
| Rotation with atomic conditional update | Concurrent reuse cannot both succeed | Limits stolen-token window | No family revocation, so a thief and the user can alternately win the race and invalidate each other without the server revoking anything. |
| `authenticate` re-reads the DB | SEC-07: disabling or role change takes effect at once | Faster revocation | One DB query per authenticated request; fail-open fallback weakens it. |
| Generic login error | Prevent email enumeration | Safer | Harder to debug; register still leaks via 409. |
| Transactional outbox for welcome email | Event exists if and only if the user committed | No dual-write problem; API does not need Redis to register | Extra polling (3 s), at-least-once delivery, consumers must be idempotent. |
| Hash password before the transaction | Do not hold a DB connection during slow hashing | Better pool use | Work is wasted when a duplicate is found later (the early `findUserByEmail` check reduces this). |
| In-memory rate limiter | "Lightweight per-process protection for local MVP" | No dependency | Not shared across instances; reset on restart. |
| Different password rules for register (10+) and login (6–100) | Stated in `auth.types.ts` | Does not lock out older users if rules change | Looser pre-check is only a cheap filter. |

**Inference (not stated):** bearing-token plus cookie split was probably chosen to keep access tokens out of browser storage that scripts can read, while avoiding a database hit for the signature check. The `authenticate` DB lookup shows the project then chose some statefulness back for safety.

**Likely follow-up alternatives:** Redis-backed rate limiter or API gateway limits; token family revocation on reuse; server-side sessions; asymmetric JWT signing (RS256/EdDSA) with key rotation; short-lived `jti` denylist; MFA; password reset flow.

---

## 11. Code map

| File | Function / config | Responsibility |
|---|---|---|
| `src/app.ts` | middleware chain, `/api/v1/auth` and `/v1/auth` mounts, global error handler | Wires everything, formats errors |
| `src/modules/auth/auth.routes.ts` | `router.post("/register" ...)` etc. | Endpoint-to-handler mapping |
| `src/middlewares/authRateLimit.ts` | `authRateLimit` | 20 req / 15 min per IP |
| `src/modules/auth/auth.validate.ts` | `validateUserRegister`, `validateUserLogin` | Zod validation, replaces `req.body` |
| `src/modules/auth/auth.types.ts` | `registerSchema`, `loginSchema`, `refreshTokenSchema` | Input rules and types |
| `src/modules/auth/auth.controller.ts` | `registerUser`, `loginUser`, `refreshAccessToken`, `logoutUser` | HTTP shaping, cookie handling |
| `src/modules/auth/auth.cookies.ts` | `REFRESH_COOKIE`, `cookieOptions`, `setRefreshCookie`, `clearRefreshCookie`, `refreshTtlMs`, `requireTrustedOrigin` | Cookie flags, TTL, Origin allow-list |
| `src/modules/auth/auth.service.ts` | `registerUser`, `loginUser`, `refreshAccessToken`, `logoutUser` | Business rules and token issuance |
| `src/modules/auth/auth.repository.ts` | `findUserByEmail`, `findUserById`, `createUser`, `createRefreshToken`, `rotateRefreshTokenAtomic`, `revokeRefreshToken`, `revokeAllUserTokens` | Prisma access and transactions |
| `src/common/token.ts` | `generateAccessToken`, `generateOpaqueRefreshToken`, `hashToken`, `verifyAccessToken` | Token primitives |
| `src/middlewares/auth.ts` | `authenticate`, `authorize` | JWT check + DB re-check; role check |
| `src/middlewares/rbac.ts` | re-export of `authorize` | Naming alias |
| `src/modules/user/user.controller.ts`, `user.service.ts`, `user.repository.ts` | `getMe`, `getUserProfile`, `findUserProfileById` | Profile for `/me` |
| `src/errors/AppError.ts` | `ValidationError` (422), `ConflictError` (409), `UnauthorizedError` (401), `ForbiddenError` (403) | Error classes |
| `src/config/env.ts` | `JWT_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`, `CORS_ORIGINS`, `NODE_ENV` | Validated config |
| `src/common/queue/outbox.service.ts` | `flushOutboxBatch` | Moves outbox rows to BullMQ |
| `src/workers/email.worker.ts` | `processEmailJob`, `deliver`, outbox poll | Welcome email on `USER_REGISTERED` |
| `src/common/logger.ts` | pino config with redaction | Structured, redacted logs |
| `prisma/schema.prisma` | `User`, `Role`, `UserRole`, `RefreshToken`, `OutboxEvent`, `UserStatus` | Data model |
| `src/tests/commerce.integration.test.ts` | "rotates refresh cookies once and revokes on logout" | Main auth integration test |

---

## 12. Interview questions and answers

> Warning: answers about your personal role, team size, traffic, deployment, and incidents need details I do not have. Fill the placeholders honestly.

### Q1. Walk me through your login and token design.
**Answer.** "Login validates the body with Zod, checks the Origin, loads the user, and verifies the password with argon2. On success it returns a 15-minute HS256 JWT in the body and sets a 7-day opaque refresh token as an HttpOnly cookie. The database keeps only the SHA-256 hash of the refresh token. The refresh endpoint rotates the token in a single transaction."
**Follow-ups:** Why not put the refresh token in JSON? Why SHA-256 and not argon2 for the refresh token? What is in the JWT claims?
**Mention:** claims `userId`, `email`, `roles`; issuer and audience; pinned algorithm.

### Q2. How does refresh token rotation work, and what about a race?
**Answer.** "Inside one transaction I find the token by hash, check it is not revoked or expired and the user is active, then run an `updateMany` that sets `revokedAt` only where it is still null. If the count is not 1, someone else already used it, so I return 401. Then I insert the new hash. Two parallel requests cannot both succeed."
**Follow-ups:** What isolation level? (Not confirmed; the code does not set one, so the PostgreSQL default applies.) What if a stolen token is replayed? (It fails, but the user's other tokens are not revoked.)

### Q3. Why re-check the database in `authenticate` if the JWT is valid?
**Answer.** "So disabling an account or changing roles applies immediately instead of waiting for the token to expire. The cost is one query per request."
**Follow-ups:** Isn't that defeating stateless JWTs? What happens if the DB is down? (It falls back to token claims, which is fail-open; I would flag that as a trade-off.)

### Q4. How do you stop email enumeration and brute force?
**Answer.** "Login returns the same 401 message for unknown email, disabled account, wrong password and social-only account. Real reasons are only logged. Brute force is limited by a per-IP limit of 20 requests per 15 minutes."
**Warning to include:** the limiter is in memory per process, register still returns 409, and there is no per-account lockout.

### Q5. How do you handle CSRF with cookie-based refresh?
**Answer.** "The cookie is `SameSite=Lax` and `HttpOnly`. Login, refresh and logout also check that the `Origin` header, if present, is in the `CORS_ORIGINS` allow-list."
**Follow-up:** What if `Origin` is absent? (Allowed, by design, for non-browser clients.)

### Q6. Why a transactional outbox for registration?
**Answer.** "Creating the user and publishing a Redis job are two systems. Writing an `OutboxEvent` in the same transaction guarantees the event exists if and only if the user does. A worker polls every 3 seconds and publishes to BullMQ using the outbox id as job id. Delivery is at-least-once."
**Follow-ups:** How do you avoid duplicate emails? (job id as idempotency key sent to the email API; depends on the provider.) What about dead letters? (Not confirmed.)

### Q7. What are the failure cases?
**Answer.** Cover: validation 422, duplicate 409, bad credentials 401, untrusted origin 403, rate limit 429, replayed refresh 401, DB errors 500 with a generic message. See section 7.

### Q8. How would you scale this?
**Answer.** "The API is stateless apart from the in-memory rate limiter, which I would move to Redis or a gateway. Refresh tokens are in PostgreSQL, so any instance can serve them. The `authenticate` DB lookup could be cached briefly in Redis, trading off immediacy."
**Warning:** current traffic, instance count, and deployment need your input: `[add your numbers]`.

### Q9. How is it tested?
**Answer.** "There is an integration test that logs in, refreshes, replays the old cookie, logs out and refreshes again. It needs PostgreSQL and is skipped otherwise. I would add tests for rate limiting, origin checks, expired JWTs, concurrent refresh, and the outbox."

### Q10. What would you improve?
**Answer.** Token family revocation on reuse, Redis rate limiting, per-account throttling, logout-all (the repository function exists), cleanup of expired tokens, timing-safe handling for unknown emails, password reset, email verification, fail-closed `authenticate`.

### Q11. What was your contribution?
**Answer.** `[add your exact contribution]`. Do not claim ownership of anything you did not build.

### Q12. Why argon2 and not bcrypt?
**Answer.** "argon2 is memory-hard, which makes GPU guessing more expensive." The project does not tune parameters (library defaults); say so if asked.

---

## 13. Quick revision sheet

### Flow in 7 steps

1. Request hits `helmet` → `cors` → `cookieParser` → request id → logger → JSON parser.
2. Router applies `authRateLimit` (register, login, refresh) and Zod validators (register, login).
3. Login: Origin check → find user → generic 401 on any problem → argon2 verify → sign JWT → store refresh hash → set cookie.
4. Protected call: `authenticate` verifies JWT, reloads user from DB, sets `req.user`.
5. Refresh: read cookie → one transaction: validate, revoke old, insert new → new JWT + new cookie.
6. Logout: revoke presented refresh token, clear cookie, always `200`.
7. Register: user + role + outbox event in one transaction → worker emails later.

### Components

- Controller: HTTP and cookie. Service: rules and tokens. Repository: Prisma and transactions. `token.ts`: crypto. `authenticate`: per-request check. Outbox + worker: async email.

### Data and state

- `RefreshToken`: Active → Revoked (rotation or logout) or Expired. No status column.
- `OutboxEvent`: Pending → Published (`publishedAt`).
- `User.status`: `ACTIVE` / `DISABLED`.

### Top failures and protections

| Failure | Protection |
|---|---|
| Brute force | 20 req / 15 min per IP (in memory) |
| DB leak | argon2 passwords, hashed refresh tokens |
| Stolen refresh token | Single use, atomic rotation (no family revoke) |
| CSRF | SameSite=Lax, Origin allow-list |
| Email enumeration | Same 401 message |
| Lost welcome email | Outbox + retry |

### Five key facts

1. Access JWT: HS256, 15 min default, issuer `backend-api`, audience `backend-api-client`.
2. Refresh token: 40 random bytes in hex, 7 days default, cookie `refreshToken`, stored as SHA-256.
3. Validation errors are HTTP **422**, not 400.
4. Rate limit: 20 requests per IP per 15 minutes, per process, covers register, login, refresh only.
5. Logout revokes only the presented refresh token. The access token lives on until it expires.

### Check your answers

**Quiz (try before reading answers):**
1. Where does the client receive the refresh token?
2. What stops two parallel refreshes both succeeding?
3. What does `authenticate` do besides verifying the JWT?
4. What happens if a request has no `Origin` header?
5. Why is the password hashed before the transaction in `createUser`?
6. What status does a failed validation return?

**Answers:**
1. Only in the HttpOnly `refreshToken` cookie.
2. A conditional `updateMany` (`revokedAt: null`, `expiresAt > now`); only one gets `count === 1`.
3. Reloads the user from the DB, rejects `DISABLED`, and replaces roles with current ones (falls back to token claims if the DB read throws).
4. It is allowed through.
5. To avoid holding a DB connection during the slow hash.
6. 422.

### 30-second interview summary

"Login checks the password with argon2 and returns a 15-minute JWT plus a 7-day opaque refresh token in an HttpOnly cookie. Only the token's hash is stored. Refresh rotates the token in one transaction, so each token is single use. `authenticate` re-checks the user in the database on every request. Credential routes are rate limited and cookie routes check Origin. Registration uses a transactional outbox so the welcome email is reliable. Known gaps: in-memory rate limiter, no reuse-detection family revoke, and the fail-open DB fallback."

---

## 14. Accuracy and open questions

| Open item | What would confirm it |
|---|---|
| BullMQ retry attempts, backoff, and dead-letter behavior for `USER_REGISTERED` jobs | `src/common/queue/bullmqQueue.service.ts` (`publish` options) |
| Whether `revokeAllUserTokens` is called anywhere (for example, admin disable) | Search `src/modules/admin/*` and the whole repo for the function name |
| Whether expired `RefreshToken` rows are ever deleted | Search for a cleanup job; check migrations and worker |
| Whether `req.ip` is correct in production (proxy settings) | Deployment config (`docs/operations/aws-deployment.md`, load balancer), and a `trust proxy` setting (none found in `src`) |
| Full list of redacted log keys | `src/common/logger.ts` (only the first paths were read) |
| argon2 parameters in use | argon2 package defaults for the installed version; no custom options are passed |
| Transaction isolation level of `rotateRefreshTokenAtomic` | Not set in code; PostgreSQL default applies. Confirm in Prisma/DB config |
| Metrics, tracing, alerting | Not found; confirm in infra or gateway config |
| Behavior of `AuthenticationError` (code `AUTHENTICATION_FAILED`) | Defined in `AppError.ts`; I did not see it used by this flow. Login uses `UnauthorizedError` |
| Exact CORS_ORIGINS and cookie `Secure` behavior in your environments | Your real `.env` per environment (I did not read it, to avoid exposing secrets) |
| Your personal contribution, traffic, team and incidents | You must supply these |
| Whether the integration test passes in your environment | Run `npm test` with PostgreSQL on port 5433 |
