"""Role-specific table projections. No production database or users."""
import unittest
from fastapi import HTTPException
from app.models import Character

from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models import Base, PartyMembership, PartyTable, User
from app.routers.gm import create_gm_router, UpdateMemberRequest


class TablePrivacy(unittest.TestCase):
    def test_invisible_group_and_warning(self):
        from app.routers.gm import invisible_ambush_targets
        a = dict(entry_type="member", entry_id="a", condition_keys=["invisible"])
        b = dict(entry_type="enemy", entry_id="b", condition_keys=[])
        self.assertEqual(invisible_ambush_targets([a, b]), {"b"})
        self.assertFalse(invisible_ambush_targets([a, b, dict(a, entry_id="c", condition_keys=[])]))
        self.assertFalse(invisible_ambush_targets([dict(a, scene_state=dict(detected_by=["b"])), b]))
        self.assertFalse(invisible_ambush_targets([b]))

    def test_log_audience_and_private_membership_data(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        room = next(route.endpoint for route in create_gm_router(get_db=lambda: None).routes
                    if route.name == "get_master_room")
        with Session(engine) as db:
            users = [User(id=i, email=f"user{i}@example.test", hashed_password="unused") for i in (1, 2, 3)]
            db.add_all(users)
            log = [{"membership_id": 12, "text": scope, "visibility": scope}
                   for scope in ("public", "revealed", "owner_only", "gm_only", "unknown")]
            log.append({"text": "unspecified", "membership_id": 12})
            table = PartyTable(id=1, title="Test", token="fixture", owner_user_id=1,
                               settings={"combat": {"log": log}})
            db.add(table)
            for user in users:
                db.add(PartyMembership(id=10+user.id, table_id=1, user_id=user.id,
                                       role_in_table="gm" if user.id == 1 else "player",
                                       status="active", notes="private note", hidden_sections={"test": "private key"}))
            db.commit()

            def read(user):
                return room(user, db)["tables"][0]

            def texts(user):
                return [e["text"] for e in read(user)["combat"]["log"]]

            self.assertEqual(len(texts(users[0])), 6)
            self.assertIn("private note", str(read(users[0])))
            self.assertEqual(texts(users[1]), ["public", "revealed", "owner_only"])
            self.assertEqual(texts(users[2]), ["public", "revealed"])
            for player in users[1:]:
                self.assertNotIn("private note", str(read(player)))
                self.assertNotIn("private key", str(read(player)))
            self.assertNotIn(users[1].email, str(read(users[2])))
            table.settings = {"combat": {"log": log, "scene_grid": {"opportunity_attacks": True, "grid_size_ft": 5}}}
            db.commit()
            self.assertEqual(texts(users[1]), [])
            self.assertEqual(len(texts(users[0])), 6)

    def test_per_table_sharing(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        routes = {route.name: route.endpoint for route in create_gm_router(get_db=lambda: None).routes}
        with Session(engine) as db:
            gm, owner, other = [User(id=i, email=f"user{i}@example.test", hashed_password="unused") for i in (1, 2, 3)]
            db.add_all([gm, owner, other, Character(id=7, user_id=2, name="Test", data={"lss": {
                "notes-1": "secret", "quests": "quest", "appearance": "eyes",
                "inventory": [{"name": "shield", "equipped": True}, {"name": "pack"}]}})])
            for t in (1, 2):
                db.add(PartyTable(id=t, owner_user_id=1, title="Party", token=f"token{t}",
                                  settings={"combat": {"scene_grid": {"opportunity_attacks": True, "grid_size_ft": 5}}}))
                for i in (1, 2, 3):
                    db.add(PartyMembership(table_id=t, user_id=i, status="active", role_in_table="gm" if i==1 else "player",
                                           selected_character_id=7 if i==2 else None))
            db.commit()

            def read(user, t=1):
                return routes["party_sheets"](t, user, db)["members"][0]

            def save(user, scopes):
                routes["share_sheet"](1, {"character_id": 7, "access": scopes}, user, db)

            private = read(owner)["access"]
            self.assertEqual(len(private), 9)
            self.assertEqual(read(other)["sections"], {})
            self.assertEqual(read(gm)["sections"], {})
            scopes = dict(private, story="party", equipment="party", quests="gm")
            save(owner, scopes)
            self.assertEqual(read(other)["sections"]["equipment"], ["shield"])
            self.assertNotIn("secret", str(read(gm)))
            self.assertNotIn("quest", str(read(other)))
            self.assertEqual(read(gm)["sections"]["quests"], "quest")
            self.assertEqual(read(gm, 2)["sections"], {})
            self.assertNotIn("secret", str(routes["get_master_room"](gm, db)))
            with self.assertRaises(HTTPException):
                save(other, scopes)
            with self.assertRaises(HTTPException):
                save(owner, dict(scopes, notes="bad"))
            save(owner, private)
            self.assertEqual(read(gm)["sections"], {})

            db.add(Character(id=8, user_id=2, name="Second"))
            db.commit()
            save(owner, scopes)
            key = read(owner)["id"]
            routes["update_member"](1, key, UpdateMemberRequest(selected_character_id=8), owner, db)
            self.assertEqual(read(owner)["character_id"], 8)
            self.assertEqual(read(owner)["access"], private)
            self.assertEqual(read(owner, 2)["character_id"], 7)
            with self.assertRaises(HTTPException):
                save(owner, scopes)
