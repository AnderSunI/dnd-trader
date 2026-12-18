import unittest
from unittest.mock import Mock, patch

from fastapi import HTTPException, Request

from app.auth import authenticate_user
from app.auth_limits import AttemptLimit


class AccessTests(unittest.TestCase):
    @patch("app.auth_limits.monotonic")
    def test_limit_expires_and_isolated_by_client(self, clock):
        limit = AttemptLimit(2, 60)
        request = Request({"type": "http", "client": ("192.0.2.1", 42)})
        clock.return_value = 0
        limit(request)
        clock.return_value = 10
        limit(request)
        with self.assertRaises(HTTPException) as error:
            limit(request)
        self.assertEqual(error.exception.status_code, 429)
        self.assertEqual(error.exception.headers["Retry-After"], "50")
        limit(Request({"type": "http", "client": ("192.0.2.2", 42)}))
        clock.return_value = 60
        limit(request)

    @patch("app.auth.get_user_by_email")
    def test_disabled_and_legacy_accounts(self, lookup):
        user = Mock(is_active=False)
        user.check_password.return_value = True
        lookup.return_value = user
        self.assertIsNone(authenticate_user(None, "test@example.org", "old"))
        user.is_active = True
        self.assertIs(authenticate_user(None, "test@example.org", "old"), user)
        self.assertIsNone(authenticate_user(None, "test@example.org", "я" * 37))
        self.assertEqual(user.check_password.call_count, 2)
