"""Geometry for scenery on the shared, cell-centred grid."""
from typing import Literal
from pydantic import BaseModel, Field


class SceneObject(BaseModel):
    kind: Literal["crate", "barrel", "table", "tree", "rock"]
    x: int = Field(ge=0, le=100000)
    y: int = Field(ge=0, le=100000)
    width: int = Field(ge=1, le=8)
    depth: int = Field(ge=1, le=8)
    height: int = Field(ge=1, le=100)
    blocks_movement: bool
    blocks_vision: bool
    cover: Literal["none", "half", "three_quarters", "full"]


def cells(obj):
    for x in range(obj["x"], obj["x"] + obj["width"]):
        for y in range(obj["y"], obj["y"] + obj["depth"]):
            yield x, y


def contains(obj, x, y):
    return (obj["x"] <= x < obj["x"] + obj["width"] and
            obj["y"] <= y < obj["y"] + obj["depth"])


# Проверка препятствий между клетками для механики общей сцены.
def obstructed(grid, nodes):
    return any(obj["blocks_movement"] and any(contains(obj,*cell) for cell in nodes)
               for obj in grid.get("objects", ()))


def crossing(grid, obj, origin, end, eye):
    # Clip the segment against the footprint. A corner touch alone has no area.
    step = grid["grid_size_ft"]
    near, far = 0.0, 1.0
    for axis, span in (("x","width"), ("y","depth")):
        low = (obj[axis] - .5) * step
        high = low + obj[span] * step
        delta = end[axis] - origin[axis]
        if not delta:
            if not low < origin[axis] < high:
                return False
            continue
        a, b = sorted(((low-origin[axis])/delta, (high-origin[axis])/delta))
        near, far = max(near,a), min(far,b)
        if far <= near:
            return False
    if near == 0 or far == 1:
        return False
    terrain = grid.get("elevations") or {}
    def level(point):
        return point.get("z",terrain.get(f"{round(point['x']/step)},{round(point['y']/step)}",0))
    base = terrain.get(f"{obj['x']},{obj['y']}",0)
    z = level(origin)
    rise = level(end) - z
    return base + obj["height"] >= z + eye + min(near*rise, far*rise)


def obscured(grid, origin, end):
    return any(o["blocks_vision"] and crossing(grid,o,origin,end,5) for o in grid.get("objects",()))


def cover_grade(grid, origin, end):
    # Partial cover protects the body. Full cover has to reach eye level.
    grade = 0
    for obj in grid.get("objects",()):
        cover = obj["cover"]
        if cover == "none" or not crossing(grid,obj,origin,end,1):
            continue
        if cover == "full" and crossing(grid,obj,origin,end,5):
            return None
        grade = max(grade,2 if cover == "half" else 5)
    return grade
