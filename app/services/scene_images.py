"""Private raster backdrops for shared tables. The browser exports a single PNG frame."""
import os
from pathlib import Path
import struct
from uuid import uuid4
import zlib

from fastapi import HTTPException, Request

ROOT = Path(os.environ.get("DND_SCENE_IMAGES", Path(__file__).resolve().parents[1] / ".scene-images"))
MAX_BYTES = 16 * 1024 * 1024


def image_path(table_id, key):
    return ROOT / f"{int(table_id)}-{key}.png"


# Проверка PNG перед сохранением изображения общей сцены; данные карты и изображение — разные сущности.
async def read_png(request: Request):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_BYTES:
            raise HTTPException(413, "Изображение после обработки больше 16 МБ")
        data.extend(chunk)
    invalid = HTTPException(422, "Не удалось прочитать карту. Выберите другое изображение.")
    if data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" or len(data) < 45:
        raise invalid
    width, height = struct.unpack_from(">II", data, 16)
    if not (1 <= width <= 4096 and 1 <= height <= 4096 and width * height <= 12000000):
        raise invalid
    if data[24] != 8 or data[25] not in (2, 6) or any(data[26:29]):
        raise invalid
    # Keep only the raster, excluding metadata, animations and trailing data.
    clean = bytearray(data[:8])
    cursor = 8
    compressed = bytearray()
    while cursor + 12 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, cursor)
        end = cursor + size + 12
        if end > len(data) or (kind == b"IHDR" and cursor != 8):
            raise invalid
        if kind in (b"IHDR", b"IDAT", b"IEND"):
            if zlib.crc32(data[cursor+4:end-4]) != struct.unpack_from(">I",data,end-4)[0]:
                raise invalid
            clean.extend(data[cursor:end])
        if kind == b"IDAT":
            compressed.extend(data[cursor+8:end-4])
        if kind == b"IEND":
            if size or not compressed:
                raise invalid
            expected = height * (1 + width * (4 if data[25] == 6 else 3))
            decoder = zlib.decompressobj()
            try:
                if len(decoder.decompress(compressed,expected+1)) != expected or not decoder.eof:
                    raise invalid
            except zlib.error:
                raise invalid
            return bytes(clean), width, height
        cursor = end
    raise invalid


def save_image(db, table_id, combat, data):
    old_key = combat.get("map_image")
    key = uuid4().hex if data else None
    combat["map_image"] = key
    path = image_path(table_id, key)
    try:
        if data:
            ROOT.mkdir(mode=0o700, parents=True, exist_ok=True)
            path.write_bytes(data)
        db.commit()
    except Exception:
        db.rollback()
        path.unlink(missing_ok=True)
        raise
    if old_key:
        image_path(table_id, old_key).unlink(missing_ok=True)
