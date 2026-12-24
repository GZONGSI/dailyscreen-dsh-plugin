from __future__ import annotations

from datetime import date

from ..domain import DomainError
from ..protocol import ERR_INVALID_INPUT


def invalid(message: str) -> DomainError:
    return DomainError(ERR_INVALID_INPUT, message)


def normalize_date(raw: object, label: str) -> str:
    if not isinstance(raw, str):
        raise invalid(f"{label} 必须是 YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(raw)
    except ValueError as error:
        raise invalid(f"{label} 不是有效日期") from error
    return parsed.isoformat()
