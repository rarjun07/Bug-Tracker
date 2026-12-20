from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.exc import OperationalError

from app.main import app


def register_user(client: TestClient, username: str) -> tuple[dict, dict[str, str]]:
    response = client.post(
        "/auth/register",
        json={
            "username": username,
            "email": f"{username}@example.com",
            "password": "secure-password-123",
        },
    )
    assert response.status_code == 202, response.text
    login = client.post(
        "/auth/token",
        data={"username": username, "password": "secure-password-123"},
    )
    assert login.status_code == 200, login.text
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    user = client.get("/auth/me", headers=headers).json()
    return user, headers


def create_project(client: TestClient, headers: dict[str, str], key: str = "TEAM") -> dict:
    response = client.post(
        "/projects", json={"name": "Team project", "key": key}, headers=headers
    )
    assert response.status_code == 201, response.text
    return response.json()


def add_member(
    client: TestClient,
    project_id: int,
    headers: dict[str, str],
    username: str,
    role: str = "developer",
) -> None:
    response = client.post(
        f"/projects/{project_id}/members",
        json={"identity": username, "role": role},
        headers=headers,
    )
    assert response.status_code == 201, response.text


def create_issue(
    client: TestClient,
    project_id: int,
    headers: dict[str, str],
    assignee_id: int | None = None,
) -> dict:
    response = client.post(
        f"/projects/{project_id}/issues",
        json={"title": "Assignment integrity", "assignee_id": assignee_id},
        headers=headers,
    )
    assert response.status_code == 201, response.text
    return response.json()


def test_member_mutations_require_admin_and_reject_duplicates(client: TestClient) -> None:
    _, admin_headers = register_user(client, "admin")
    developer, developer_headers = register_user(client, "developer")
    project = create_project(client, admin_headers)
    project_id = project["id"]
    add_member(client, project_id, admin_headers, "developer")

    duplicate = client.post(
        f"/projects/{project_id}/members",
        json={"identity": "developer", "role": "viewer"},
        headers=admin_headers,
    )
    assert duplicate.status_code == 409

    assert client.post(
        f"/projects/{project_id}/members",
        json={"identity": "admin", "role": "admin"},
        headers=developer_headers,
    ).status_code == 403
    assert client.patch(
        f"/projects/{project_id}/members/{developer['id']}",
        json={"role": "admin"},
        headers=developer_headers,
    ).status_code == 403
    assert client.delete(
        f"/projects/{project_id}/members/{developer['id']}", headers=developer_headers
    ).status_code == 403

    changed = client.patch(
        f"/projects/{project_id}/members/{developer['id']}",
        json={"role": "viewer"},
        headers=admin_headers,
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["role"] == "viewer"
    assert client.delete(
        f"/projects/{project_id}/members/{developer['id']}", headers=admin_headers
    ).status_code == 204


def test_last_admin_is_protected_and_creator_is_not_permanent_admin(
    client: TestClient,
) -> None:
    creator, creator_headers = register_user(client, "creator")
    second_admin, second_admin_headers = register_user(client, "secondadmin")
    project = create_project(client, creator_headers)
    project_id = project["id"]
    add_member(client, project_id, creator_headers, "secondadmin", "admin")

    demote_creator = client.patch(
        f"/projects/{project_id}/members/{creator['id']}",
        json={"role": "viewer"},
        headers=second_admin_headers,
    )
    assert demote_creator.status_code == 200, demote_creator.text
    assert demote_creator.json()["role"] == "viewer"
    assert client.delete(
        f"/projects/{project_id}/members/{creator['id']}", headers=second_admin_headers
    ).status_code == 204

    members = client.get(
        f"/projects/{project_id}/members", headers=second_admin_headers
    ).json()
    assert [member["user_id"] for member in members] == [second_admin["id"]]
    assert members[0]["role"] == "admin"

    assert client.patch(
        f"/projects/{project_id}/members/{second_admin['id']}",
        json={"role": "developer"},
        headers=second_admin_headers,
    ).status_code == 409
    assert client.delete(
        f"/projects/{project_id}/members/{second_admin['id']}", headers=second_admin_headers
    ).status_code == 409


def test_member_removal_unassigns_only_project_issues_and_preserves_comments(
    client: TestClient,
) -> None:
    _, owner_headers = register_user(client, "owner")
    member, _ = register_user(client, "worker")
    project_a = create_project(client, owner_headers, "TEAM")
    project_b = create_project(client, owner_headers, "OTHER")
    add_member(client, project_a["id"], owner_headers, "worker")
    add_member(client, project_b["id"], owner_headers, "worker")
    issue_a = create_issue(client, project_a["id"], owner_headers, member["id"])
    issue_b = create_issue(client, project_b["id"], owner_headers, member["id"])
    issue_a_url = f"/projects/{project_a['id']}/issues/{issue_a['id']}"
    comments_url = f"{issue_a_url}/comments"
    comment = client.post(
        comments_url,
        json={"content": "Keep this discussion"},
        headers=owner_headers,
    )
    assert comment.status_code == 201

    removed = client.delete(
        f"/projects/{project_a['id']}/members/{member['id']}", headers=owner_headers
    )
    assert removed.status_code == 204

    issue_a_after = client.get(issue_a_url, headers=owner_headers).json()
    issue_b_after = client.get(
        f"/projects/{project_b['id']}/issues/{issue_b['id']}", headers=owner_headers
    ).json()
    assert issue_a_after["assignee_id"] is None
    assert issue_a_after["title"] == issue_a["title"]
    assert issue_b_after["assignee_id"] == member["id"]
    assert [item["content"] for item in client.get(comments_url, headers=owner_headers).json()] == [
        "Keep this discussion"
    ]


def test_issue_assignment_rejects_nonmember_on_create_and_update(client: TestClient) -> None:
    _, owner_headers = register_user(client, "owner")
    outsider, _ = register_user(client, "outsider")
    project = create_project(client, owner_headers)
    issue = create_issue(client, project["id"], owner_headers)

    create_response = client.post(
        f"/projects/{project['id']}/issues",
        json={"title": "Invalid assignee", "assignee_id": outsider["id"]},
        headers=owner_headers,
    )
    assert create_response.status_code == 422
    update_response = client.patch(
        f"/projects/{project['id']}/issues/{issue['id']}",
        json={"assignee_id": outsider["id"]},
        headers=owner_headers,
    )
    assert update_response.status_code == 422


def test_comment_authorization_tracks_role_changes_and_member_removal(
    client: TestClient,
) -> None:
    worker, worker_headers = register_user(client, "worker")
    _, owner_headers = register_user(client, "owner")
    project = create_project(client, owner_headers)
    add_member(client, project["id"], owner_headers, "worker", "developer")
    issue = create_issue(client, project["id"], owner_headers)
    comments_url = f"/projects/{project['id']}/issues/{issue['id']}/comments"

    allowed = client.post(
        comments_url,
        json={"content": "Developer can comment"},
        headers=worker_headers,
    )
    assert allowed.status_code == 201, allowed.text

    demoted = client.patch(
        f"/projects/{project['id']}/members/{worker['id']}",
        json={"role": "viewer"},
        headers=owner_headers,
    )
    assert demoted.status_code == 200
    denied_after_demotion = client.post(
        comments_url,
        json={"content": "Viewer cannot comment"},
        headers=worker_headers,
    )
    assert denied_after_demotion.status_code == 403

    promoted = client.patch(
        f"/projects/{project['id']}/members/{worker['id']}",
        json={"role": "developer"},
        headers=owner_headers,
    )
    assert promoted.status_code == 200
    assert client.delete(
        f"/projects/{project['id']}/members/{worker['id']}", headers=owner_headers
    ).status_code == 204

    denied_after_removal = client.post(
        comments_url,
        json={"content": "Former member cannot comment"},
        headers=worker_headers,
    )
    assert denied_after_removal.status_code == 404
    saved_comments = client.get(comments_url, headers=owner_headers)
    assert saved_comments.status_code == 200
    assert [comment["content"] for comment in saved_comments.json()] == [
        "Developer can comment"
    ]


def test_member_removal_rolls_back_assignment_clear_if_membership_delete_fails(
    client: TestClient, db_session
) -> None:
    member, _ = register_user(client, "worker")
    _, owner_headers = register_user(client, "owner")
    project = create_project(client, owner_headers)
    add_member(client, project["id"], owner_headers, "worker")
    issue = create_issue(client, project["id"], owner_headers, member["id"])
    engine = db_session.get_bind()

    def fail_membership_delete(_conn, _cursor, statement, _parameters, _context, _many):
        if statement.lstrip().lower().startswith("delete from project_members"):
            raise OperationalError(statement, {}, RuntimeError("forced test failure"))

    event.listen(engine, "before_cursor_execute", fail_membership_delete)
    try:
        with TestClient(app, raise_server_exceptions=False) as isolated_client:
            response = isolated_client.delete(
                f"/projects/{project['id']}/members/{member['id']}", headers=owner_headers
            )
    finally:
        event.remove(engine, "before_cursor_execute", fail_membership_delete)

    assert response.status_code == 500
    members = client.get(f"/projects/{project['id']}/members", headers=owner_headers).json()
    assert member["id"] in [item["user_id"] for item in members]
    remaining_issue = client.get(
        f"/projects/{project['id']}/issues/{issue['id']}", headers=owner_headers
    ).json()
    assert remaining_issue["assignee_id"] == member["id"]


def test_member_removal_rolls_back_when_assignment_clear_fails(client: TestClient, db_session) -> None:
    member, _ = register_user(client, "worker")
    _, owner_headers = register_user(client, "owner")
    project = create_project(client, owner_headers)
    add_member(client, project["id"], owner_headers, "worker")
    issue = create_issue(client, project["id"], owner_headers, member["id"])
    engine = db_session.get_bind()

    def fail_issue_update(_conn, _cursor, statement, _parameters, _context, _many):
        if statement.lstrip().lower().startswith("update issues"):
            raise OperationalError(statement, {}, RuntimeError("forced test failure"))

    event.listen(engine, "before_cursor_execute", fail_issue_update)
    try:
        with TestClient(app, raise_server_exceptions=False) as isolated_client:
            response = isolated_client.delete(
                f"/projects/{project['id']}/members/{member['id']}", headers=owner_headers
            )
    finally:
        event.remove(engine, "before_cursor_execute", fail_issue_update)

    assert response.status_code == 500
    members = client.get(f"/projects/{project['id']}/members", headers=owner_headers).json()
    assert member["id"] in [item["user_id"] for item in members]
    remaining_issue = client.get(
        f"/projects/{project['id']}/issues/{issue['id']}", headers=owner_headers
    ).json()
    assert remaining_issue["assignee_id"] == member["id"]
