import unittest

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models import Base, Character, PartyMembership, User
from app.routers.account import create_account_router


class RosterTest(unittest.TestCase):
    def test_owner_sheet_and_delete_guards(self):
        engine = create_engine("sqlite://")
        Base.metadata.create_all(engine)
        routes = {route.name: route.endpoint for route in create_account_router(get_db=lambda: None).routes}
        with Session(engine) as db:
            user = User(id=1, email="hero@example.test", hashed_password="unused", active_character_id=2)
            db.add_all([user, Character(id=1, user_id=1), Character(id=2, user_id=1, data={"lss": {"name": "Hero"}}),
                        Character(id=3, user_id=2), Character(id=4, user_id=1, inventory=[1]),
                        Character(id=5, user_id=1), PartyMembership(table_id=1, user_id=1, selected_character_id=5)])
            db.commit()
            read = routes["get_character_sheet"]
            remove = routes["delete_character"]
            self.assertEqual(read(2, user, db)["sheet"]["name"], "Hero")
            for action, hero, code in [(read, 3, 404), (remove, 3, 404), (remove, 1, 409),
                                       (remove, 4, 409), (remove, 5, 409)]:
                with self.assertRaises(HTTPException) as error:
                    action(hero, user, db)
                self.assertEqual(error.exception.status_code, code)
            self.assertEqual(remove(2, user, db)["active_character_id"], 1)
            self.assertIsNone(db.get(Character, 2))
            self.assertEqual(db.query(Character).count(), 4)
