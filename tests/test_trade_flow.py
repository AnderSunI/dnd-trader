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
