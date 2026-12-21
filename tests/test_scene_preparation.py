import asyncio
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.models import Base, Character, PartyMembership, PartyTable, Trader, User
from app.routers.gm import (
    CreateTableRequest, river_fort_grid, CombatBootstrapRequest, UpdateCombatStateRequest, ZoneRequest, create_gm_router,
)


class ScenePreparation(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine)
        self.addCleanup(self.db.close)
        self.routes = {r.name: r.endpoint for r in create_gm_router(get_db=lambda: None).routes}
        self.gm = User(id=2, email="owner@example.test", hashed_password="none")
        self.player = User(id=1, email="hero@example.test", hashed_password="none")
        grid = dict(width=40, height=30, grid_size_ft=5, movement_rules="basic_grid", opportunity_attacks=True)
        self.table = PartyTable(id=1, title="Мост", token="demo", owner_user_id=2,
                                settings={"combat": {"scene_grid": grid}})
        self.db.add_all([self.gm, self.player, self.table,
            Character(id=1, user_id=1, name="Элира", level=4),
            PartyMembership(id=1, user_id=1, table_id=1, selected_character_id=1,
                            role_in_table="player", status="active"),
            PartyMembership(id=2, user_id=2, table_id=1, role_in_table="gm", status="active")])
        self.db.commit()

    def test_start_maps(self):
        import json
        local = json.loads((Path(__file__).resolve().parents[1] / "frontend/static/river-fort.json").read_text())
        for title, opts in [("Default", {}), ("Blank", {"scene_preset":"blank"})]:
            self.routes["create_table"](CreateTableRequest(title=title, shared_battle=True, **opts), self.gm, self.db)
            grid = self.db.query(PartyTable).filter_by(title=title).one().settings["combat"]["scene_grid"]
            if opts:
                self.assertFalse(grid.get("backdrop") or grid.get("walls"))
            else:
                self.assertEqual(grid, river_fort_grid())
                self.assertEqual(local, {k:grid[k] for k in local})
        self.assertEqual(self.table.settings["combat"]["scene_grid"]["width"], 40)

    def update(self, user, **kwargs):
        revision = self.table.settings["combat"].get("revision", 0)
        request = UpdateCombatStateRequest(expected_revision=revision, **kwargs)
        self.routes["update_combat_state"](1, request, user, self.db)

    def test_prepare_and_start(self):
        self.update(self.gm, scene_preset="river-fort")
        grid = dict(self.table.settings["combat"]["scene_grid"], starts={"member:1": [8, 8]})
        self.update(self.gm, scene_grid=grid)
        zone = ZoneRequest(expected_revision=self.table.settings["combat"]["revision"],
                           cell=(10, 5), kind="fire", radius=1, rounds=3)
        self.routes["manage_zone"](1, zone, self.gm, self.db)
        self.routes["bootstrap_combat"](table_id=1, payload=CombatBootstrapRequest(),
                                        current_user=self.gm, db=self.db)
        self.db.expire_all()
        combat = self.table.settings["combat"]
        pos = combat["entries"][0]["scene_state"]
        self.assertEqual((pos["x"], pos["y"]), (40, 40))
        self.assertEqual(combat["zones"][0]["expires"], [4, 0])
        self.assertFalse(combat["scene_grid"].get("starts"))

    def test_player_cannot_prepare(self):
        with self.assertRaises(HTTPException) as error:
            self.update(self.player, scene_preset="river-fort")
        self.assertEqual(error.exception.status_code, 403)

    def test_map_replacement_preserves_work(self):
        self.update(self.gm, scene_preset="river-fort")
        with self.assertRaises(HTTPException) as error:
            self.update(self.gm, scene_preset="river-fort")
        self.assertEqual(error.exception.status_code, 409)

    def test_merchant_and_ladder(self):
        self.db.add(Trader(id=11, name="Альма", type="Травница"))
        self.db.commit()
        grid = dict(self.table.settings["combat"]["scene_grid"], merchants={"2,1":11},
                    starts={"member:1":[1,1]}, elevations={"3,2":10},
                    climbs=[dict(a=[3,1], b=[3,2], kind="ladder")])
        self.update(self.gm, scene_grid=grid)
        self.db.expire_all()
        view = self.routes["get_shared_combat"]
        self.assertEqual(view(1,self.player,self.db)["map_merchants"], [])
        self.assertEqual(view(1,self.gm,self.db)["map_merchants"][0]["id"], 11)
        self.routes["bootstrap_combat"](table_id=1,payload=CombatBootstrapRequest(),
                                        current_user=self.gm,db=self.db)
        player = view(1,self.player,self.db)
        self.assertNotIn("merchants", player["scene_grid"])
        self.assertEqual(player["map_merchants"][0]["name"], "Альма")
        self.assertEqual(player["scene_grid"]["climbs"][0]["kind"], "ladder")
        self.table.trader_access_mode = "restricted"
        self.db.commit()
        self.assertEqual(view(1,self.player,self.db)["map_merchants"], [])

    def test_background_with_player_access(self):
        def chunk(name, body):
            return struct.pack(">I",len(body))+name+body+struct.pack(">I",zlib.crc32(name+body))

        class Upload:
            async def stream(self):
                yield bytes.fromhex("89504e470d0a1a0a")
                yield chunk(b"IHDR",struct.pack(">IIBBBBB",8,4,8,2,0,0,0))
                yield chunk(b"IDAT",zlib.compress(bytes(4*25)))
                yield chunk(b"IEND",b"")

        with tempfile.TemporaryDirectory() as folder, patch("app.services.scene_images.ROOT",Path(folder)):
            put = self.routes["put_scene_image"]
            get = self.routes["get_scene_image"]
            with self.assertRaises(HTTPException) as error:
                asyncio.run(put(1,Upload(),0,False,16,self.player,self.db))
            self.assertEqual(error.exception.status_code,403)
            saved = asyncio.run(put(1,Upload(),0,False,16,self.gm,self.db))
            key = saved["map_image"]
            self.assertEqual(saved["scene_grid"]["height"],40)
            with self.assertRaises(HTTPException) as error:
                get(1,key,self.player,self.db)
            self.assertEqual(error.exception.status_code,404)
            self.routes["bootstrap_combat"](table_id=1,payload=CombatBootstrapRequest(),
                                            current_user=self.gm,db=self.db)
            self.assertTrue(Path(get(1,key,self.player,self.db).path).exists())

    def start_with_object(self, **changes):
        from app.routers.gm import AddCombatEnemyRequest
        self.routes["add_combat_enemy"](1, AddCombatEnemyRequest(name="Страж", initiative=-10, hp_max=15), self.gm, self.db)
        combat = self.table.settings["combat"]
        enemy = next(e["entry_id"] for e in combat["entries"] if e["entry_type"] == "enemy")
        obj = dict(kind="crate", x=2, y=2, width=1, depth=1, height=3, cover="half",
                   blocks_movement=True, blocks_vision=False)
        obj.update(changes)
        grid = dict(combat["scene_grid"], objects=[obj], starts={"member:1": [1, 2], enemy: [3, 2]})
        self.update(self.gm, scene_grid=grid)
        self.routes["bootstrap_combat"](table_id=1, payload=CombatBootstrapRequest(), current_user=self.gm, db=self.db)
        return self.routes["get_shared_combat"](1, self.player, self.db)

    def test_crate_cover_and_collision(self):
        from app.routers.gm import CombatStepRequest
        view = self.start_with_object()
        self.assertEqual(view["entries"][1]["attack_preview"]["cover"], 2)
        step = CombatStepRequest(expected_revision=view["revision"], entry_id="member:1", direction="e")
        with self.assertRaises(HTTPException) as error:
            self.routes["step_combat_token"](1, step, self.player, self.db)
        self.assertEqual(error.exception.status_code, 422)

    def test_rock_hides_enemy(self):
        view = self.start_with_object(kind="rock", height=8, cover="full", blocks_vision=True)
        self.assertEqual(len(view["entries"]), 1)
        self.assertEqual(view["scene_grid"]["objects"][0]["kind"], "rock")
