"""Route tests with an isolated ASGI app. Do not import app.main (startup writes)."""
import json
import unittest
from unittest.mock import patch
from app import auth
from app.routers.inventory import create_inventory_router

from fastapi import FastAPI
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.models import Base, Item, Trader, TraderItem, User
from app.routers.traders import create_traders_router, get_optional_current_user
from app.services.money import format_split_price
from app.services.pricing import (
    build_price_debug, calculate_buy_price_split, calculate_sell_price_split,
)


class TraderRoutes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False}
        )
        self.addCleanup(self.engine.dispose)
        Base.metadata.create_all(self.engine)

        def get_db():
            with Session(self.engine) as db:
                yield db

        self.app = FastAPI()
        self.app.dependency_overrides[auth.get_db] = get_db
        self.app.dependency_overrides[get_optional_current_user] = lambda: None
        self.app.include_router(create_inventory_router(get_db))
        self.app.include_router(create_traders_router(
            get_db=get_db,
            calculate_buy_price_split=calculate_buy_price_split,
            calculate_sell_price_split=calculate_sell_price_split,
            format_split_price=format_split_price,
            build_price_debug=build_price_debug,
        ))

    async def request(self, path, status=200, *, payload=None, user_id=None):
        messages = []
        headers = [(b"content-type", b"application/json")]
        if user_id is not None:
            token = auth.create_access_token({"sub": str(user_id)})
            headers.append((b"authorization", ("Bearer " + token).encode()))
        data = json.dumps(payload).encode() if payload is not None else b""

        async def send(message):
            messages.append(message)

        async def receive():
            return {"type": "http.request", "body": data}

        scope = dict(type="http", method="POST" if payload is not None else "GET", path=path, headers=headers,
                     query_string=b"", http_version="1.1", scheme="http")
        await self.app(scope, receive, send)
        body = json.loads(b"".join(m.get("body", b"") for m in messages))
        self.assertEqual(messages[0]["status"], status, body)
        return body

    async def test_empty_meta(self):
        self.assertEqual(await self.request("/traders/meta"), dict(
            status="ok", regions=[], types=[], categories=[], rarities=[]))

    async def test_catalog_meta(self):
        with Session(self.engine) as db:
            db.add(Trader(id=1, name="Iris", type="herbs", region="North"))
            db.add(Item(id=1, name="Mint", category="plants", rarity="common"))
            db.add(TraderItem(trader_id=1, item_id=1, quantity=5))
            db.commit()
        self.assertEqual(await self.request("/traders/meta"), dict(
            status="ok", regions=["North"], types=["herbs"],
            categories=["plants"], rarities=["common"]))
        with Session(self.engine) as db:
            self.assertEqual(db.get(TraderItem, (1, 1)).quantity, 5)
        self.assertEqual((await self.request("/traders"))["count"], 1)
        self.assertEqual((await self.request("/traders/1"))["trader"]["name"], "Iris")

    async def test_missing_and_invalid_id(self):
        self.assertEqual((await self.request("/traders/999"))["status"], "error")
        await self.request("/traders/unknown", 422)

    async def test_shop_quote_matches_actual_trade(self):
        from app.services.inventory import buy_item, sell_item
        with Session(self.engine) as db:
            db.add_all([
                User(id=1, email="shop@example.invalid", hashed_password="unused"),
                Trader(id=1, name="Iris", type="herbs", reputation=6000, gold=50),
                Item(id=1, name="Mint", category="plants", price_gold=2, price_copper=7),
                TraderItem(trader_id=1, item_id=1, quantity=5, price_gold=3, price_copper=9),
            ])
            db.commit()
        shop = (await self.request("/traders/1"))["trader"]
        self.assertEqual(shop["discount_percent"], 20)
        quote = shop["items"][0]
        with Session(self.engine) as db:
            args = dict(db=db, user_id=1, trader_id=1, item_id=1)
            for key, action in [("buy", buy_item), ("sell", sell_item)]:
                result = action(**args)
                for unit in ("gold", "silver", "copper"):
                    field = f"{key}_price_{unit}"
                    self.assertEqual(quote[field], result["unit_" + field])


    async def test_stock_access(self):
        with Session(self.engine) as db:
            for uid, role in enumerate(["player", "gm", "admin", "gm"], 1):
                db.add(User(id=uid, email=f"{uid}@example.invalid", role=role,
                                 is_active=uid != 4, hashed_password="unused"))
            db.add(Trader(id=1, name="Iris", type="herbs"))
            for key in (1, 2):
                db.add(Item(id=key, name=f"Mint {key}", stock=10, category="plants"))
                db.add(TraderItem(trader_id=1, item_id=key, quantity=2, restock_locked=key == 2))
            db.commit()

        def stock():
            with Session(self.engine) as db:
                return [db.get(TraderItem, (1, key)).quantity for key in (1, 2)]

        path = "/traders/1/restock"
        for uid, status in [(None, 401), (1, 403), (4, 403)]:
            for reroll in (False, True):
                await self.request(path, status, payload={"reroll": reroll}, user_id=uid)
                self.assertEqual(stock(), [2, 2])
        await self.request(path, payload={"reroll": False}, user_id=2)
        self.assertEqual(stock(), [10, 2])
        with patch("app.routers.traders.random.uniform", return_value=0.8):
            await self.request(path, payload={"reroll": True}, user_id=3)
        self.assertEqual(stock(), [8, 2])

    async def test_purchase_ceiling_and_wallet(self):
        from app.services.pricing import relationship_discount_percent
        score = next(i for i in range(6000) if
                     relationship_discount_percent(i+1) > relationship_discount_percent(i))
        with Session(self.engine) as db:
            db.add_all([
                User(id=1, email="buyer@example.invalid", hashed_password="unused", role="player",
                     money_cp_total=1000000, is_active=True),
                Trader(id=1, name="Iris", type="herbs", reputation=score, gold=10),
                Item(id=1, name="Mint", category="plants", price_gold=30),
                TraderItem(trader_id=1, item_id=1, quantity=5, price_gold=30),
            ])
            db.commit()
        await self.request("/inventory/money", 403, payload={"money_cp_total": 7}, user_id=1)
        price = 3000 * (100 - relationship_discount_percent(score))
        payload = dict(trader_id=1, item_id=1, quantity=1, client_money_cp_total=7,
                       max_unit_price_cp=price-1)
        denial = await self.request("/inventory/buy", 400, payload=payload, user_id=1)
        self.assertIn("Цена выросла", denial["detail"])
        with Session(self.engine) as db:
            self.assertEqual(db.get(User, 1).money_cp_total, 1000000)
            self.assertEqual(db.get(TraderItem, (1, 1)).quantity, 5)
            self.assertEqual(db.get(Trader, 1).money_cp_total, 100000)
        payload["max_unit_price_cp"] = price
        first = await self.request("/inventory/buy", payload=payload, user_id=1)
        second = await self.request("/inventory/buy", payload=payload, user_id=1)
        self.assertEqual(first["total_paid_cp"], price)
        self.assertLess(second["total_paid_cp"], price)
        paid = price + second["total_paid_cp"]
        with Session(self.engine) as db:
            self.assertEqual(db.get(User, 1).money_cp_total, 1000000-paid)
            self.assertEqual(db.get(Trader, 1).money_cp_total, 100000+paid)
            self.assertEqual(db.get(TraderItem, (1, 1)).quantity, 3)
