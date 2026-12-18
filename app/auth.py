from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from jose import JWTError, jwt
from sqlalchemy.orm import Session

from .config import (
    ACCESS_TOKEN_EXPIRE_MINUTES,
    ALGORITHM,
    SECRET_KEY,
)
from .database import get_db
from .models import User

# ============================================================
# 🔐 OAuth2 scheme
# ============================================================

# Основной путь для bearer token.
# Даже если фронт логинится через /login,
# этот endpoint нужен для Swagger/OAuth2 совместимости.
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/auth/token")
optional_oauth2_scheme = OAuth2PasswordBearer(
    tokenUrl="/auth/token",
    auto_error=False,
)

# ============================================================
# 🧱 USER CRUD
# ============================================================

def get_user_by_email(db: Session, email: str) -> User | None:
    """
    Найти пользователя по email.
    """
    return db.query(User).filter(User.email == email).first()


def get_user_by_nickname(db: Session, nickname: str) -> User | None:
    """
    Найти пользователя по nickname.
    """
    normalized = str(nickname or "").strip().lower()
    if not normalized:
        return None

    return db.query(User).filter(User.nickname == normalized).first()


def get_user_by_id(db: Session, user_id: int) -> User | None:
    """
    Найти пользователя по id.
    """
    return db.query(User).filter(User.id == user_id).first()


def normalize_nickname_candidate(value: str) -> str:
    """
    Базовая нормализация ника для invite/search.
    """
    normalized = "".join(
        ch if ch.isalnum() or ch in {"_", "-", "."} else "_"
        for ch in str(value or "").strip().lower()
    )
    normalized = normalized.strip("._-")
    while "__" in normalized:
        normalized = normalized.replace("__", "_")
    return normalized[:40]


def build_unique_nickname(db: Session, email: str, preferred: str | None = None) -> str:
    """
    Построить уникальный nickname, совместимый с текущей БД без отдельного индекса.
    """
    base = normalize_nickname_candidate(preferred or "")
    if not base:
        base = normalize_nickname_candidate(str(email or "").split("@", 1)[0])
    if not base:
        base = "player"

    candidate = base
    suffix = 1

    while get_user_by_nickname(db, candidate):
        suffix += 1
        candidate = f"{base}_{suffix}"[:40]

    return candidate


def create_user(db: Session, email: str, password: str) -> User:
    """
    Создать нового пользователя.
    """
    if len(password) < 15 or len(password.encode("utf-8")) > 72 or not password.strip():
        raise ValueError("Пароль должен содержать от 15 символов и не больше 72 байт UTF-8")
    existing = get_user_by_email(db, email)
    if existing:
        raise ValueError("Пользователь с таким email уже существует")

    user = User(
        email=email,
        hashed_password="",
        nickname=build_unique_nickname(db, email=email),
        display_name="",
        bio="",
        is_active=True,
        role="player",
        money_cp_total=1000000,  # стартовый капитал по умолчанию
    )
    user.set_password(password)

    db.add(user)
    db.commit()
    db.refresh(user)

    return user


def authenticate_user(db: Session, email: str, password: str) -> User | None:
    """
    Проверка email + password.
    """
    if not password or len(password.encode("utf-8")) > 72:
        return None
    user = get_user_by_email(db, email)
    if not user:
        # Keep the bcrypt cost comparable for unknown accounts.
        User().set_password(password)
        return None
    if not user.check_password(password) or not user.is_active:
        return None

    return user

# ============================================================
# 🎫 JWT
# ============================================================

def create_access_token(data: dict[str, Any], expires_delta: timedelta | None = None) -> str:
    """
    Создать JWT access token.
    """
    to_encode = data.copy()

    now = datetime.now(timezone.utc)

    if expires_delta is not None:
        expire = now + expires_delta
    else:
        expire = now + timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES)

    to_encode.update({"exp": expire})

    return jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)


def decode_access_token(token: str) -> dict[str, Any]:
    """
    Декодировать JWT token.
    """
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        return payload
    except JWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Не удалось проверить токен",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

# ============================================================
# 👤 CURRENT USER DEPENDENCIES
# ============================================================

def get_current_user(
    token: str = Depends(oauth2_scheme),
    db: Session = Depends(get_db),
) -> User:
    """
    Получить текущего пользователя из Bearer token.
    """
    payload = decode_access_token(token)

    sub = payload.get("sub")
    if sub is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Некорректный токен: отсутствует sub",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        user_id = int(sub)
    except (TypeError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Некорректный токен: неверный user id",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    user = get_user_by_id(db, user_id)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Пользователь не найден",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return user


def get_current_active_user(
    current_user: User = Depends(get_current_user),
) -> User:
    """
    Проверка, что пользователь активен.
    """
    if not current_user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Пользователь деактивирован",
        )

    return current_user


def get_optional_current_user(
    token: str | None = Depends(optional_oauth2_scheme),
    db: Session = Depends(get_db),
) -> User | None:
    """
    Опционально получить пользователя из Bearer token.
    Для mixed guest/auth endpoint'ов.
    """
    if not token:
        return None

    try:
        payload = decode_access_token(token)
    except HTTPException:
        return None
    sub = payload.get("sub")

    try:
        user_id = int(sub)
    except (TypeError, ValueError):
        return None

    return get_user_by_id(db, user_id)


def get_current_gm_user(
    current_user: User = Depends(get_current_active_user),
) -> User:
    """
    Проверка на GM/admin.
    """
    role = str(current_user.role or "").lower()

    if role not in {"gm", "admin"}:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Требуется роль GM или admin",
        )

    return current_user
