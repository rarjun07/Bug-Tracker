# Bug Tracker

A Jira inspired issue tracker built with a FastAPI backend, PostgreSQL database, and React frontend. The project follows the mentor's 14 day outline, with each day's work reviewed and committed before the next day starts.

## Planned milestones

| Day | Scope |
| --- | --- |
| 1 | FastAPI project setup, PostgreSQL connection, SQLAlchemy base, and environment configuration |
| 2 | User model, JWT authentication, password hashing, and auth dependencies |
| 3 | Projects and team membership APIs |
| 4 | Issue models and CRUD APIs |
| 5 | React issue creation and listing |
| 6 | Responsive dashboard layout |
| 7 | API verification and refactoring |
| 8 | Drag and drop Kanban board |
| 9 | Issue comments and collaboration |
| 10 | Filtering and search |
| 11 | Edit/delete authorization and roles |
| 12 | Backend deployment |
| 13 | UI polish and documentation |
| 14 | Final verification and demo |

## Run locally

You need Python 3.11 or newer, Node.js with npm, and Docker Compose.

1. Create the backend environment file and generate a private JWT key:

   ```bash
   cp .env.example .env
   openssl rand -hex 32
   ```

   Paste the generated value into `JWT_SECRET_KEY` in `.env`.
2. Start the local PostgreSQL database:

   ```bash
   docker compose up -d db
   ```
3. Install backend packages, apply migrations, and start FastAPI from the repository root:

   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   alembic -c backend/alembic.ini upgrade head
   uvicorn app.main:app --reload --app-dir backend
   ```
4. In a second terminal, start React:

   ```bash
   cd frontend
   npm install
   npm run dev
   ```

Open the frontend at `http://localhost:5173` and the API reference at `http://localhost:8000/docs`. Set `VITE_API_URL` in `frontend/.env` to change the frontend's API address; `FRONTEND_ORIGIN` in the root `.env` controls allowed browser origins and can contain comma-separated origins. Create the first project with `POST /projects` in the API reference after signing in; use its **Authorize** button with the access token from `POST /auth/token`.

## Authentication security configuration

Copy the safe defaults from `.env.example`; never commit `.env` or place secrets in frontend variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AUTH_LOGIN_RATE_LIMIT` | `10` | Login requests allowed per client IP in one window |
| `AUTH_LOGIN_RATE_WINDOW_SECONDS` | `900` | Login window length in seconds |
| `AUTH_REGISTRATION_RATE_LIMIT` | `10` | Registration requests allowed per client IP in one window |
| `AUTH_REGISTRATION_RATE_WINDOW_SECONDS` | `3600` | Registration window length in seconds |
| `RATE_LIMIT_HMAC_KEY` | empty | Optional dedicated secret (at least 32 characters) for keyed rate-limit bucket identifiers; if empty, `JWT_SECRET_KEY` is used |
| `TRUSTED_PROXY_CIDRS` | empty | Comma-separated proxy IPs/CIDRs allowed to supply `X-Forwarded-For` |
| `REGISTRATION_ENABLED` | `true` | Set to `false` to disable public account creation |
| `ENABLE_HSTS` | `false` | Set to `true` only when clients access the service exclusively over HTTPS |

Rate limits use atomic counters stored in the configured application database. A shared database alone does not guarantee shared enforcement: every application instance using it must have identical effective `RATE_LIMIT_HMAC_KEY`, `AUTH_LOGIN_RATE_LIMIT`, `AUTH_LOGIN_RATE_WINDOW_SECONDS`, `AUTH_REGISTRATION_RATE_LIMIT`, and `AUTH_REGISTRATION_RATE_WINDOW_SECONDS` settings. Different HMAC keys produce different bucket identifiers; different thresholds or windows can make enforcement inconsistent across instances. When `RATE_LIMIT_HMAC_KEY` is empty, the effective key is `JWT_SECRET_KEY`, which must also be identical on every instance. Keep the dedicated HMAC key stable across instances and restarts. Login limits may be 1–1,000 requests per 1–86,400 seconds; registration limits may be 1–100 requests per 1–604,800 seconds. Each endpoint has a separate fixed-window counter; requests around a window boundary can use some of both adjacent windows. Limits are per client IP, so a shared office/NAT can use a higher configured allowance if needed. If the database/rate-limit store is unavailable, auth requests fail closed with `503`; the app does not silently remove protection. Clients over the limit receive `429` and `Retry-After`.

Bucket identifiers use HMAC-SHA-256 with a domain-specific purpose prefix, so the database does not contain raw client IP addresses and guessing an address offline requires the server-side key. This reduces exposure but does not guarantee anonymity. Set `RATE_LIMIT_HMAC_KEY` to a dedicated random secret of at least 32 characters; when it is empty, the app uses the existing `JWT_SECRET_KEY`, which must also be at least 32 characters. Rotating the effective key changes bucket identifiers and effectively resets active rate-limit counters; old rows expire through normal bucket cleanup. Keep one identical effective key across all instances sharing the limiter database.

The app uses the direct peer address by default and ignores forwarded address headers. If a reverse proxy is in front, configure `TRUSTED_PROXY_CIDRS` with only that proxy's known source IPs/CIDRs. The app then walks the forwarded chain from the nearest hop and skips trusted proxies to find the originating address. Do not set this to `*` or include networks from which untrusted clients can connect. If the hosting provider does not publish stable proxy ranges, leave the setting empty; rate limits may then group users behind the same proxy address. Keep the app origin inaccessible except through the trusted proxy when enabling this setting.

Responses include `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy`, and a CSP. JSON/API routes use a restrictive no-content policy. `/docs`, `/redoc`, and the Swagger redirect use a docs-specific policy that permits the FastAPI documentation assets and inline bootstrap script; this compatibility exception is not applied to API responses. HSTS is omitted unless `ENABLE_HSTS=true`; enable it only after HTTPS is enforced end to end for the public host. The React frontend is hosted separately, so its page CSP must be configured by its frontend host.

The browser currently stores the short-lived JWT in `localStorage` and sends it as a bearer token. This preserves the existing API and frontend flow but means any successful script injection could read the token. Cookie authentication was not partially introduced: a complete migration needs coordinated cookie issuance, CORS credential settings, CSRF protection, frontend request changes, and local/production HTTPS decisions. Login failures for unknown users, incorrect passwords, and inactive accounts all use the same generic `401` response. The configured security headers also apply to handled errors and generated internal-server-error responses.

`POST /auth/register` returns the same generic `202` response for a newly created account and a duplicate username/email, so the response does not identify which account detail was already in use. Clients should continue to the sign-in screen rather than expecting a user object from registration. The current frontend does not depend on the previous response body.

For production, set `DATABASE_URL`, a strong private `JWT_SECRET_KEY` (at least 32 characters), the exact deployed `FRONTEND_ORIGIN`, and preferably a separate random `RATE_LIMIT_HMAC_KEY` (at least 32 characters). The app rejects startup if neither secret can provide a 32-character HMAC key. Choose explicit rate limits within the documented bounds. Set `REGISTRATION_ENABLED=false` when public sign-up should be closed. Set `TRUSTED_PROXY_CIDRS` only after confirming the proxy's source ranges and network access rules. Apply the new rate-limit table with the documented Alembic upgrade command before starting the updated application.

## Features and project roles

- Project scoped issues with types, priorities, statuses, and team assignments.
- Search, filtering, pagination, Kanban status updates, and threaded issue discussion.
- Project roles:

  | Role | Issue access |
  | --- | --- |
  | Admin | Create, edit, comment, and delete issues; manage project members |
  | Developer | Create and edit issues, update status, and comment |
  | Viewer | Read issues and discussions |

Issue create, update, delete, and comment permissions are checked by the API as well as reflected in the interface.

## Day 1: local setup

Requirements: Python 3.11+, Docker Compose, and Git.

1. Copy `.env.example` to `.env`.
2. Create and activate a virtual environment, then install dependencies:

   ```bash
   python -m venv .venv
   source .venv/bin/activate
   pip install -r requirements.txt
   ```

3. Start PostgreSQL:

   ```bash
   docker compose up -d db
   ```

4. From the repository root, run the API:

   ```bash
   uvicorn app.main:app --reload --app-dir backend
   ```

5. Open `http://127.0.0.1:8000/docs`. The health endpoints are `/health` and `/health/db`.

SQLAlchemy is configured for PostgreSQL and the shared declarative base is in place. Alembic configuration and the initial user schema migration were added with Day 2.

## Day 2: accounts and authentication

Before starting the API, set a private JWT signing key in `.env`. Generate one with:

```bash
openssl rand -hex 32
```

Paste the output as `JWT_SECRET_KEY` in `.env`. Then apply the user schema migration:

```bash
alembic -c backend/alembic.ini upgrade head
```

The authentication routes are `POST /auth/register`, `POST /auth/token`, and `GET /auth/me`. Registration accepts JSON; token login accepts OAuth2 form fields (`username` may contain a username or email, plus `password`). Protected routes can use the `get_current_user` dependency. Passwords are stored as Argon2 hashes, and only a user's public fields are returned by the API.

## Day 3: projects and teams

Create a project with `POST /projects` using a name, uppercase project key, and optional description. The creator is automatically added as a project admin. `created_by_id` records who originally created the project; current administrative permissions come from the member's current `role`. Another admin may demote or remove the original creator as long as at least one admin remains. Project admins can list, add, update the role of, and remove team members using `/projects/{project_id}/members`. Roles are `admin`, `developer`, and `viewer`, and every project must retain at least one admin. Removing a member also clears that user's assignments from issues in that project in the same transaction; issues and their comments remain.

Membership changes and issue creation or updates that can change assignments use a project-level database lock before rechecking the acting member's access. PostgreSQL uses a row lock on the project. SQLite, used by the isolated test suite, uses a no-op project-row update because SQLite does not implement `SELECT FOR UPDATE`; SQLite may serialize writers database-wide. This application lock coordinates these application paths, while PostgreSQL concurrency behavior still requires verification in an isolated PostgreSQL environment.

Apply the project and membership schema after pulling Day 3:

```bash
alembic -c backend/alembic.ini upgrade head
```

## Day 4: issue tracking

Issues are scoped to a project and receive sequential keys such as `APP-1`. Issue routes support create, list, detail, update, and delete operations under `/projects/{project_id}/issues`. Issue fields include type (`bug`, `task`, `feature`), status (`todo`, `in_progress`, `done`), priority (`low`, `medium`, `high`, `urgent`), reporter, and optional assignee. Assignees must already belong to the project. Current role permissions are described under [Features and project roles](#features-and-project-roles). Apply the issue schema with `alembic -c backend/alembic.ini upgrade head`.

Project members can retrieve complete issue totals for a dashboard with `GET /projects/{project_id}/issues/stats`. It returns project-wide counts without pagination:

```json
{
  "total": 12,
  "status_counts": {
    "todo": 4,
    "in_progress": 5,
    "done": 3
  }
}
```

The endpoint uses the same project membership access rule as issue listing; viewers can read these statistics, and non-members receive `404`. Empty projects return zero for `total` and each status count. The regular issue-list endpoint and its `X-Total-Count` pagination behavior are unchanged.

## Day 5: React issue workspace

The frontend lives in `frontend/`. Start it with `cd frontend && npm install && npm run dev`; it expects the FastAPI API at `http://localhost:8000` by default. Set `VITE_API_URL` in a frontend `.env` file to change that address. The backend allows the local Vite origin (`http://localhost:5173`) through CORS by default; change `FRONTEND_ORIGIN` in the backend `.env` when the frontend runs elsewhere.

The workspace supports account registration and sign-in, project selection, issue creation, and an issue list with live search. Create the first project from the backend Swagger docs at `http://localhost:8000/docs` after signing in; project creation UI is outside the Day 5 scope.

## Day 6: project dashboard and responsive layout

The `/dashboard` page shows complete project-wide totals and status counts, plus priority breakdowns for the latest 100 issues, recently created issues, and the project team. If a dashboard request fails, the page shows the error and a retry action. Switch between Dashboard and Issues in the sidebar; the selected project is remembered in the browser. The sidebar collapses on smaller screens, issue tables scroll horizontally, and dashboard panels stack for mobile layouts.

## Day 7: API checks and refactoring

Install the development dependencies and run the API suite from the repository root:

```bash
pip install -r requirements-dev.txt
python -m pytest
```

The API tests use a temporary SQLite database and cover registration, login, project membership, issue CRUD, sequential issue keys, membership boundaries, server-side filtering and pagination, and viewer permissions. They do not need the local PostgreSQL container.

## Day 8: Kanban board

The Kanban view groups project issues by status. Admins and developers can drag cards or choose a status; viewers see the board in read-only mode.

## Day 9: issue discussion

Issue discussions support top-level comments and one level of threaded replies. Project members can read comments; admins and developers can post and reply.

## Day 10: search and filters

The Issues view supports server-side search by issue key, title, and description; filters by status, type, priority, and assignee; sort order; and paginated results. The Kanban view applies filters and shows up to 100 matching issues.

## Day 11: edit/delete authorization

The backend enforces role permissions for issue creation, updates, comments, and deletion. Admins and developers can create and update issues and comment; only admins can delete issues. Viewers can read issues and discussions.

## Day 12: deploy the backend to Railway

The root `Dockerfile` packages the FastAPI service. Railway detects it automatically when the repository is deployed as a service. The container listens on Railway's `PORT`, runs as a non-root user, and accepts both Railway's standard PostgreSQL URLs and the local `postgresql+psycopg://` URL.

1. In Railway, create a project from the `rarjun07/Bug-Tracker` GitHub repository and add a PostgreSQL service. If you name the database service something other than `Postgres`, use that service name in the variable reference below.
2. Add these variables to the backend service:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `JWT_SECRET_KEY` | A new secret from `openssl rand -hex 32` |
   | `APP_ENV` | `production` |
   | `FRONTEND_ORIGIN` | The exact deployed frontend origin, such as `https://your-app.example` |
   | `ENABLE_HSTS` | `true` after HTTPS is enforced for the public service |

   Keep secrets in Railway variables; do not commit them to this repository. For local browser access while developing, `FRONTEND_ORIGIN` can contain comma-separated origins such as `https://your-app.example,http://localhost:5173`.
3. Set the backend service's pre-deploy command to `alembic -c backend/alembic.ini upgrade head`. This applies all pending schema changes, including the shared auth rate-limit table. Railway runs it before the new application starts; a failed migration stops that deployment.
4. Set the healthcheck path to `/health`, then generate a public domain in the service's Networking settings.
5. Open `https://<your-backend-domain>/health` and `/health/db`. Both should return `200`; `/health/db` also confirms the managed database connection. `/docs` serves the API reference.

Railway deployment references: [Dockerfiles](https://docs.railway.com/builds/dockerfiles), [pre-deploy commands](https://docs.railway.com/deployments/pre-deploy-command), [healthchecks](https://docs.railway.com/deployments/healthchecks), and [PostgreSQL](https://docs.railway.com/databases/postgresql).

## Day 14: final verification and demo

Run the API checks and build the frontend before presenting:

```bash
python3 -m pip install -r requirements-dev.txt
python3 -m pytest
cd frontend
npm run build
```

Suggested demo flow:

1. Register the project admin account, then create a project with `POST /projects` from `/docs`.
2. Register a developer account in a second browser session and add it to the project with `POST /projects/{project_id}/members` using role `developer`.
3. Sign in as the admin, create an issue, assign it to the developer, then search and filter it from the Issues page.
4. Move it across statuses in Kanban, open its discussion, and add a comment.
5. Add a viewer account, sign in as that user, and show that issues and discussion are readable while editing controls are hidden and write requests are rejected by the API. Use a second browser session for the viewer account too.

The API checks use SQLite for an isolated local database. For a local demo, use the PostgreSQL and app setup in [Run locally](#run-locally). A hosted demo requires completing the Railway setup above and setting `VITE_API_URL` to the backend's public URL.

## Screenshots

### Login Page

Sign in to access your project workspace.

![Login Page](docs/screenshots/login.png)

### Registration Page

Create an account to join the workspace.

![Registration Page](docs/screenshots/register.png)

### Dashboard

View project-wide issue totals, status breakdowns, and team activity.

![Project dashboard](docs/screenshots/dashboard.png)

### Issues Page

Browse and filter project issues, including their status, priority, and assignee.

![Issues Page](docs/screenshots/issues.png)

### Kanban Board

Organize issues by status and move work between columns.

![Project Kanban board](docs/screenshots/kanban.png)

### Issue Discussion

Read and contribute to an issue's threaded discussion.

![Issue discussion](docs/screenshots/discussion.png)

## Project layout

```text
backend/app/
  core/       settings
  db/         SQLAlchemy base, engine, and session dependency
  models/     users, projects, memberships, and issues
  schemas/    request and response models
  api/        authentication, project, and issue routes
  main.py     FastAPI app and health endpoints
backend/alembic/ database migration history
frontend/     React + TypeScript + Vite issue workspace
compose.yaml  local PostgreSQL service
Dockerfile   production FastAPI container
.env.example safe local backend configuration template
```
