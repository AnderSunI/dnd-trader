"""Startup must never infer ownership from account order."""
import unittest

from sqlalchemy import create_engine

from app.services.legacy_schema import run_legacy_schema_patch


class LegacyOwners(unittest.TestCase):
    def test_existing_and_missing_owner_columns(self):
        for has_owner_column in (True, False):
            with self.subTest(has_owner_column=has_owner_column):
                engine = create_engine("sqlite://")
                self.addCleanup(engine.dispose)
                with engine.begin() as conn:
                    conn.exec_driver_sql("CREATE TABLE users (id INTEGER PRIMARY KEY)")
                    conn.exec_driver_sql("INSERT INTO users VALUES (7), (11)")
                    column = ", user_id INTEGER" if has_owner_column else ""
                    conn.exec_driver_sql(f"CREATE TABLE characters (id INTEGER PRIMARY KEY{column})")
                    conn.exec_driver_sql("INSERT INTO characters (id) VALUES (1), (2)")
                    if has_owner_column:
                        conn.exec_driver_sql("UPDATE characters SET user_id=11 WHERE id=2")
                for _ in range(2):
                    run_legacy_schema_patch(engine)
                    with engine.connect() as conn:
                        rows = conn.exec_driver_sql("SELECT id,user_id FROM characters ORDER BY id")
                        self.assertEqual(list(rows), [(1, None), (2, 11 if has_owner_column else None)])
