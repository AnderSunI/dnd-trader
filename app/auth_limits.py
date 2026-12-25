"""Bounded per-process limits shared by modern, legacy and OAuth endpoints."""
from collections import OrderedDict, deque
from math import ceil
from threading import Lock
from time import monotonic

from fastapi import HTTPException, Request


class AttemptLimit:
    def __init__(self, maximum, seconds):
        self.maximum = maximum
        self.seconds = seconds
        self.clients = OrderedDict()
        self.lock = Lock()

    # Ограничение частоты запросов входа/регистрации в рамках работающего процесса. Не заменяет серверную проверку пароля.
    def __call__(self, request: Request):
        # Trust only the ASGI client resolved by the configured server.
        key = request.client.host if request.client else "unknown"
        with self.lock:
            now = monotonic()
            while self.clients and next(iter(self.clients.values()))[-1] <= now - self.seconds:
                self.clients.popitem(last=False)
            attempts = self.clients.get(key, deque())
            while attempts and attempts[0] <= now - self.seconds:
                attempts.popleft()
            if len(attempts) >= self.maximum:
                wait = ceil(attempts[0] + self.seconds - now)
                raise HTTPException(429, f"Слишком много попыток. Повторите через {wait} сек.",
                                    headers={"Retry-After": str(wait)})
            attempts.append(now)
            self.clients[key] = attempts
            self.clients.move_to_end(key)
            if len(self.clients) > 10000:
                self.clients.popitem(last=False)


login_limit = AttemptLimit(15, 60)
registration_limit = AttemptLimit(10, 600)
