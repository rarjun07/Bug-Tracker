"""Opt-in PostgreSQL tests. Run with --noconftest from an isolated directory.

No application imports or connections occur during collection.
"""

import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit

import pytest
from sqlalchemy import create_engine, event, text
from sqlalchemy.pool import NullPool

if os.environ.get("BUG_TRACKER_POSTGRES_TESTS") != "1":
    pytest.skip("PostgreSQL suite requires explicit opt-in", allow_module_level=True)



def require_url():
    if any(name.startswith("PG") for name in os.environ):
        pytest.fail("Remove libpq environment variables for this suite", pytrace=False)
    url = os.environ.get("BUG_TRACKER_TEST_DATABASE_URL", "")
    try:
        parsed = urlsplit(url)
        valid = (
            parsed.scheme in {"postgresql", "postgresql+psycopg"}
            and parsed.hostname == "127.0.0.1"
            and parsed.port == 55439
            and parsed.username == "bug_tracker_test"
            and parsed.path == "/bug_tracker_concurrency"
            and parsed.password
            and not parsed.query
            and not parsed.fragment
        )
    except ValueError:
        valid = False
    if not valid:
        pytest.fail("Set BUG_TRACKER_TEST_DATABASE_URL to the dedicated test endpoint", pytrace=False)
    # Construct the connection from validated fields, with hostaddr pinned separately.
    from sqlalchemy.engine import URL
    return URL.create("postgresql+psycopg", username="bug_tracker_test", password=unquote(parsed.password),
                      host="127.0.0.1", port=55439, database="bug_tracker_concurrency")


@dataclass
class Harness:
    engine: object
    sessions: object
    client_type: object
    app: object
    token: object
    users: list = field(default_factory=list)
    projects: list = field(default_factory=list)
    issues: list = field(default_factory=list)
    comments: list = field(default_factory=list)
    memberships: set = field(default_factory=set)
    project_keys: list = field(default_factory=list)
    user_names: list = field(default_factory=list)

    def seed(self):
        from app.models.user import User
        from app.models.project import Project, ProjectMember
        from app.models.issue import Issue

        suffix = uuid.uuid4().hex
        with self.sessions.begin() as db:
            users = [User(username=f"ct_{suffix}_{i}", email=f"ct_{suffix}_{i}@example.test",
                          hashed_password="unused-test-hash", is_active=True) for i in range(4)]
            db.add_all(users)
            db.flush()
            self.user_names.extend(u.username for u in users)
            project = Project(name="Concurrency test", key="T" + suffix[:9].upper(),
                              created_by_id=users[0].id, next_issue_number=2)
            db.add(project)
            db.flush()
            self.projects.append(project.id)
            self.project_keys.append(project.key)
            db.add_all(ProjectMember(project_id=project.id, user_id=u.id, role=role)
                       for u, role in zip(users, ["admin", "admin", "developer"]))
            issue = Issue(project_id=project.id, issue_number=1, title="Concurrency issue",
                          reporter_id=users[0].id, assignee_id=users[2].id)
            db.add(issue)
            db.flush()
            ids = [u.id for u in users], project.id, issue.id
            self.users.extend(ids[0])
            self.issues.append(ids[2])
            self.memberships.update((project.id, u.id) for u in users[:3])
        return ids

    def cleanup(self):
        try:
            with self.engine.begin() as conn:
                if self.projects:
                    # Lock parents and reject unknown children before any cascading deletion.
                    conn.execute(text("SELECT id FROM projects WHERE id = ANY(:ids) FOR UPDATE"), {"ids": self.projects}).all()
                    actual_issues = set(conn.execute(text("SELECT id FROM issues WHERE project_id = ANY(:ids) FOR UPDATE"), {"ids": self.projects}).scalars())
                    actual_comments = set(conn.execute(text("SELECT id FROM issue_comments WHERE issue_id = ANY(:ids) FOR UPDATE"), {"ids": list(actual_issues)}).scalars())
                    actual_members = set(conn.execute(text("SELECT project_id, user_id FROM project_members WHERE project_id = ANY(:ids) FOR UPDATE"), {"ids": self.projects}).all())
                    if not actual_issues <= set(self.issues) or not actual_comments <= set(self.comments) or not actual_members <= self.memberships:
                        raise RuntimeError("Untracked records in test projects")
                    if self.comments:
                        conn.execute(text("DELETE FROM issue_comments WHERE id = ANY(:ids)"), {"ids": self.comments})
                    if self.issues:
                        conn.execute(text("DELETE FROM issues WHERE id = ANY(:ids)"), {"ids": self.issues})
                    for project_id, user_id in self.memberships:
                        conn.execute(text("DELETE FROM project_members WHERE project_id = :p AND user_id = :u"), {"p": project_id, "u": user_id})
                    conn.execute(text("DELETE FROM projects WHERE id = ANY(:ids)"), {"ids": self.projects})
                if self.users:
                    # Users can be referenced outside the test projects. Refuse cleanup
                    # if deletion could cascade into or alter unrelated records.
                    for table, predicate in (
                        ("projects", "created_by_id = ANY(:users) AND NOT (id = ANY(:projects))"),
                        ("project_members", "user_id = ANY(:users) AND NOT (project_id = ANY(:projects))"),
                        ("issues", "(reporter_id = ANY(:users) OR assignee_id = ANY(:users)) AND NOT (project_id = ANY(:projects))"),
                        ("issue_comments", "author_id = ANY(:users) AND NOT (issue_id = ANY(:issues))"),
                    ):
                        found = conn.execute(text(f"SELECT 1 FROM {table} WHERE {predicate} LIMIT 1"),
                                             {"users": self.users, "projects": self.projects, "issues": self.issues}).first()
                        if found:
                            raise RuntimeError("Test user referenced by unrelated records")
                    conn.execute(text("DELETE FROM users WHERE id = ANY(:ids)"), {"ids": self.users})
        except Exception:
            pytest.fail(f"Cleanup refused or failed. Projects {self.projects}, keys {self.project_keys}, users {self.users}, issues {self.issues}, comments {self.comments}", pytrace=False)


@pytest.fixture(scope="session")
def isolated_app(tmp_path_factory):
    url = require_url()
    if any(name == "app" or name.startswith("app.") for name in __import__("sys").modules):
        pytest.fail("Run this module alone with --noconftest before importing app", pytrace=False)
    rendered = url.render_as_string(hide_password=False)
    patch = pytest.MonkeyPatch()
    patch.chdir(tmp_path_factory.mktemp("pg-isolated"))
    patch.setenv("DATABASE_URL", rendered)
    patch.setenv("PGHOSTADDR", "127.0.0.1")
    patch.setenv("JWT_SECRET_KEY", uuid.uuid4().hex + uuid.uuid4().hex)
    patch.setenv("RATE_LIMIT_HMAC_KEY", uuid.uuid4().hex)
    try:
        yield url
    finally:
        patch.undo()


@pytest.fixture
def harness(isolated_app):
    url = isolated_app
    engine = create_engine(url, poolclass=NullPool, hide_parameters=True,
                           connect_args={"hostaddr": "127.0.0.1", "connect_timeout": 5, "options": "-c lock_timeout=10000 -c statement_timeout=15000"})
    try:
        try:
            with engine.connect() as conn:
                row = conn.execute(text("SELECT current_database(), current_user, current_setting('server_version_num')::int, current_setting('transaction_isolation')")).one()
                revision = conn.execute(text("SELECT version_num FROM alembic_version")).scalars().all()
            if row[0] != "bug_tracker_concurrency" or row[1] != "bug_tracker_test" or not 160000 <= row[2] < 170000 or row[3] != "read committed" or revision != ["20261216_06"]:
                pytest.fail("Dedicated database identity, isolation or revision mismatch", pytrace=False)
        except Exception:
            pytest.fail("Could not verify dedicated PostgreSQL target", pytrace=False)

        from fastapi import Request
        from fastapi.testclient import TestClient
        from sqlalchemy.orm import sessionmaker
        from app.main import app
        from app.db.session import get_db
        from app.core.security import create_access_token

        sessions = sessionmaker(bind=engine, autoflush=False)

        def override_db(request: Request):
            with sessions() as db:
                label = request.headers.get("X-Concurrency-Worker")
                if label:
                    connection = db.connection()
                    connection.info["worker"] = label
                yield db

        app.dependency_overrides[get_db] = override_db
        h = Harness(engine, sessions, TestClient, app, create_access_token)
        try:
            yield h
        finally:
            app.dependency_overrides.pop(get_db, None)
            h.cleanup()
    finally:
        engine.dispose()


def safe_trace(exc):
    """Return code locations only. Exception text, source lines and locals may contain secrets."""
    chain = []
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        frames = []
        tb = exc.__traceback__
        while tb is not None:
            code = tb.tb_frame.f_code
            filename = code.co_filename.replace("\\", "/")
            name = filename.rsplit("/", 1)[-1]
            for package in ("app", "sqlalchemy", "starlette", "fastapi", "psycopg"):
                if f"/{package}/" in filename:
                    name = package + "/" + filename.rsplit(f"/{package}/", 1)[1]
                    break
            frames.append(f"{name}:{tb.tb_lineno} in {code.co_name}")
            tb = tb.tb_next
        chain.append({"type": type(exc).__name__, "frames": frames})
        exc = exc.__cause__ or exc.__context__
    return chain


def print_safe_trace(request_label, chain):
    print(f"Sanitized exception for {request_label}", flush=True)
    for index, entry in enumerate(chain, 1):
        print(f"Exception {index}: {entry['type']}", flush=True)
        for frame in entry["frames"]:
            print(f"  {frame}", flush=True)


def race(h, actors, requests, *, fail_after_clear=False, diagnose_role=False):
    """Run request 0 first, prove request 1 blocks on its project lock, then release."""
    acquired = threading.Event()
    release = threading.Event()
    second_started = threading.Event()
    start = threading.Barrier(2, timeout=8)
    pids = {}
    outcomes = {}
    evidence = {}
    diagnostics = {}
    original_handler = h.app.exception_handlers.get(Exception)
    original_stack = h.app.middleware_stack
    if diagnose_role:
        async def capture_error(request, exc):
            if request.headers.get("X-Concurrency-Worker") == "first" and request.method == "PATCH":
                diagnostics["first PATCH request"] = safe_trace(exc)
            return await original_handler(request, exc)
        h.app.exception_handlers[Exception] = capture_error
        h.app.middleware_stack = None

    def before(conn, cursor, statement, parameters, context, many):
        label = conn.info.get("worker")
        if label and "FOR UPDATE" in statement.upper() and "projects" in statement.lower():
            pids[label] = conn.connection.driver_connection.info.backend_pid
            if label == "second":
                second_started.set()

    def after(conn, cursor, statement, parameters, context, many):
        label = conn.info.get("worker")
        if label == "first" and "FOR UPDATE" in statement.upper() and "projects" in statement.lower() and not acquired.is_set():
            acquired.set()
            if not release.wait(12):
                raise RuntimeError("Lock release deadline exceeded")
        if fail_after_clear and label == "first" and statement.lstrip().lower().startswith("update issues"):
            evidence["assignment_update_completed"] = True
            try:
                conn.exec_driver_sql("SELECT 1 / 0")
            except Exception as exc:
                evidence["sqlstate"] = getattr(getattr(exc, "orig", None), "sqlstate", None)
                raise

    def worker(index, label):
        try:
            token = h.token(str(actors[index]))
            method, path, payload = requests[index]
            with h.client_type(h.app, raise_server_exceptions=False) as client:
                start.wait()
                if index and not acquired.wait(8):
                    raise RuntimeError("First worker did not acquire lock")
                response = client.request(method, path, json=payload,
                                          headers={"Authorization": f"Bearer {token}", "X-Concurrency-Worker": label})
                outcomes[label] = response.status_code
                if response.status_code == 201:
                    data = response.json()
                    if path.endswith("/comments"):
                        h.comments.append(data["id"])
                    elif path.endswith("/issues"):
                        h.issues.append(data["id"])
                    elif path.endswith("/members"):
                        h.memberships.add((int(path.split("/")[2]), data["user_id"]))
        except Exception as exc:
            diagnostics[label] = safe_trace(exc)
            outcomes[label] = "worker exception"

    event.listen(h.engine, "before_cursor_execute", before)
    event.listen(h.engine, "after_cursor_execute", after)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(worker, 0, "first"), pool.submit(worker, 1, "second")]
            try:
                assert acquired.wait(10), f"First lock not acquired; outcomes={outcomes}"
                assert second_started.wait(10), f"Second lock not attempted; outcomes={outcomes}"
                assert pids["first"] != pids["second"]
                deadline = time.monotonic() + 5
                with h.engine.connect() as observer:
                    observer_pid = observer.execute(text("SELECT pg_backend_pid() ")).scalar_one()
                    assert observer_pid not in pids.values()
                    while time.monotonic() < deadline:
                        blockers = observer.execute(text("SELECT pg_blocking_pids(:pid)"), {"pid": pids["second"]}).scalar_one()
                        if pids["first"] in blockers:
                            break
                        threading.Event().wait(0.02)
                    else:
                        pytest.fail("PostgreSQL blocking was not observed", pytrace=False)
            finally:
                release.set()
                start.abort()
            for future in futures:
                future.result(timeout=20)
    finally:
        release.set()
        event.remove(h.engine, "before_cursor_execute", before)
        event.remove(h.engine, "after_cursor_execute", after)
        if diagnose_role:
            h.app.exception_handlers[Exception] = original_handler
            h.app.middleware_stack = original_stack
    if diagnostics:
        for label, chain in diagnostics.items():
            print_safe_trace(label, chain)
        print(f"Request outcomes: {outcomes}", flush=True)
        pytest.fail("Request failed. See sanitized exception output above.", pytrace=False)
    assert set(outcomes) == {"first", "second"}, outcomes
    if fail_after_clear:
        assert evidence == {"assignment_update_completed": True, "sqlstate": "22012"}, evidence
    return outcomes


def snapshot(h, project_id):
    """Read committed state through a fresh connection after both requests end."""
    with h.engine.connect() as conn:
        members = dict(conn.execute(text(
            "SELECT user_id, role FROM project_members WHERE project_id = :p"
        ), {"p": project_id}).all())
        issues = dict(conn.execute(text(
            "SELECT id, assignee_id FROM issues WHERE project_id = :p"
        ), {"p": project_id}).all())
        comments = conn.execute(text(
            "SELECT c.content FROM issue_comments c JOIN issues i ON i.id = c.issue_id "
            "WHERE i.project_id = :p ORDER BY c.id"
        ), {"p": project_id}).scalars().all()
    return members, issues, comments


@pytest.mark.parametrize("first_method,second_method", [
    ("PATCH", "PATCH"), ("DELETE", "DELETE"), ("PATCH", "DELETE"),
])
@pytest.mark.parametrize("repetition", range(3))
def test_last_admin(harness, first_method, second_method, repetition):
    users, project, _ = harness.seed()
    path = f"/projects/{project}/members"
    def operation(method, user):
        return method, f"{path}/{user}", {"role": "viewer"} if method == "PATCH" else None
    result = race(harness, users[:2], [operation(first_method, users[0]), operation(second_method, users[1])])
    assert result == {"first": 200 if first_method == "PATCH" else 204, "second": 409}
    members, _, _ = snapshot(harness, project)
    assert members[users[1]] == "admin"
    assert sum(role == "admin" for role in members.values()) == 1
    assert members.get(users[0]) == ("viewer" if first_method == "PATCH" else None)


@pytest.mark.parametrize("repetition", range(3))
def test_duplicate_membership(harness, repetition):
    users, project, _ = harness.seed()
    with harness.sessions() as db:
        from app.models.user import User
        identity = db.get(User, users[3]).username
    request = ("POST", f"/projects/{project}/members", {"identity": identity, "role": "developer"})
    assert race(harness, users[:2], [request, request]) == {"first": 201, "second": 409}
    members, _, _ = snapshot(harness, project)
    assert members[users[3]] == "developer" and len(members) == 4


@pytest.mark.parametrize("first", ["remove", "role", "demote_actor"])
def test_membership_changes_recheck_state(harness, first):
    users, project, _ = harness.seed()
    path = f"/projects/{project}/members"
    remove = ("DELETE", f"{path}/{users[2]}", None)
    role = ("PATCH", f"{path}/{users[2]}", {"role": "viewer"})
    if first == "remove":
        result = race(harness, users[:2], [remove, role])
        assert result == {"first": 204, "second": 404}
    elif first == "role":
        result = race(harness, users[:2], [role, remove], diagnose_role=True)
        assert result == {"first": 200, "second": 204}
    else:
        demote = ("PATCH", f"{path}/{users[1]}", {"role": "viewer"})
        result = race(harness, users[:2], [demote, remove])
        assert result == {"first": 200, "second": 403}
    members, issues, _ = snapshot(harness, project)
    if first == "demote_actor":
        assert members[users[1]] == "viewer" and members[users[2]] == "developer"
    else:
        assert users[2] not in members and all(a != users[2] for a in issues.values())


@pytest.mark.parametrize("create", [False, True])
@pytest.mark.parametrize("remove_first", [False, True])
@pytest.mark.parametrize("repetition", range(3))
def test_assignment_vs_removal(harness, create, remove_first, repetition):
    users, project, issue = harness.seed()
    # A second project is a control for the same assignee.
    from app.models.project import Project, ProjectMember
    from app.models.issue import Issue
    with harness.sessions.begin() as db:
        other = Project(name="Control", key="T" + uuid.uuid4().hex[:9].upper(), created_by_id=users[0], next_issue_number=2)
        db.add(other)
        db.flush()
        db.add_all([ProjectMember(project_id=other.id, user_id=users[0], role="admin"),
                    ProjectMember(project_id=other.id, user_id=users[2], role="developer")])
        control = Issue(project_id=other.id, issue_number=1, title="Control", reporter_id=users[0], assignee_id=users[2])
        db.add(control)
        db.flush()
        other_id = other.id
        harness.projects.append(other_id)
        harness.project_keys.append(other.key)
        harness.issues.append(control.id)
        harness.memberships.update((other_id, u) for u in (users[0], users[2]))
    assign = ("POST", f"/projects/{project}/issues", {"title": "New", "assignee_id": users[2]}) if create else (
        "PATCH", f"/projects/{project}/issues/{issue}", {"assignee_id": users[2]})
    remove = ("DELETE", f"/projects/{project}/members/{users[2]}", None)
    if remove_first:
        result = race(harness, [users[0], users[1]], [remove, assign])
        assert result == {"first": 204, "second": 422}
    else:
        result = race(harness, [users[1], users[0]], [assign, remove])
        assert result == {"first": 201 if create else 200, "second": 204}
    members, issues, _ = snapshot(harness, project)
    assert users[2] not in members and all(a != users[2] for a in issues.values())
    assert len(issues) == (2 if create and not remove_first else 1)
    control_members, control_issues, _ = snapshot(harness, other_id)
    assert control_members[users[2]] == "developer" and list(control_issues.values()) == [users[2]]


@pytest.mark.parametrize("remove", [False, True])
@pytest.mark.parametrize("change_first", [False, True])
@pytest.mark.parametrize("repetition", range(3))
def test_comment_vs_membership(harness, remove, change_first, repetition):
    users, project, issue = harness.seed()
    comment = ("POST", f"/projects/{project}/issues/{issue}/comments", {"content": "Concurrent comment"})
    change = ("DELETE" if remove else "PATCH", f"/projects/{project}/members/{users[2]}",
              None if remove else {"role": "viewer"})
    if change_first:
        result = race(harness, [users[0], users[2]], [change, comment])
        assert result == {"first": 204 if remove else 200, "second": 404 if remove else 403}
    else:
        result = race(harness, [users[2], users[0]], [comment, change])
        assert result == {"first": 201, "second": 204 if remove else 200}
    members, _, comments = snapshot(harness, project)
    assert members.get(users[2]) == (None if remove else "viewer")
    assert comments == ([] if change_first else ["Concurrent comment"])


def test_rollback_releases_lock(harness):
    users, project, issue = harness.seed()
    remove = ("DELETE", f"/projects/{project}/members/{users[2]}", None)
    comment = ("POST", f"/projects/{project}/issues/{issue}/comments", {"content": "After rollback"})
    result = race(harness, [users[0], users[2]], [remove, comment], fail_after_clear=True)
    assert result == {"first": 500, "second": 201}
    members, issues, comments = snapshot(harness, project)
    assert members[users[2]] == "developer" and issues[issue] == users[2]
    assert comments == ["After rollback"]
