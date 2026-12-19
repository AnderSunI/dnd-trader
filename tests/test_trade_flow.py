"""Exercise the real trade service against transient SQLite only."""
import unittest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from app.models import Base, Character, Item, Trader, TraderItem, User, UserItem
from app.services.inventory import buy_item, sell_item, get_player_inventory


class TradeFlow(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite://")
        self.addCleanup(engine.dispose)
        Base.metadata.create_all(engine)
        self.db = Session(engine)
        self.addCleanup(self.db.close)
        self.db.add_all([
            User(id=1, email="trade@example.invalid", hashed_password="unused", money_cp_total=1000000),
            Character(id=1, user_id=1),
            Trader(id=1, name="Iris", type="herbs", reputation=6000, gold=50),
            Item(id=1, name="Mint", category="plants", price_gold=2, price_silver=3, price_copper=7),
            TraderItem(trader_id=1, item_id=1, quantity=5, price_gold=3, price_silver=4, price_copper=9),
        ])
        self.db.commit()
        self.args = dict(db=self.db, user_id=1, trader_id=1, item_id=1)

    def snapshot(self):
        db = self.db
        db.expire_all()
        owned = db.query(UserItem).one_or_none()
        inventory = db.get(Character, 1).inventory or []
        self.assertEqual([x["quantity"] for x in inventory], [owned.quantity] if owned else [])
        return (db.get(User, 1).money_cp_total, db.get(Trader, 1).money_cp_total,
                db.get(TraderItem, (1, 1)).quantity, owned.quantity if owned else 0)

    def test_account_purchase_and_selected_character_equipment(self):
        from app.models import PartyTable, PartyMembership
        from app.routers.gm import create_gm_router

        db = self.db
        user = db.get(User, 1)
        first = db.get(Character, 1)
        first.data = {"lss": {"vitality": {"ac": {"value": 11}}}}
        sword = {"instance_id": "blade", "slot": "main_hand", "equipped": True}
        shield = {"instance_id": "owned", "name": "Shield", "slot": "off_hand",
                  "equipped": False, "weight_lb": 6}
        sheet = {"vitality": {"ac": {"value": 14}}, "inventory": [sword, shield]}
        second = Character(id=2, user_id=1, data={"lss": sheet})
        actor = dict(entry_id="hero", entry_type="member", membership_id=1,
                     selected_character_id=2, user_id=1, ac=15, sheet_ac_base=14)
        combat = dict(active=True, revision=3, entries=[actor])
        db.add_all([second, PartyTable(id=1, token="test", owner_user_id=1,
                                      settings={"combat": combat}),
                    PartyMembership(id=1, table_id=1, user_id=1, status="active",
                                    selected_character_id=2)])
        db.flush()
        user.active_character_id = 2
        item = db.get(Item, 1)
        item.name, item.weight = "Shield", 6
        db.commit()

        router = create_gm_router(get_db=lambda: db)
        preview = next(r.endpoint for r in router.routes if r.name == "preview_equipment")

        def check(ac, free):
            result = preview(1, "hero", current_user=user, db=db)
            self.assertEqual((result["sheet_ac"], result["ac"], result["free_hand"]),
                             (ac, ac + 1, free))

        check(14, True)
        buy_item(**self.args, quantity=2)
        db.expire_all()
        rows = get_player_inventory(db=db, user_id=1)["items"]
        self.assertEqual([(r["id"], r["weight"] * r["quantity"]) for r in rows], [(1, 12)])
        self.assertEqual(second.data["lss"], sheet)
        self.assertEqual(first.data["lss"]["vitality"]["ac"]["value"], 11)
        check(14, True)

        # Simulate saving the existing sheet shield, without linking by display name.
        second.data = {"lss": {**sheet, "inventory": [sword, dict(shield, equipped=True)]}}
        db.commit()
        check(14, False)
        second.data = {"lss": {**second.data["lss"], "vitality": {"ac": {"value": 16}}}}
        db.commit()
        check(16, False)
        sell_item(**self.args, quantity=1)
        db.expire_all()
        self.assertEqual(db.query(UserItem).one().quantity, 1)
        self.assertEqual(second.data["lss"]["inventory"][1]["instance_id"], "owned")
        check(16, False)

    def test_round_trip(self):
        before = self.snapshot()
        buy = buy_item(**self.args, quantity=3)
        paid = 3 * round(30409 * .8)
        self.assertEqual(buy["total_paid_cp"], paid)
        self.assertEqual(self.snapshot(), (before[0]-paid, before[1]+paid, 2, 3))
        for qty in (1, 2):
            prior = self.snapshot()
            quote = get_player_inventory(db=self.db, user_id=1, trader_id=1)["items"][0]
            sell = sell_item(**self.args, quantity=qty)
            self.assertEqual(quote["sell_price_cp"], sell["unit_sell_price_cp"])
            reward = sell["total_received_cp"]
            self.assertEqual(reward, qty * sell["unit_sell_price_cp"])
            self.assertEqual(self.snapshot(), (prior[0]+reward, prior[1]-reward, prior[2]+qty, prior[3]-qty))

    def test_rejections_do_not_mutate(self):
        for action, qty in [(buy_item, 6), (sell_item, 1), (buy_item, 0)]:
            before = self.snapshot()
            with self.assertRaises(ValueError):
                action(**self.args, quantity=qty)
            self.assertEqual(self.snapshot(), before)
        buy_item(**self.args, quantity=1)
        self.db.get(User, 1).money_cp_total = 0
        self.db.get(Trader, 1).money_cp_total = 0
        self.db.commit()
        for action in (buy_item, sell_item):
            before = self.snapshot()
            with self.assertRaises(ValueError):
                action(**self.args)
            self.assertEqual(self.snapshot(), before)
