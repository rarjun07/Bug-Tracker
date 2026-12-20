from typing import Annotated

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from jwt.exceptions import InvalidTokenError
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from app.core.security import get_jwt_secret_key
from app.db.session import get_db
from app.models.project import Project, ProjectMember
from app.models.user import User

oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/auth/token")
DbSession = Annotated[Session, Depends(get_db)]


def get_current_user(token: Annotated[str, Depends(oauth2_scheme)], db: DbSession) -> User:
    credentials_error = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )
    secret_key = get_jwt_secret_key()

    try:
        payload = jwt.decode(token, secret_key, algorithms=["HS256"])
        subject = payload.get("sub")
        if not isinstance(subject, str):
            raise credentials_error
        user_id = int(subject)
    except (InvalidTokenError, ValueError, TypeError):
        raise credentials_error from None

    user = db.scalar(select(User).where(User.id == user_id))
    if user is None:
        raise credentials_error
    if not user.is_active:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Inactive user")
    return user


def get_project_member(
    project_id: int,
    db: DbSession,
    current_user: Annotated[User, Depends(get_current_user)],
) -> ProjectMember:
    member = db.scalar(
        select(ProjectMember).where(
            ProjectMember.project_id == project_id,
            ProjectMember.user_id == current_user.id,
        )
    )
    if member is None:
        # Hide projects from users who have not been added to their team.
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")
    return member


def get_project_admin(
    db: DbSession,
    member: Annotated[ProjectMember, Depends(get_project_member)],
) -> ProjectMember:
    member = _lock_and_reload_project_member(db, member.project_id, member.user_id)
    if member.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Project admin role required",
        )
    return member


def get_project_member_for_write(
    project_id: int,
    db: DbSession,
    current_user: Annotated[User, Depends(get_current_user)],
) -> ProjectMember:
    """Lock the project before rechecking membership for issue mutations."""
    return _lock_and_reload_project_member(db, project_id, current_user.id)


def _lock_and_reload_project_member(
    db: Session, project_id: int, user_id: int
) -> ProjectMember:
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        locked_project_id = db.scalar(
            select(Project.id)
            .where(Project.id == project_id)
            .with_for_update()
        )
    elif dialect == "sqlite":
        # SQLite ignores SELECT FOR UPDATE. This no-op write obtains SQLite's
        # database writer lock before membership reads and mutations.
        locked_project_id = db.scalar(
            update(Project)
            .where(Project.id == project_id)
            .values(id=Project.id)
            .returning(Project.id)
        )
    else:
        raise RuntimeError(f"Unsupported project-lock database dialect: {dialect}")

    if locked_project_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")

    member = db.scalar(
        select(ProjectMember)
        .where(
            ProjectMember.project_id == project_id,
            ProjectMember.user_id == user_id,
        )
        .execution_options(populate_existing=True)
    )
    if member is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Project not found")
    return member


CurrentUser = Annotated[User, Depends(get_current_user)]
ProjectMemberAccess = Annotated[ProjectMember, Depends(get_project_member)]
ProjectMemberWriteAccess = Annotated[ProjectMember, Depends(get_project_member_for_write)]
ProjectAdmin = Annotated[ProjectMember, Depends(get_project_admin)]
