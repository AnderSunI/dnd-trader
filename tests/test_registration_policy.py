import unittest
from unittest.mock import patch

from app.auth import create_user


class RegistrationPolicy(unittest.TestCase):
    @patch("app.auth.get_user_by_email", return_value=object())
    def test_password_limits_before_database_lookup(self, lookup):
        for password in ("x" * 7, "я" * 7, " " * 8, "я" * 37, "a" * 73):
            with self.subTest(length=len(password)), self.assertRaisesRegex(ValueError, "Пароль"):
                create_user(None, "test@example.org", password)
        lookup.assert_not_called()
        for password in ("x" * 8, "я" * 8, "я" * 36):
            with self.assertRaisesRegex(ValueError, "уже существует"):
                create_user(None, "test@example.org", password)
        self.assertEqual(lookup.call_count, 3)
