"""Route tests with an isolated ASGI app. Do not import app.main (startup writes)."""
import json
import unittest

from fastapi import FastAPI
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.models import Base, Item, Trader, TraderItem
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
        self.app.dependency_overrides[get_optional_current_user] = lambda: None
        self.app.include_router(create_traders_router(
            get_db=get_db,
            calculate_buy_price_split=calculate_buy_price_split,
            calculate_sell_price_split=calculate_sell_price_split,
            format_split_price=format_split_price,
            build_price_debug=build_price_debug,
        ))

    async def get(self, path, status=200):
        messages = []

        async def send(message):
            messages.append(message)

        async def receive():
            return {"type": "http.request", "body": b""}

        scope = dict(type="http", method="GET", path=path, headers=[],
                     query_string=b"", http_version="1.1", scheme="http")
        await self.app(scope, receive, send)
        body = json.loads(b"".join(m.get("body", b"") for m in messages))
        self.assertEqual(messages[0]["status"], status, body)
        return body

    async def test_empty_meta(self):
        self.assertEqual(await self.get("/traders/meta"), dict(
            status="ok", regions=[], types=[], categories=[], rarities=[]))

    async def test_catalog_meta(self):
        with Session(self.engine) as db:
            db.add(Trader(id=1, name="Iris", type="herbs", region="North"))
            db.add(Item(id=1, name="Mint", category="plants", rarity="common"))
            db.add(TraderItem(trader_id=1, item_id=1, quantity=5))
            db.commit()
        self.assertEqual(await self.get("/traders/meta"), dict(
            status="ok", regions=["North"], types=["herbs"],
            categories=["plants"], rarities=["common"]))
        with Session(self.engine) as db:
            self.assertEqual(db.get(TraderItem, (1, 1)).quantity, 5)
        self.assertEqual((await self.get("/traders"))["count"], 1)
        self.assertEqual((await self.get("/traders/1"))["trader"]["name"], "Iris")

    async def test_missing_and_invalid_id(self):
        self.assertEqual((await self.get("/traders/999"))["status"], "error")
        await self.get("/traders/unknown", 422)
