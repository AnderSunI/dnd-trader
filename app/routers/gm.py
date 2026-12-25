from __future__ import annotations

import json
import math
import random
import re
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from sqlalchemy.orm import object_session
from ..services import scene_objects
from ..services.scene_images import image_path, read_png, save_image
from pydantic import BaseModel, Field, ValidationError, field_validator
from sqlalchemy import or_, update
from sqlalchemy.orm import Session, joinedload
from sqlalchemy.orm.attributes import flag_modified

from ..auth import (
    build_unique_nickname,
    get_current_active_user,
    normalize_nickname_candidate,
)
from ..models import (
    Character,
    Item,
    PartyGrant,
    PartyMembership,
    PartyTable,
    PartyTraderAccess,
    Trader,
    User,
    UserItem,
)
from ..services.inventory import sync_character_inventory


class ProfileUpdateRequest(BaseModel):
    nickname: str | None = None
    display_name: str | None = None
    bio: str | None = None


class CreateTableRequest(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    token: str | None = Field(default=None, max_length=64)
    notes: str | None = None
    trader_access_mode: str | None = "open"
    shared_battle: bool = False
    scene_preset: Literal["river-fort", "blank"] = "river-fort"


class JoinSharedTableRequest(BaseModel):
    token: str = Field(min_length=1, max_length=64)


CHECK_STATS = {"str":"Сила", "dex":"Ловкость", "con":"Телосложение", "int":"Интеллект", "wis":"Мудрость", "cha":"Харизма"}
CHECK_SKILLS = {
    "athletics": ("Атлетика", "str"), "acrobatics": ("Акробатика", "dex"),
    "sleight of hand": ("Ловкость рук", "dex"), "stealth": ("Скрытность", "dex"),
    "arcana": ("Магия", "int"), "history": ("История", "int"), "investigation": ("Анализ", "int"),
    "nature": ("Природа", "int"), "religion": ("Религия", "int"),
    "animal handling": ("Уход за животными", "wis"), "insight": ("Проницательность", "wis"),
    "medicine": ("Медицина", "wis"), "perception": ("Внимательность", "wis"), "survival": ("Выживание", "wis"),
    "deception": ("Обман", "cha"), "intimidation": ("Запугивание", "cha"),
    "performance": ("Выступление", "cha"), "persuasion": ("Убеждение", "cha"),
}


class RequestAbilityCheck(BaseModel):
    expected_revision: int = Field(ge=0)
    targets: list[str] = Field(min_length=1, max_length=100)
    ability: str
    skill: str | None = None
    dc: int = Field(ge=1, le=50)
    mode: Literal["normal", "advantage", "disadvantage"] = "normal"


class AnswerAbilityCheck(BaseModel):
    request_id: str = Field(min_length=1, max_length=64)
    entry_id: str | None = None


class AdvanceSharedTurnRequest(BaseModel):
    expected_revision: int = Field(ge=0)


class UpdateTableRequest(BaseModel):
    title: str | None = Field(default=None, max_length=120)
    notes: str | None = None
    trader_access_mode: str | None = None
    status: str | None = None


class AddMemberRequest(BaseModel):
    user_id: int | None = None
    nickname: str | None = None
    email: str | None = None
    role_in_table: str | None = "player"


class UpdateMemberRequest(BaseModel):
    role_in_table: str | None = None
    visibility_preset: str | None = None
    selected_character_id: int | None = None
    selected_character_name: str | None = None
    notes: str | None = None
    hidden_sections: dict[str, Any] | None = None


class TraderAccessRequest(BaseModel):
    trader_id: int
    notes: str | None = None


class GrantItemRequest(BaseModel):
    membership_id: int | None = None
    user_id: int | None = None
    item_id: int
    quantity: int = Field(default=1, ge=1, le=9999)
    notes: str | None = None


CombatCellIndex = Annotated[int, Field(ge=0, le=100000)]
CombatCell = tuple[CombatCellIndex, CombatCellIndex]


class CombatMapWall(BaseModel):
    id: str = Field(min_length=1, max_length=160)
    label: str = Field(default="", max_length=160)
    x1: float = Field(ge=0, le=100000)
    y1: float = Field(ge=0, le=100000)
    x2: float = Field(ge=0, le=100000)
    y2: float = Field(ge=0, le=100000)
    height: float = Field(default=10, ge=0, le=100000)
    blocks_vision: bool = True
    blocks_movement: bool = True


class CombatLightZone(BaseModel):
    x: float = Field(ge=0, le=100000)
    y: float = Field(ge=0, le=100000)
    width: float = Field(gt=0, le=100000)
    height: float = Field(gt=0, le=100000)
    light: Literal["bright", "dim", "darkness", "magical_darkness"]


class CombatLightSource(BaseModel):
    carrier_id: str | None = Field(default=None, min_length=1, max_length=160)
    x: float = Field(ge=0, le=100000)
    y: float = Field(ge=0, le=100000)
    bright_ft: float = Field(ge=0, le=300)
    dim_ft: float = Field(gt=0, le=300)


class ClimbEdge(BaseModel):
    a: CombatCell
    b: CombatCell
    kind: Literal["ladder", "rough"]
    dc: int = Field(default=15, ge=1, le=30)


class RuneTrap(BaseModel):
    kind: Literal["fire", "cold"]
    detect_dc: int = Field(default=14, ge=1, le=30)
    disarm_dc: int = Field(default=13, ge=1, le=30)
    save_dc: int = Field(default=13, ge=1, le=30)
    spotted: list[str] = Field(default_factory=list, max_length=500)


class DisarmRequest(BaseModel):
    expected_revision: int
    cell: CombatCell


PERIODIC_RULES = {
    "burn": dict(name="Горение",dice="1d6",damage_type="fire",ability="dex"),
    "bleed": dict(name="Кровотечение",dice="1d4",damage_type="slashing",ability="con"),
    "toxin": dict(name="Отравление",dice="1d4",damage_type="poison",ability="con",condition="poisoned"),
    "regen": dict(name="Регенерация",dice="1d4",healing=True),
}


ZONE_RULES = {
    "fire": dict(name="Огонь",dice="1d6",damage_type="fire"),
    "gas": dict(name="Ядовитое облако",dice="1d4",damage_type="poison"),
    "spring": dict(name="Лечебная область",dice="1d4",healing=True),
}


class ZoneRequest(BaseModel):
    expected_revision: int
    cell: CombatCell
    kind: Literal["fire","gas","spring","remove"]
    radius: int = Field(default=1,ge=0,le=2)
    rounds: int = Field(default=3,ge=1,le=100)


class PeriodicRequest(BaseModel):
    expected_revision: int
    target_entry_id: str = Field(min_length=1,max_length=160)
    rule: Literal["burn","bleed","toxin","regen"]
    phase: Literal["start","end"] = "start"
    ticks: int = Field(default=3,ge=1,le=100)
    dc: int | None = Field(default=None,ge=1,le=30)
    remove: bool = False


def build_item_uses():
    uses = {}

    def add(key, label, effect, **params):
        uses[key] = dict(label=label, effect=effect, cost="action", range_ft=5, **params)

    for level, dice in enumerate(("2d4+2","4d4+4","8d4+8","10d4+20"),1):
        add(f"heal_{level}",f"Лечение · {dice}","heal",dice=dice)
    add("regen","Регенерация · 1d4 в начале хода","periodic",rule="regen",rounds=3)
    add("vigor","8 временных ОЗ","temp_hp",amount=8)
    add("armor","Защита · +2 КД","ac_bonus",amount=2,rounds=3)
    add("stride","Скорость · +10 фт.","speed_delta",amount=10,rounds=3)
    for condition, label in (("poisoned","отравление"),("frightened","испуг"),("blinded","ослепление")):
        add("clear_"+condition,"Снять "+label,"cleanse",condition=condition)
    for kind, label in {
        "fire":"огню","cold":"холоду","acid":"кислоте","lightning":"электричеству",
        "thunder":"звуку","poison":"яду","necrotic":"некротическому урону","radiant":"излучению",
        "psychic":"психическому урону","force":"силовому полю","bludgeoning":"дробящему урону",
        "piercing":"колющему урону","slashing":"рубящему урону",
    }.items():
        add("resist_"+kind,"Сопротивление "+label,"resistance",damage_type=kind,rounds=3)
    return uses


ITEM_USES = build_item_uses()


class ItemUseRequest(BaseModel):
    expected_revision: int
    instance_id: str = Field(min_length=1,max_length=256)
    target_entry_id: str = Field(min_length=1,max_length=160)


class ItemCreation(BaseModel):
    use_id: str | None = None

    @field_validator("use_id")
    @classmethod
    def valid_use(cls, value):
        if value is not None and value not in ITEM_USES:
            raise ValueError("Неизвестный эффект предмета")
        return value


class ChestRequest(ItemCreation):
    expected_revision: int
    cell: CombatCell
    method: Literal["place","remove","default","key","tools","disarm"]
    locked: bool = False
    key_id: str | None = Field(default=None,max_length=256)
    rune: Literal["fire","cold"] | None = None
    name: str = Field(default="",max_length=100)
    quantity: int = Field(default=1,ge=1,le=99999)


class LootRequest(ItemCreation):
    expected_revision: int
    enemy_id: str = Field(min_length=1,max_length=160)
    method: Literal["assign","inspect"]
    name: str = Field(default="",max_length=100)
    quantity: int = Field(default=1,ge=1,le=99999)


class PackRequest(ItemCreation):
    enemy_id: str | None = Field(default=None,min_length=1,max_length=160)
    chest: CombatCell | None = None
    expected_revision: int
    operation: Literal["give","drop","pickup"] = "give"
    quantity: int | None = Field(default=None, ge=1, le=99999, strict=True)
    target_entry_id: str | None = None
    instance_id: str | None = Field(default=None, min_length=1, max_length=256)
    name: str | None = Field(default=None, max_length=100)


class DoorRequest(BaseModel):
    method: Literal["default", "key", "tools"] = "default"
    a: CombatCell
    b: CombatCell
    expected_revision: int


class GridDoor(BaseModel):
    key_id: str | None = Field(default=None, min_length=1, max_length=256)
    a: CombatCell
    b: CombatCell
    state: Literal["closed", "locked", "open"] = "closed"
    dc: int = Field(default=15, ge=1, le=30)


class CombatGridState(BaseModel):
    objects: list[scene_objects.SceneObject] = Field(default_factory=list, max_length=100)
    merchants: dict[str, int] = Field(default_factory=dict, max_length=50)
    starts: dict[str, CombatCell] = Field(default_factory=dict, max_length=250)
    backdrop: Literal["river-fort"] | None = None
    doors: list[GridDoor] = Field(default_factory=list, max_length=100)
    traps: dict[str, RuneTrap] = Field(default_factory=dict, max_length=500)
    surfaces: dict[str, Literal["mud", "shallows", "water", "rapids"]] = Field(default_factory=dict, max_length=2000)
    climbs: list[ClimbEdge] = Field(default_factory=list, max_length=500)
    elevations: dict[str, int] = Field(default_factory=dict, max_length=2000)
    width: float = Field(gt=0, le=100000)
    height: float = Field(gt=0, le=100000)
    grid_size_ft: float = Field(gt=0, le=10000)
    movement_rules: Literal["basic_grid"] | None = None
    opportunity_attacks: bool | None = None
    vision_radius_ft: float | None = Field(default=None, ge=5, le=300)
    ambient_light: Literal["bright", "dim", "darkness", "magical_darkness"] | None = None
    lights: list[CombatLightSource] = Field(default_factory=list, max_length=32)
    light_zones: list[CombatLightZone] | None = Field(default=None, max_length=50)
    blocked_edges: list[tuple[CombatCell, CombatCell]] | None = Field(default=None, max_length=2000)
    difficult_cells: list[CombatCell] | None = Field(default=None, max_length=2000)
    walls: list[CombatMapWall] | None = Field(default=None, max_length=200)


def river_fort_grid():
    # Coordinates in five-foot cells, measured against river-fort.png.
    segments = [
        # Gatehouse with north and south entrances
        (3.5,.5,5.5,.5),(6.5,.5,8.5,.5),(3.5,.5,3.5,5.5),(8.5,.5,8.5,5.5),
        (3.5,5.5,5.5,5.5),(6.5,5.5,8.5,5.5),
        # Broken watchtower, entrance to the south
        (26.5,1.5,29.5,1.5),(26.5,1.5,26.5,2.5),(29.5,1.5,29.5,2.5),
        (25.5,2.5,26.5,2.5),(29.5,2.5,30.5,2.5),(25.5,2.5,25.5,5.5),
        (30.5,2.5,30.5,5.5),(25.5,5.5,27.5,5.5),(28.5,5.5,30.5,5.5),
        # Low ruins and large rocks
        (7.5,11.5,10.5,11.5),(7.5,11.5,7.5,13.5),(23.5,7.5,26.5,7.5),
        (22.5,12.5,22.5,13.5),(22.5,13.5,24.5,13.5),(24.5,13.5,24.5,14.5),
    ]
    for x,y in [(7,10),(13,11),(20,7),(22,11),(19,14),(12,2)]:
        segments.extend([(x-.5,y-.5,x+.5,y-.5),(x-.5,y+.5,x+.5,y+.5),
                         (x-.5,y-.5,x-.5,y+.5),(x+.5,y-.5,x+.5,y+.5)])
    walls = [CombatMapWall(id=f"fort-{i}", x1=a*5,y1=b*5,x2=c*5,y2=d*5,
                           height=12 if i<15 else 3, blocks_vision=i<15)
             for i,(a,b,c,d) in enumerate(segments)]
    river = {f"{x},{y}":"water" for x in range(15,18) for y in range(17) if y not in (4,12)}
    return CombatGridState(backdrop="river-fort",width=160,height=80,grid_size_ft=5,
        movement_rules="basic_grid",opportunity_attacks=True,vision_radius_ft=60,
        surfaces=river,elevations={k:-5 for k in river},walls=walls).model_dump(exclude_none=True)


class SharedActionCostRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    cost: Literal["action", "bonus_action"] = "action"


class CombatStabilizeRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str = Field(min_length=1, max_length=160)


def invisible_ambush_targets(entries):
    """Optional table rule. The GM confirms that no other warning was given."""
    result = set()
    for viewer in entries:
        opponents = [row for row in entries if row["entry_type"] != viewer["entry_type"]]
        if opponents and all(
            "invisible" in (row.get("condition_keys") or [])
            and viewer["entry_id"] not in ((row.get("scene_state") or {}).get("detected_by") or [])
            and viewer["entry_id"] not in (row.get("stealth_spotted_by") or [])
            for row in opponents
        ):
            result.add(viewer["entry_id"])
    return result


class CombatBootstrapRequest(BaseModel):
    scene_preset: Literal["river-fort"] | None = None
    auto_invisible_surprise: bool = False
    surprised_entry_ids: list[str] = Field(default_factory=list, max_length=100)
    roll_initiative: bool = False


class CombatSmiteRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    slot_level: int | None = Field(default=None, ge=1, le=9)


class CombatApproachRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str = Field(min_length=1, max_length=160)


class CombatStepRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    entry_id: str = Field(min_length=1, max_length=160)
    direction: Literal["n", "s", "e", "w"]
    bonus_approach: bool = False
    confirm_fall: bool = False
    climb: bool = False
    jump_cells: int = Field(default=0, ge=0, le=300)


class CombatAttackStrike(BaseModel):
    target_entry_id: str = Field(min_length=1, max_length=160)
    attack_index: int | None = Field(default=None, ge=0, le=999)
    maneuver: Literal["grapple", "shove_prone", "shove_push"] | None = None


class CombatAttackRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    attack_index: int | None = Field(default=None, ge=0, le=999)
    strikes: list[CombatAttackStrike] | None = Field(default=None, min_length=1, max_length=8)


class EquipmentSyncRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    sheet_ac: int = Field(gt=0)
    free_hand: bool


class ReactionPreference(BaseModel):
    expected_revision: int = Field(ge=0)
    entry_id: str = Field(min_length=1, max_length=160)
    key: str = Field(min_length=1, max_length=200)
    mode: Literal["auto", "ask", "off"]


class CombatDefenseDecision(BaseModel):
    slot_level: int | None = Field(default=None,ge=1,le=9,strict=True)
    expected_revision: int = Field(ge=0)
    use_reaction: bool
    contest_skill: Literal["athletics", "acrobatics"] | None = None
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=80)


class CombatGrappleChoice(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str = Field(min_length=1, max_length=160)
    holder_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    skill: Literal["athletics", "acrobatics"] | None = None


class CombatReactionDecision(BaseModel):
    expected_revision: int = Field(ge=0)
    reaction_id: str = Field(min_length=1, max_length=32)
    choice: Literal["attack", "skip", "cancel"]


class CombatTokenState(BaseModel):
    x: float = Field(ge=0, le=100000)
    y: float = Field(ge=0, le=100000)
    z: float = Field(default=0, ge=-100000, le=100000)
    visible_to_players: bool = False
    hidden: bool = False
    darkvision_ft: float = Field(default=0, ge=0, le=300)
    detected_by: list[str] = Field(default_factory=list, max_length=50)
    name_revealed: bool = False
    cover: Literal["none", "half", "three_quarters", "full"] = "none"


class CombatTurnResources(BaseModel):
    movement_total: float = Field(ge=0, le=100000)
    movement_used: float = Field(ge=0, le=100000)
    dash_ft: float = Field(default=0, ge=0, le=100000)
    dash_count: int = Field(default=0, ge=0, le=1000)
    run_up_ft: float = Field(default=0, ge=0, le=10)
    jump_multiplier: Literal[1, 2] = 1
    approach_target_id: str | None = Field(default=None, max_length=160)
    approach_remaining: float = Field(default=0, ge=0, le=100000)
    action_available: bool = True
    flurry_ready: bool = False
    bonus_action_available: bool = True
    bonus_spell_cast: bool = False
    leveled_action_spell_cast: bool = False
    reaction_available: bool = True
    free_action_available: bool = True
    object_interaction_available: bool = True


CombatConditionKey = Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[a-z][a-z0-9_]*$")]


class CombatHealthState(BaseModel):
    hp_current: int = Field(ge=0, le=99999)
    hp_max: int = Field(ge=0, le=99999)
    temp_hp: int = Field(ge=0, le=99999)
    status: str = Field(min_length=1, max_length=80)


class CombatTimedEffect(BaseModel):
    id: str = Field(min_length=1, max_length=160)
    name: str = Field(min_length=1, max_length=240)
    description: str = Field(default="", max_length=12000)
    cast_id: str = Field(default="", max_length=160)
    source_entry_id: str | None = Field(default=None, max_length=160)
    source_name: str = Field(default="", max_length=240)
    target_entry_id: str = Field(min_length=1, max_length=160)
    spell_id: str = Field(default="", max_length=160)
    spell_level: int = Field(default=0, ge=0, le=99)
    concentration: Literal[False] = False
    duration: str = Field(default="", max_length=160)
    duration_type: Literal["rounds"] = "rounds"
    duration_value: int = Field(ge=1, le=10000)
    remaining_rounds: int = Field(ge=1, le=10000)
    tick_on: Literal["end_turn", "target_turn_end"] = "target_turn_end"
    created_round: int = Field(default=1, ge=1, le=999)
    visibility: str = Field(default="public", max_length=40)


class CombatHitSaveEffect(BaseModel):
    ability: Literal["str", "dex", "con", "int", "wis", "cha"]
    dc: int = Field(ge=1, le=40)
    condition: Literal["prone"]


class CombatAllyDamage(BaseModel):
    radius_ft: float = Field(gt=0, le=300)
    damage_dice: str = Field(min_length=1, max_length=16)


class CombatMeleeHitRider(BaseModel):
    damage_dice: str = Field(min_length=1, max_length=16)
    damage_type: str = Field(min_length=1, max_length=40)
    save_ability: Literal["str", "dex", "con", "int", "wis", "cha"]
    save_dc: int = Field(ge=1, le=40)
    push_ft: int = Field(default=0, ge=0, le=30)
    prone: bool = False


class CombatAreaAim(BaseModel):
    x: float = Field(ge=0, le=100000)
    y: float = Field(ge=0, le=100000)


class AreaGeometry(BaseModel):
    shape: Literal["line","cone","circle","cube"]
    length_ft: float = Field(gt=0,le=300)
    width_ft: float = Field(default=5,gt=0,le=300)


class CombatSimpleSpell(BaseModel):
    extra_dice_per_level: int = Field(default=0,ge=0,le=10)
    extra_targets_per_level: int = Field(default=0,ge=0,le=10)
    extra_hp_per_level: int = Field(default=0,ge=0,le=50)
    target_spacing_ft: int = Field(default=0,ge=0,le=300)
    push_on_failed_save_ft: int = Field(default=0,ge=0,le=60)
    disadvantage_inorganic: bool = False
    area: AreaGeometry | None = None
    name: str = Field(min_length=1, max_length=120)
    level: int = Field(ge=0, le=9)
    casting_stat: Literal["int","wis","cha"] = "int"
    mode: Literal["attack", "save", "effect", "heal", "mark", "roll_buff", "projectiles","counter","dispel"]
    cost: Literal["action", "bonus_action", "reaction"] = "action"
    range_ft: float = Field(gt=0, le=1000)
    damage_dice: str = Field(default="", max_length=16)
    damage_type: str = Field(default="", max_length=40)
    attack_bonus: int | None = Field(default=None, ge=-30, le=30)
    attack_kind: Literal["melee", "ranged"] = "ranged"
    save_ability: Literal["str", "dex", "con", "int", "wis", "cha"] | None = None
    save_dc: int | None = Field(default=None, ge=1, le=40)
    half_on_save: bool = False
    save_condition: Literal["paralyzed", "restrained"] | None = None
    ground_square_ft: int = Field(default=0, ge=0, le=60)
    repeat_save_end_turn: bool = False
    target_creature_types: list[str] = Field(default_factory=list, max_length=10)
    prepared: bool = True
    concentration: bool = False
    duration_rounds: int = Field(default=0, ge=0, le=14400)
    ac_bonus: int = Field(default=0, ge=0, le=10)
    speed_delta_ft: int = Field(default=0, ge=-300, le=300)
    next_attack_advantage: bool = False
    hp_max_bonus: int = Field(default=0, ge=0, le=500)
    melee_hit_rider: CombatMeleeHitRider | None = None
    effect_allies_only: bool = True
    roll_bonus_die: Literal[4, 6, 8, 10, 12] | None = None
    roll_modifier_sign: Literal[-1, 1] = 1
    target_limit: int = Field(default=1, ge=1, le=20)
    projectile_tag: str = Field(default="", max_length=40)
    blocks_projectile_tag: str = Field(default="", max_length=40)


class CombatSpellSlot(BaseModel):
    level: int = Field(ge=1, le=9)
    total: int = Field(ge=0, le=20)
    remaining: int = Field(ge=0, le=20)


class CombatCastRequest(BaseModel):
    slot_level: int | None = Field(default=None,ge=0,le=9,strict=True)
    area_aim: CombatAreaAim | None = None
    expected_revision: int = Field(ge=0)
    spell_index: int = Field(ge=0, le=999)
    ground_cell: CombatCell | None = None
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    target_entry_ids: list[str] | None = Field(default=None, min_length=1, max_length=20)


class CombatOpenHandChoice(BaseModel):
    effect: Literal["prone", "push", "no_reactions"]
    push_ft: Literal[5, 10, 15] = 15


class CombatHealingAllocation(BaseModel):
    target_entry_id: str = Field(min_length=1, max_length=160)
    amount: int = Field(strict=True, ge=1, le=100)


class CombatAreaPreview(BaseModel):
    slot_level: int | None = Field(default=None,ge=0,le=9,strict=True)
    expected_revision: int = Field(ge=0)
    spell_index: int | None = Field(default=None, ge=0, le=999)
    ground_cell: CombatCell | None = None
    feature_id: str | None = Field(default=None, min_length=1, max_length=80)
    area_aim: CombatAreaAim | None = None


class CombatClassActionRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    feature_id: str = Field(min_length=1, max_length=80)
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    healing_points: int | None = Field(default=None, ge=1, le=100)
    healing_allocations: list[CombatHealingAllocation] | None = Field(default=None, min_length=1, max_length=100)
    area_aim: CombatAreaAim | None = None
    strike_target_ids: list[str] | None = Field(default=None, min_length=2, max_length=2)
    open_hand_choices: list[CombatOpenHandChoice | None] | None = Field(default=None, min_length=2, max_length=2)


class CombatClassRestRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    rest: Literal["short", "long"] = "short"


class CombatEntryRuntimeUpdate(BaseModel):
    entry_id: str = Field(min_length=1, max_length=160)
    scene_state: CombatTokenState
    turn_resources: CombatTurnResources
    condition_keys: list[CombatConditionKey] | None = Field(default=None, max_length=50)
    timed_buffs: list[CombatTimedEffect] | None = Field(default=None, max_length=40)
    timed_debuffs: list[CombatTimedEffect] | None = Field(default=None, max_length=40)
    health: CombatHealthState | None = None
    attacks_per_action: int | None = Field(default=None, ge=1, le=8)
    spells: list[CombatSimpleSpell] | None = Field(default=None, max_length=100)
    spell_slots: list[CombatSpellSlot] | None = Field(default=None, max_length=9)


class UpdateCombatStateRequest(BaseModel):
    scene_preset: Literal["river-fort"] | None = None
    active: bool | None = None
    round: int | None = Field(default=None, ge=1, le=999)
    turn_index: int | None = Field(default=None, ge=0, le=999)
    scene_grid: CombatGridState | None = None
    entry_runtime: list[CombatEntryRuntimeUpdate] | None = Field(default=None, max_length=250)
    expected_revision: int | None = Field(default=None, ge=0)


class UpdateCombatantRequest(BaseModel):
    name: str | None = Field(default=None, max_length=120)
    hp_current: int | None = Field(default=None, ge=0, le=99999)
    hp_max: int | None = Field(default=None, ge=0, le=99999)
    ac: int | None = Field(default=None, ge=0, le=999)
    initiative: int | None = Field(default=None, ge=-99, le=999)
    status: str | None = Field(default=None, max_length=80)
    notes: str | None = Field(default=None, max_length=1000)


class CombatRollRequest(BaseModel):
    membership_id: int | None = None
    entry_id: str | None = Field(default=None, max_length=160)
    target_entry_id: str | None = Field(default=None, max_length=160)
    actor_name: str | None = Field(default=None, max_length=120)
    dice: str = Field(default="d20", max_length=16)
    modifier: int = Field(default=0, ge=-999, le=999)
    reason: str | None = Field(default=None, max_length=240)
    damage: int | None = Field(default=None, ge=0, le=99999)
    event_type: str | None = Field(default="roll", max_length=40)
    visibility: str | None = Field(default="public", max_length=32)
    outcome: str | None = Field(default=None, max_length=40)
    damage_type: str | None = Field(default=None, max_length=60)


class CombatD20Reroll(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    face: int = Field(default=1, ge=1, le=20)
    contexts: list[Literal["attack", "save", "check"]] = Field(min_length=1, max_length=3)


class CombatZeroHpGuard(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=120)
    total: int = Field(default=1, ge=1, le=20)
    reset_on: Literal["short_rest", "long_rest"] = "long_rest"


class CombatAreaDamageAction(AreaGeometry):
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=120)
    range_ft: float = Field(default=0,ge=0,le=1000)
    save_ability: Literal["str", "dex", "con", "int", "wis", "cha"]
    save_dc: int = Field(ge=1, le=40)
    damage_dice: str = Field(min_length=1, max_length=16)
    damage_type: str = Field(min_length=1, max_length=40)
    half_on_save: bool = True
    total: int = Field(default=1, ge=1, le=20)
    reset_on: Literal["short_rest", "long_rest"] = "short_rest"


class CombatDamageReaction(BaseModel):
    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=120)
    range_ft: float = Field(gt=0, le=300)
    save_ability: Literal["str", "dex", "con", "int", "wis", "cha"]
    save_dc: int = Field(ge=1, le=40)
    damage_dice: str = Field(min_length=1, max_length=16)
    damage_type: str = Field(min_length=1, max_length=40)
    total: int = Field(default=1, ge=1, le=20)
    reset_on: Literal["short_rest", "long_rest"] = "long_rest"


class AddCombatEnemyRequest(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    hp_current: int | None = Field(default=None, ge=0, le=99999)
    hp_max: int | None = Field(default=None, ge=0, le=99999)
    ac: int | None = Field(default=None, ge=0, le=999)
    initiative: int | None = Field(default=None, ge=-99, le=999)
    status: str | None = Field(default="hostile", max_length=80)
    notes: str | None = Field(default=None, max_length=1000)
    source: str | None = Field(default="manual", max_length=80)
    enemy_ref: str | None = Field(default=None, max_length=160)
    swim_ft: float = Field(default=0, ge=0, le=300)
    speed_ft: float = Field(default=30, ge=0, le=300)
    darkvision_ft: float = Field(default=0, ge=0, le=300)
    attacks_per_action: int = Field(default=1, ge=1, le=8)
    multiattack_same_kind: bool = False
    bonus_disengage: bool = False
    bonus_hide: bool = False
    bonus_approach: bool = False
    stealth_modifier: int = Field(default=0, ge=-30, le=40)
    passive_perception: int = Field(default=10, ge=0, le=50)
    attack_advantage_ally_radius_ft: float = Field(default=0, ge=0, le=300)
    ally_hit_damage: CombatAllyDamage | None = None
    surprise_damage_dice: str | None = Field(default=None, max_length=16)
    inorganic: bool = False
    creature_type: str = Field(default="", max_length=80)
    size: str = Field(default="medium", max_length=60)
    free_hand: bool = False
    athletics_modifier: int | None = Field(default=None, ge=-20, le=30)
    acrobatics_modifier: int | None = Field(default=None, ge=-20, le=30)
    attacks: list[dict[str, Any]] | None = None
    abilities: dict[str, Any] | None = None
    spell_slots: list[CombatSpellSlot] = Field(default_factory=list,max_length=9)
    spells: list[dict[str, Any]] | None = None
    d20_rerolls: list[CombatD20Reroll] = Field(default_factory=list, max_length=10)
    zero_hp_guards: list[CombatZeroHpGuard] = Field(default_factory=list, max_length=10)
    area_damage_actions: list[CombatAreaDamageAction] = Field(default_factory=list, max_length=10)
    damage_reactions: list[CombatDamageReaction] = Field(default_factory=list, max_length=10)


def create_gm_router(*, get_db) -> APIRouter:
    router = APIRouter(tags=["gm"])

    def now_iso() -> str:
        return datetime.utcnow().isoformat()

    def normalize_role_in_table(value: str | None) -> str:
        raw = str(value or "player").strip().lower()
        return "gm" if raw == "gm" else "player"

    def normalize_visibility(value: str | None) -> str:
        raw = str(value or "basic").strip().lower()
        return raw if raw in {"private", "basic", "sheet", "full"} else "basic"

    def normalize_visibility_scope(value: str | None) -> str:
        raw = str(value or "owner_only").strip().lower()
        return raw if raw in {"public", "gm_only", "owner_only", "revealed"} else "owner_only"

    def normalize_access_mode(value: str | None) -> str:
        raw = str(value or "open").strip().lower()
        return raw if raw in {"open", "restricted"} else "open"

    def normalize_token(value: str | None, fallback: str) -> str:
        raw = str(value or fallback or "table").strip().lower()
        normalized = "".join(
            ch if ch.isalnum() or ch in {"_", "-"} else "-"
            for ch in raw
        )
        while "--" in normalized:
            normalized = normalized.replace("--", "-")
        normalized = normalized.strip("-_")[:64]
        return normalized or f"table-{int(datetime.utcnow().timestamp())}"

    def ensure_default_character(db: Session, user: User) -> Character:
        character = (
            db.query(Character)
            .filter(Character.user_id == user.id)
            .order_by(Character.id.asc())
            .first()
        )
        if character:
            return character

        character = Character(
            user_id=user.id,
            name="Персонаж",
            class_name="",
            level=1,
            race="",
            alignment="",
            experience=0,
            stats={
                "str": 10,
                "dex": 10,
                "con": 10,
                "int": 10,
                "wis": 10,
                "cha": 10,
            },
            data={
                "quests": [],
                "history": [],
                "files": [],
                "player_notes": "",
                "gm_notes": "",
                "map": {
                    "active_layer": "world",
                    "zoom": 1,
                    "markers": [],
                },
                "lss": {},
            },
            gold=1000,
            inventory=[],
            cart=[],
            reserved=[],
            gm_notes={},
            cabinet_data={},
        )
        db.add(character)
        db.commit()
        db.refresh(character)
        return character

    def serialize_user_brief(user: User) -> dict[str, Any]:
        nickname = (user.nickname or "").strip()
        if not nickname:
            nickname = normalize_nickname_candidate(user.email.split("@", 1)[0]) or f"user_{user.id}"
        return {
            "id": user.id,
            "email": user.email,
            "nickname": nickname,
            "display_name": user.display_name or "",
            "bio": user.bio or "",
            "role": user.role,
            "is_active": bool(user.is_active),
        }

    sheet_sections = ("stats", "skills", "spells", "inventory", "equipment", "features", "story", "quests", "notes")

    def sheet_access(member):
        hidden = member.hidden_sections or {}
        saved = hidden.get("player_access", {})
        if not isinstance(saved, dict) or saved.get("character_id") != member.selected_character_id:
            saved = {}
        return {key: saved[key] if saved.get(key) in ("party", "gm") else "self" for key in sheet_sections}

    def shared_mode(table):
        return bool((((table.settings or {}).get("combat") or {}).get("scene_grid") or {}).get("opportunity_attacks"))

    def shared_sections(member, viewer_id, manager):
        root = get_character_lss_root(member.selected_character)
        text = root.get("text") if isinstance(root.get("text"), dict) else {}
        def plain(key):
            return parse_rich_text_to_plain(root.get(key) or text.get(key))
        def names(rows, field="name"):
            return [str(unwrap_lss_value(row.get(field)) or "").strip() for row in rows
                    if isinstance(row, dict) and row.get(field)] if isinstance(rows, list) else []
        data = extract_character_sheet_payload(member.selected_character, member)
        items = [r for r in (root.get("inventory") or []) if isinstance(r, dict)]
        meta = root.get("spellsMeta") or {}
        skills = root.get("skills") or {}
        data.update({
            "inventory": {"items": names([r for r in items if not r.get("equipped")]), "coins": data["inventory"]["coins"]},
            "equipment": names([r for r in items if r.get("equipped") is True]),
            "quests": plain("quests"),
            "notes": [plain(f"notes-{n}") for n in range(1, 7) if plain(f"notes-{n}")],
            "features": names(root.get("feats")) + ([plain("features")] if plain("features") else []),
            "skills": [k for k, v in skills.items() if isinstance(v, dict) and v.get("isProf")] if isinstance(skills, dict) else [],
        })
        if isinstance(meta, dict):
            cards = meta.get("cards") or meta.get("bookExpanded")
            data["spells"]["names"] = names(cards, "ru_name") or names(cards)
        for key in ("notes", "quests", "equipment", "features"):
            data["story"].pop(key, None)
        access = sheet_access(member)
        return {k: data[k] for k, scope in access.items()
                if member.user_id == viewer_id or scope == "party" or (manager and scope == "gm")}

    # Представление участника для конкретного зрителя: роль, выбранный герой и доступные разделы. Не выдавать сырой объект всем.
    def serialize_membership(
        entry: PartyMembership,
        *,
        viewer_user_id: int,
        can_manage: bool,
    ) -> dict[str, Any]:
        user = entry.user
        visibility_matrix = normalize_visibility_matrix(entry.hidden_sections, entry.visibility_preset)
        character_sheet = extract_character_sheet_payload(entry.selected_character, entry)
        visible_sheet = {
            section: value
            for section, value in character_sheet.items()
            if section == "portrait_url" or section == "identity" or can_view_scope(visibility_matrix.get(section, "owner_only"), viewer_user_id=viewer_user_id, membership=entry, can_manage=can_manage)
        }
        if shared_mode(entry.table):
            # Private sections are fetched on demand, never cached in the table list.
            visible_sheet = {key: value for key, value in visible_sheet.items()
                             if key in ("identity", "portrait_url", "combat")}
        resolved_name, name_source, lss_name = resolve_character_name(entry.selected_character, entry)
        return {
            "id": entry.id,
            "user_id": entry.user_id,
            "role_in_table": entry.role_in_table,
            "visibility_preset": entry.visibility_preset,
            "selected_character_id": entry.selected_character_id,
            "selected_character_name": resolved_name,
            "selected_character_name_source": name_source,
            "selected_character_lss_name": lss_name,
            "notes": (entry.notes or "") if can_manage else "",
            "hidden_sections": (entry.hidden_sections or {}) if can_manage else {},
            "visibility_matrix": visibility_matrix,
            "character_sheet": visible_sheet,
            "status": entry.status,
            "joined_at": entry.joined_at.isoformat() if entry.joined_at else now_iso(),
            "nickname": user.nickname if user else "",
            "email": user.email if user and (can_manage or entry.user_id == viewer_user_id) else "",
            "display_name": user.display_name if user else "",
        }

    def serialize_party_grant(entry: PartyGrant) -> dict[str, Any]:
        return {
            "id": entry.id,
            "table_id": entry.table_id,
            "membership_id": entry.membership_id,
            "target_user_id": entry.target_user_id,
            "item_id": entry.item_id,
            "item_name": entry.item.name if entry.item else entry.custom_name or "",
            "quantity": int(entry.quantity or 0),
            "grant_type": entry.grant_type,
            "notes": entry.notes or "",
            "created_by_user_id": entry.created_by_user_id,
            "created_by_nickname": entry.granted_by.nickname if entry.granted_by else "",
            "created_at": entry.created_at.isoformat() if entry.created_at else now_iso(),
        }

    def coerce_int(value: Any, fallback: int = 0) -> int:
        try:
            return int(value)
        except (TypeError, ValueError):
            return fallback

    def unwrap_lss_value(node: Any, fallback: Any = "") -> Any:
        if node is None:
            return fallback
        if isinstance(node, (str, int, float, bool)):
            return node
        if isinstance(node, dict):
            if "value" in node:
                return unwrap_lss_value(node.get("value"), fallback)
            if "score" in node:
                return unwrap_lss_value(node.get("score"), fallback)
            if "filled" in node and len(node) == 1:
                return unwrap_lss_value(node.get("filled"), fallback)
        return fallback

    def get_nested_value(payload: Any, path: str, fallback: Any = None) -> Any:
        current = payload
        for key in path.split("."):
            if not isinstance(current, dict):
                return fallback
            current = current.get(key)
            if current is None:
                return fallback
        return current

    def parse_rich_text_to_plain(value: Any) -> str:
        if value is None:
            return ""
        if isinstance(value, str):
            return value.strip()
        if isinstance(value, dict):
            if value.get("type") == "doc" and isinstance(value.get("content"), list):
                return " ".join(
                    text for text in (parse_rich_text_to_plain(item) for item in value.get("content", []))
                    if text
                ).strip()
            if "value" in value:
                return parse_rich_text_to_plain(value.get("value"))
            if "data" in value:
                return parse_rich_text_to_plain(value.get("data"))
            if isinstance(value.get("content"), list):
                return " ".join(
                    text for text in (parse_rich_text_to_plain(item) for item in value.get("content", []))
                    if text
                ).strip()
            if value.get("text"):
                return str(value.get("text") or "").strip()
        if isinstance(value, list):
            return " ".join(text for text in (parse_rich_text_to_plain(item) for item in value) if text).strip()
        return str(value).strip()

    def get_character_lss_root(character: Character | None) -> dict[str, Any]:
        if not character:
            return {}
        data = character.data if isinstance(character.data, dict) else {}
        root = data.get("lss") if isinstance(data.get("lss"), dict) else data
        if isinstance(root.get("data"), str):
            try:
                parsed = json.loads(root["data"])
                if isinstance(parsed, dict):
                    return parsed
            except Exception:
                return root
        if isinstance(root.get("data"), dict):
            return root["data"]
        return root if isinstance(root, dict) else {}

    def extract_portrait_url(source: dict[str, Any]) -> str:
        avatar = source.get("avatar") if isinstance(source.get("avatar"), dict) else {}
        media = source.get("media") if isinstance(source.get("media"), dict) else {}
        visual = source.get("visual") if isinstance(source.get("visual"), dict) else {}
        for candidate in [
            avatar.get("webp"),
            avatar.get("jpeg"),
            source.get("portrait"),
            source.get("portraitUrl"),
            source.get("avatarUrl"),
            source.get("imageUrl"),
            media.get("portrait"),
            media.get("image"),
            visual.get("portrait"),
            visual.get("avatar"),
        ]:
            value = str(candidate or "").strip()
            if value:
                return value
        return ""

    def resolve_character_name(character: Character | None, membership: PartyMembership | None = None) -> tuple[str, str, str]:
        manual_table_name = str(getattr(membership, "selected_character_name", "") or "").strip()
        if manual_table_name:
            return manual_table_name, "table_manual", manual_table_name
        manual_character_name = str(getattr(character, "name", "") or "").strip()
        root = get_character_lss_root(character)
        info = root.get("info") if isinstance(root.get("info"), dict) else {}
        lss_name = str(
            unwrap_lss_value(root.get("name"))
            or unwrap_lss_value(info.get("name"))
            or ""
        ).strip()
        manual_is_generic = manual_character_name.lower() in {"", "персонаж", "character"}
        if manual_character_name and not manual_is_generic:
            return manual_character_name, "character_manual", lss_name
        if lss_name:
            return lss_name, "lss", lss_name
        if manual_character_name:
            return manual_character_name, "fallback", lss_name
        return "Персонаж", "fallback", lss_name

    def default_visibility_matrix(preset: str) -> dict[str, str]:
        base = {
            "identity": "public",
            "combat": "public",
            "stats": "owner_only",
            "spells": "owner_only",
            "inventory": "gm_only",
            "equipment": "owner_only",
            "notes": "gm_only",
            "story": "owner_only",
        }
        normalized = normalize_visibility(preset)
        if normalized == "private":
            return {
                "identity": "owner_only",
                "combat": "owner_only",
                "stats": "owner_only",
                "spells": "owner_only",
                "inventory": "gm_only",
                "equipment": "owner_only",
                "notes": "gm_only",
                "story": "owner_only",
            }
        if normalized == "sheet":
            return {
                "identity": "public",
                "combat": "public",
                "stats": "public",
                "spells": "owner_only",
                "inventory": "owner_only",
                "equipment": "owner_only",
                "notes": "gm_only",
                "story": "owner_only",
            }
        if normalized == "full":
            return {
                "identity": "public",
                "combat": "public",
                "stats": "public",
                "spells": "revealed",
                "inventory": "revealed",
                "equipment": "revealed",
                "notes": "owner_only",
                "story": "revealed",
            }
        return base

    def normalize_visibility_matrix(hidden_sections: Any, preset: str) -> dict[str, str]:
        hidden = hidden_sections if isinstance(hidden_sections, dict) else {}
        raw_matrix = hidden.get("visibility_matrix") if isinstance(hidden.get("visibility_matrix"), dict) else {}
        matrix = default_visibility_matrix(preset)
        for key, value in raw_matrix.items():
            if key in matrix:
                matrix[key] = normalize_visibility_scope(value)
        return matrix

    def sanitize_hidden_sections(hidden_sections: Any, preset: str) -> dict[str, Any]:
        hidden = hidden_sections if isinstance(hidden_sections, dict) else {}
        sanitized = {
            key: value
            for key, value in hidden.items()
            if key != "visibility_matrix"
        }
        sanitized["visibility_matrix"] = normalize_visibility_matrix(hidden, preset)
        return sanitized

    def can_view_scope(scope: str, *, viewer_user_id: int, membership: PartyMembership, can_manage: bool) -> bool:
        normalized = normalize_visibility_scope(scope)
        if can_manage:
            return True
        if normalized in {"public", "revealed"}:
            return True
        if normalized == "owner_only":
            return membership.user_id == viewer_user_id
        return False

    def extract_character_sheet_payload(character: Character | None, membership: PartyMembership) -> dict[str, Any]:
        root = get_character_lss_root(character)
        info = root.get("info") if isinstance(root.get("info"), dict) else {}
        vitality = root.get("vitality") if isinstance(root.get("vitality"), dict) else {}
        stats = root.get("stats") if isinstance(root.get("stats"), dict) else {}
        spells = root.get("spells") if isinstance(root.get("spells"), dict) else {}
        coins = root.get("coins") if isinstance(root.get("coins"), dict) else {}
        name, _, lss_name = resolve_character_name(character, None)
        return {
            "portrait_url": extract_portrait_url(root),
            "identity": {
                "name": name,
                "lss_name": lss_name,
                "class_name": str(unwrap_lss_value(info.get("charClass")) or getattr(character, "class_name", "") or "").strip(),
                "subclass": str(unwrap_lss_value(info.get("charSubclass")) or "").strip(),
                "level": max(1, coerce_int(unwrap_lss_value(info.get("level")) or getattr(character, "level", 1), 1)),
                "race": str(unwrap_lss_value(info.get("race")) or getattr(character, "race", "") or "").strip(),
                "background": str(unwrap_lss_value(info.get("background")) or "").strip(),
                "alignment": str(unwrap_lss_value(info.get("alignment")) or getattr(character, "alignment", "") or "").strip(),
            },
            "combat": {
                "hp_current": max(0, coerce_int(unwrap_lss_value(vitality.get("hp-current")) or unwrap_lss_value(vitality.get("hp_current")) or 0, 0)),
                "hp_max": max(1, coerce_int(unwrap_lss_value(vitality.get("hp-max")) or unwrap_lss_value(vitality.get("hp_max")) or 1, 1)),
                "ac": max(0, coerce_int(unwrap_lss_value(vitality.get("ac")) or 10, 10)),
                "initiative": coerce_int(unwrap_lss_value(vitality.get("initiative")) or 0, 0),
                "speed": coerce_int(unwrap_lss_value(vitality.get("speed")) or 0, 0),
                "conditions": root.get("conditions") if isinstance(root.get("conditions"), list) else [],
            },
            "stats": [
                {
                    "key": key,
                    "score": coerce_int(unwrap_lss_value(value.get("score")) if isinstance(value, dict) else unwrap_lss_value(value), 10),
                }
                for key, value in stats.items()
            ],
            "spells": {
                "prepared_count": len(root.get("spells", {}).get("prepared", [])) if isinstance(root.get("spells", {}), dict) and isinstance(root.get("spells", {}).get("prepared"), list) else 0,
                "slots": {
                    key: {
                        "value": coerce_int(unwrap_lss_value(slot.get("value")) if isinstance(slot, dict) else 0, 0),
                        "filled": coerce_int(unwrap_lss_value(slot.get("filled")) if isinstance(slot, dict) else 0, 0),
                    }
                    for key, slot in spells.items()
                    if str(key).startswith("slots-")
                },
            },
            "inventory": {
                "weapons": [
                    {
                        "name": str(unwrap_lss_value(item.get("name")) or "").strip(),
                        "damage": str(unwrap_lss_value(item.get("dmg")) or "").strip(),
                        "notes": str(parse_rich_text_to_plain(item.get("notes")) or "").strip(),
                    }
                    for item in (root.get("weaponsList") if isinstance(root.get("weaponsList"), list) else [])
                    if isinstance(item, dict)
                ],
                "coins": {
                    key: coerce_int(unwrap_lss_value(value.get("value")) if isinstance(value, dict) else unwrap_lss_value(value), 0)
                    for key, value in coins.items()
                },
            },
            "story": {
                "appearance": parse_rich_text_to_plain(root.get("appearance")),
                "background": parse_rich_text_to_plain(root.get("text", {}).get("background") if isinstance(root.get("text"), dict) else ""),
                "personality": parse_rich_text_to_plain(root.get("personality")),
                "ideals": parse_rich_text_to_plain(root.get("ideals")),
                "flaws": parse_rich_text_to_plain(root.get("flaws")),
                "bonds": parse_rich_text_to_plain(root.get("bonds")),
                "traits": parse_rich_text_to_plain(root.get("traits")),
                "features": parse_rich_text_to_plain(root.get("features")),
                "equipment": parse_rich_text_to_plain(root.get("equipment")),
                "quests": parse_rich_text_to_plain(root.get("quests")),
                "notes": [
                    parse_rich_text_to_plain(root.get(f"notes-{index}"))
                    for index in range(1, 7)
                    if parse_rich_text_to_plain(root.get(f"notes-{index}"))
                ],
            },
        }

    def extract_character_combat_snapshot(character: Character | None, membership: PartyMembership) -> dict[str, Any]:
        root = get_character_lss_root(character)
        vitality = root.get("vitality") if isinstance(root.get("vitality"), dict) else {}
        info = root.get("info") if isinstance(root.get("info"), dict) else {}
        resolved_name, _, _ = resolve_character_name(character, membership)

        hp_max = max(
            1,
            coerce_int(
                unwrap_lss_value(vitality.get("hp-max"))
                or unwrap_lss_value(vitality.get("hp_max"))
                or root.get("hp_max")
                or getattr(character, "level", 10)
                or 10,
                10,
            ),
        )
        hp_current = max(
            0,
            coerce_int(
                unwrap_lss_value(vitality.get("hp-current"))
                or unwrap_lss_value(vitality.get("hp_current"))
                or root.get("hp_current")
                or hp_max,
                hp_max,
            ),
        )
        ac = max(
            0,
            coerce_int(
                unwrap_lss_value(vitality.get("ac")) or root.get("ac") or 10,
                10,
            ),
        )
        initiative = coerce_int(
            unwrap_lss_value(vitality.get("initiative")) or root.get("initiative") or 0,
            0,
        )
        level = max(
            1,
            coerce_int(
                unwrap_lss_value(info.get("level")) or root.get("level") or getattr(character, "level", 1) or 1,
                1,
            ),
        )
        class_name = str(
            unwrap_lss_value(info.get("charClass"))
            or unwrap_lss_value(info.get("class"))
            or getattr(character, "class_name", "")
            or ""
        ).strip()
        race = str(
            unwrap_lss_value(info.get("race"))
            or getattr(character, "race", "")
            or ""
        ).strip()

        subclass = str(unwrap_lss_value(info.get("charSubclass") or info.get("subclass") or root.get("subclass"))).strip().lower()
        life_domain = class_name.strip().lower() in {"cleric", "жрец"} and subclass in {"life", "life domain", "домен жизни", "жизнь"}

        return {
            "name": resolved_name,
            "hp_current": hp_current,
            "hp_max": hp_max,
            "ac": ac,
            "initiative": initiative,
            "initiative_modifier": coerce_int(
                unwrap_lss_value(vitality.get("initiative"), None),
                character_ability_modifier(root, character, "dex"),
            ),
            "ki_wisdom_modifier": character_ability_modifier(root, character, "wis"),
            "martial_arts_modifier": max(character_ability_modifier(root, character, "str"),
                                         character_ability_modifier(root, character, "dex")),
            "proficiency_bonus": 2 + (min(20, level) - 1) // 4,
            "level": level,
            "medicine_modifier": character_skill_modifier(root, character, level, "medicine", "wis"),
            "athletics_modifier": character_skill_modifier(root, character, level, "athletics", "str"),
            "acrobatics_modifier": character_skill_modifier(root, character, level, "acrobatics", "dex"),
            "free_hand": character_has_free_hand(root),
            "stealth_modifier": character_skill_modifier(root, character, level, "stealth", "dex"),
            "passive_perception": max(0, 10 + character_skill_modifier(root, character, level, "perception", "wis")),
            "saving_throws": character_save_modifiers(root, character, level),
            "class_name": class_name,
            "race": race,
            "d20_rerolls": character_d20_rerolls(race),
            "creature_type": str(unwrap_lss_value(info.get("creatureType"), "humanoid") or "humanoid"),
            "darkvision_ft": character_darkvision(root),
            "size": normalize_combat_size(info.get("size") or root.get("size")),
            "swim_ft": swim_speed(vitality.get("swim_ft", root.get("swim_ft", 0))),
            "speed_ft": walking_speed(vitality.get("speed"), fallback=root.get("speed", 30)),
            "attacks": character_basic_attacks(root),
            "attacks_per_action": basic_attack_limit(root),
            "spells": character_shared_spells(root, character, class_name, life_domain, level, subclass),
            "life_domain": life_domain,
            "divine_smite": levels_in_class(root, class_name, level, {"paladin", "паладин"}) >= 2,
            "colossus_slayer": (subclass in {"охотник", "hunter"}
                                and levels_in_class(root, class_name, level, {"ranger", "следопыт"}) >= 3
                                and unwrap_lss_value(info.get("hunterPrey")) == "colossus_slayer"),
            "spell_slots": character_shared_spell_slots(root),
            "class_actions": (character_class_actions(root, character, class_name, level, subclass)
                              + character_zero_hp_guards(race) + character_breath_actions(root, character, race, level)
                              + character_damage_reactions(root, character, race, level)),
        }

    def levels_in_class(root: dict, class_name: str, level: int, names: set[str]) -> int:
        progression = root.get("class_progression")
        if isinstance(progression, list) and progression:
            return sum(
                max(0, coerce_int(unwrap_lss_value(row.get("level")), 0))
                for row in progression if isinstance(row, dict) and any(
                    str(unwrap_lss_value(row.get(key))).strip().lower() in names
                    for key in ("class_id", "class_name", "name")
                )
            )
        return level if class_name.strip().lower() in names else 0

    def character_d20_rerolls(race: str) -> list[dict]:
        if not re.search(r"\b(?:полурослик(?:и)?|халфлинг(?:и)?|halflings?)\b", race.casefold()):
            return []
        return [CombatD20Reroll(name="Везучий", face=1, contexts=["attack", "save", "check"]).model_dump()]

    def zero_hp_guard_pool(guard: CombatZeroHpGuard) -> dict:
        return {**guard.model_dump(), "pool_only": True, "remaining": guard.total, "effect": "survive_at_one"}

    def character_zero_hp_guards(race: str) -> list[dict]:
        if not re.search(r"\b(?:полуорк(?:и)?|half[- ‑–]?orcs?)\b", race.casefold()):
            return []
        return [zero_hp_guard_pool(CombatZeroHpGuard(id="relentless_endurance", name="Непоколебимая стойкость"))]

    def area_damage_action(action: CombatAreaDamageAction) -> dict:
        return {**action.model_dump(), "remaining": action.total, "cost": "action", "effect": "area_damage"}

    def damage_reaction_pool(rule: CombatDamageReaction) -> dict:
        return {**rule.model_dump(), "pool_only": True, "remaining": rule.total, "effect": "damage_reaction"}

    def character_damage_reactions(root: dict, character: Character | None, race: str, level: int) -> list[dict]:
        info = root.get("info") if isinstance(root.get("info"), dict) else {}
        variant = str(unwrap_lss_value(info.get("subrace"), "") or "").strip().casefold()
        if level < 3 or race.strip().casefold() not in {"tiefling", "тифлинг", "тифлингша"} or variant not in {
            "", "обычный тифлинг", "tiefling-standard", "асмодей", "asmodeus", "тифлинг асмодея", "asmodeus tiefling",
        }:
            return []
        dc = 8 + 2 + (min(20, level) - 1) // 4 + character_ability_modifier(root, character, "cha")
        return [damage_reaction_pool(CombatDamageReaction(
            id="hellish_rebuke_racial", name="Адское возмездие", range_ft=60,
            save_ability="dex", save_dc=dc, damage_dice="3d10", damage_type="fire",
        ))]

    def character_breath_actions(root: dict, character: Character | None, race: str, level: int) -> list[dict]:
        if not re.search(r"\b(?:dragonborn|драконорожд[её]нн(?:ый|ая|ые))\b", race.casefold()):
            return []
        info = root.get("info") if isinstance(root.get("info"), dict) else {}
        variant = str(unwrap_lss_value(info.get("subrace"), "") or "").casefold()
        if re.search(r"ftd|chromatic|metallic|gem|цветн|металлическ|самоцвет|2024", variant + " " + race.casefold()):
            return []
        ancestry = str(unwrap_lss_value(info.get("draconicAncestry"), "") or "").strip().casefold()
        profiles = {
            "black": ("acid", "line", "dex"), "blue": ("lightning", "line", "dex"),
            "brass": ("fire", "line", "dex"), "bronze": ("lightning", "line", "dex"),
            "copper": ("acid", "line", "dex"), "gold": ("fire", "cone", "dex"),
            "green": ("poison", "cone", "con"), "red": ("fire", "cone", "dex"),
            "silver": ("cold", "cone", "con"), "white": ("cold", "cone", "con"),
        }
        profile = profiles.get(ancestry)
        if not profile:
            return []
        damage_type, shape, save_ability = profile
        dice_count = 2 + sum(level >= threshold for threshold in (6, 11, 16))
        constitution = character_ability_modifier(root, character, "con")
        proficiency = 2 + (min(20, level) - 1) // 4
        return [area_damage_action(CombatAreaDamageAction(
            id="dragonborn_breath", name="Дыхание дракона", shape=shape, length_ft=30 if shape == "line" else 15,
            save_ability=save_ability, save_dc=8 + proficiency + constitution, damage_dice=f"{dice_count}d6",
            damage_type=damage_type,
        ))]

    def character_has_free_hand(root: dict) -> bool:
        inventory = next((root[key] for key in ("inventory", "items", "equipped_items")
                          if isinstance(root.get(key), list)), [])
        occupied = set()
        for item in inventory:
            if not isinstance(item, dict) or item.get("equipped") is not True:
                continue
            snapshot = item.get("snapshot") or item
            if not isinstance(snapshot, dict):
                snapshot = item
            equip = snapshot.get("equip") or {}
            raw_slot = item.get("slot") or (equip.get("slot") if isinstance(equip, dict) else "")
            slot = str(raw_slot or "").lower().replace("_", "").replace("-", "").replace(" ", "")
            if slot in {"offhand", "shield"}:
                occupied.add("off")
            elif slot in {"mainhand", "weapon"}:
                occupied.add("main")
                weapon = snapshot.get("weapon")
                if isinstance(weapon, dict) and (weapon.get("handedness") == "two_handed"
                                                 or "two_handed" in (weapon.get("properties") or [])):
                    occupied.add("off")
        return len(occupied) < 2

    def character_class_actions(root: dict, character: Character | None, class_name: str, level: int, subclass: str) -> list[dict]:
        actions = []
        fighter_level = levels_in_class(root, class_name, level, {"fighter", "воин"})
        if fighter_level:
            actions.append({"id": "second_wind", "name": "Второе дыхание", "cost": "bonus_action",
                            "heal_dice": f"1d10+{min(20, fighter_level)}", "total": 1, "remaining": 1, "reset_on": "short_rest"})
        paladin_level = levels_in_class(root, class_name, level, {"paladin", "паладин"})
        if paladin_level:
            pool = min(20, paladin_level) * 5
            actions.append({"id": "lay_on_hands", "name": "Наложение рук", "cost": "action",
                            "total": pool, "remaining": pool, "reset_on": "long_rest"})
        cleric_level = levels_in_class(root, class_name, level, {"cleric", "жрец"})
        vengeance = paladin_level >= 3 and subclass in {"vengeance", "oath of vengeance", "клятва мести", "клятва возмездия"}
        if vengeance or cleric_level >= 2:
            channel_uses = 3 if cleric_level >= 18 else 2 if cleric_level >= 6 else 1
            actions.append({"id": "channel_divinity", "name": "Божественный канал", "pool_only": True,
                            "total": channel_uses, "remaining": channel_uses, "reset_on": "short_rest"})
        if vengeance:
            actions.append({"id": "vow_of_enmity", "name": "Обет вражды", "cost": "bonus_action",
                            "resource_id": "channel_divinity"})
        if cleric_level >= 2:
            wisdom = character_ability_modifier(root, character, "wis")
            actions.append({"id": "turn_undead", "name": "Изгнание нежити", "cost": "action", "resource_id": "channel_divinity",
                            "effect": "turn_creatures", "creature_types": ["undead", "нежить"], "radius_ft": 30,
                            "save_ability": "wis", "save_dc": 8 + (2 + (min(20, level) - 1) // 4) + wisdom,
                            "duration_rounds": 10})
            if subclass in {"life", "life domain", "домен жизни", "жизнь"}:
                actions.append({"id": "preserve_life", "name": "Сохранение жизни", "cost": "action",
                                "resource_id": "channel_divinity", "effect": "allocate_healing",
                                "healing_budget": 5 * min(20, cleric_level), "healing_cap_percent": 50, "radius_ft": 30})
        monk_level = levels_in_class(root, class_name, level, {"monk", "монах"})
        if monk_level >= 2:
            sides = 4 if monk_level < 5 else 6 if monk_level < 11 else 8 if monk_level < 17 else 10
            actions += [
                {"id": "ki", "name": "Ки", "pool_only": True, "total": monk_level, "remaining": monk_level, "reset_on": "short_rest"},
                {"id": "flurry_of_blows", "name": "Шквал ударов · ки", "cost": "bonus_action", "resource_id": "ki",
                 "damage_sides": sides, "open_hand": monk_level >= 3 and subclass in
                 {"путь открытой ладони", "way of the open hand", "open hand"}},
                patient_defense_action(),
                *step_of_the_wind_actions(),
            ]
        if monk_level >= 3:
            dexterity = character_ability_modifier(root, character, "dex")
            actions.append({"id": "deflect_missiles", "name": "Отражение снарядов", "cost": "reaction",
                            "effect": "reduce_attack_damage", "attack_kind": "ranged_weapon",
                            "reduction_dice": [1, 10, monk_level + dexterity],
                            "catch_projectile": character_has_free_hand(root), "return_resource_id": "ki",
                            "return_damage_sides": sides, "return_modifier": dexterity,
                            "return_normal_range": 20, "return_long_range": 60})
        return actions

    def character_ability_modifier(root: dict, character: Character | None, ability: str) -> int:
        stats = root.get("stats") or (character.stats if character else {}) or {}
        value = stats.get(ability, 10) if isinstance(stats, dict) else 10
        if isinstance(value, dict):
            value = value.get("score", value)
        return (coerce_int(unwrap_lss_value(value, 10), 10) - 10) // 2

    def character_save_modifiers(root: dict, character: Character | None, level: int) -> dict:
        stats = root.get("stats") or (character.stats if character else {}) or {}
        stats = stats if isinstance(stats, dict) else {}
        saves = root.get("saves")
        saves = saves if isinstance(saves, dict) else {}
        proficiency = 2 + (min(20, level) - 1) // 4
        modifiers = {}
        for ability in ("str", "dex", "con", "int", "wis", "cha"):
            stat = stats.get(ability, 10)
            score = stat.get("score", 10) if isinstance(stat, dict) else stat
            save = saves.get(ability)
            proficient = isinstance(save, dict) and unwrap_lss_value(save.get("isProf"), False) in (True, 1, "true")
            modifiers[ability] = (coerce_int(unwrap_lss_value(score, 10), 10) - 10) // 2 + (proficiency if proficient else 0)
        return modifiers

    def character_skill_modifier(root: dict, character: Character | None, level: int, skill: str, ability: str) -> int:
        skills = root.get("skills") or {}
        row = skills.get(skill, skills.get(skill.replace(" ", "_"))) if isinstance(skills, dict) else None
        rank = coerce_int(unwrap_lss_value(row.get("isProf"), 0), 0) if isinstance(row, dict) else 0
        return character_ability_modifier(root, character, ability) + max(0, min(2, rank)) * (2 + (min(20, level) - 1) // 4)

    def character_shared_spell_slots(root: dict) -> list[dict]:
        explicit = root.get("spell_slots") or root.get("spellSlots")
        if explicit:
            return safe_spell_slots(explicit)
        section = root.get("spells")
        if not isinstance(section, dict):
            return []
        rows = []
        for key, slot in section.items():
            match = re.fullmatch(r"slots-([1-9])", key)
            if match and isinstance(slot, dict):
                total = coerce_int(slot.get("value"), 0)
                filled = max(0, coerce_int(slot.get("filled"), 0))
                rows.append({"level": int(match[1]), "total": total, "remaining": max(0, total - filled)})
        return safe_spell_slots(rows)

    # name, catalog slug, spell level, range, geometry, size, dice, type, save, classes, extra effects
    area_cards = (
        ("Огненные ладони","burning-hands",1,15,"cone",15,"3d6","fire","dex",{"wizard","sorcerer"},{}),
        ("Волна грома","thunderwave",1,15,"cube",15,"2d8","thunder","con",{"wizard","sorcerer","bard","druid"},
         {"push_on_failed_save_ft":10}),
        ("Дребезги","shatter",2,60,"circle",10,"3d8","thunder","con",{"wizard","sorcerer","bard","warlock"},
         {"disadvantage_inorganic":True}),
        ("Огненный шар","fireball",3,150,"circle",20,"8d6","fire","dex",{"wizard","sorcerer"},{}),
        ("Молния","lightning-bolt",3,100,"line",100,"8d6","lightning","dex",{"wizard","sorcerer"},{}),
    )

    def character_shared_spells(root: dict, character: Character | None, class_name: str, life_domain: bool,
                                level: int, subclass: str) -> list[dict]:
        raw = root.get("spells")
        if not isinstance(raw, list) or not raw:
            raw = root.get("spellCards") or root.get("spellsCards") or []
        spells = safe_spell_rows(raw)
        class_key = class_name.strip().lower()
        mark_labels = {"метка охотника", "hunter's mark", "hunters mark", "spell-hunters-mark"}
        ranger = levels_in_class(root, class_name, level, {"ranger", "следопыт"}) >= 2
        vengeance = (levels_in_class(root, class_name, level, {"paladin", "паладин"}) >= 3
                     and subclass in {"vengeance", "oath of vengeance", "клятва мести", "клятва возмездия"})
        known_mark = any(
            any(str(unwrap_lss_value(row.get(key))).strip().lower() in mark_labels for key in ("name", "title", "id"))
            for row in (raw if isinstance(raw, list) else []) if isinstance(row, dict)
        )
        if vengeance or (ranger and known_mark):
            spells = [row for row in spells if row["name"].strip().lower() not in mark_labels]
            spells.append(CombatSimpleSpell(
                name="Метка охотника", mode="mark", level=1, cost="bonus_action", range_ft=90,
                damage_dice="1d6", concentration=True, duration_rounds=600,
            ).model_dump())
        ability = {"cleric": "wis", "жрец": "wis", "paladin": "cha", "паладин": "cha",
                   "bard": "cha", "бард": "cha"}.get(class_key)
        def has_spell_card(labels: set[str], *, known: bool = False) -> bool:
            return any(
                any(str(unwrap_lss_value(row.get(key))).strip().lower() in labels for key in ("name", "title", "id"))
                and (known or unwrap_lss_value(row.get("prepared", row.get("isPrepared")), False) in (True, 1, "true"))
                for row in (raw if isinstance(raw, list) else []) if isinstance(row, dict)
            )

        caster = {"волшебник":"wizard","чародей":"sorcerer","бард":"bard","друид":"druid","колдун":"warlock"}.get(class_key,class_key)
        cards = [c for source in (raw,root.get("spellCards"),root.get("spellsCards"))
                 if isinstance(source,list) for c in source if isinstance(c,dict)]
        for title,slug,circle,distance,shape,size,dice,kind,save,classes,extra in area_cards:
            if caster not in classes:
                continue
            labels = {title.casefold(),"spell-"+slug,slug.replace("-"," ")}
            matching = [c for c in cards if any(str(unwrap_lss_value(c.get(field))).strip().casefold() in labels
                        for field in ("catalog_id","id","name","title","ru_name","en_name"))]
            if not matching:
                continue
            spells = [s for s in spells if s["name"].strip().casefold() not in labels]
            if caster in {"wizard","druid"} and not any(
                    unwrap_lss_value(c.get("prepared",c.get("isPrepared")),False) in (True,1,"true") for c in matching):
                continue
            stat = {"wizard":"int","druid":"wis"}.get(caster,"cha")
            spells.append(CombatSimpleSpell(
                extra_dice_per_level=1, name=title,mode="save",level=circle,range_ft=distance,damage_dice=dice,damage_type=kind,
                area=AreaGeometry(shape=shape,length_ft=size,width_ft=5),save_ability=save,half_on_save=True,
                save_dc=10+(min(20,level)-1)//4+character_ability_modifier(root,character,stat),**extra,
            ).model_dump())
        magic_class = {"жрец":"cleric","паладин":"paladin","изобретатель":"artificer"}.get(caster,caster)
        for title,slug,mode,reach in (("Контрзаклинание","counterspell","counter",60),
                                      ("Рассеивание магии","dispel-magic","dispel",120)):
            labels = {title.casefold(),"spell-"+slug,slug.replace("-"," ")}
            eligible = {"wizard","sorcerer","warlock"}
            if mode=="dispel":
                eligible.update({"cleric","bard","druid","paladin","artificer"})
            if magic_class not in eligible:
                continue
            known = magic_class in {"bard","sorcerer","warlock"}
            if not any(any(str(unwrap_lss_value(c.get(k))).strip().casefold() in labels
                           for k in ("catalog_id","id","name","title","ru_name","en_name"))
                       and (known or unwrap_lss_value(c.get("prepared",c.get("isPrepared")),False) in (True,1,"true"))
                       for c in cards):
                continue
            stat = "int" if magic_class in {"wizard","artificer"} else "wis" if magic_class in {"cleric","druid"} else "cha"
            spells = [s for s in spells if s["name"].strip().casefold() not in labels]
            spells.append(CombatSimpleSpell(name=title,mode=mode,level=3,range_ft=reach,casting_stat=stat,
                cost="reaction" if mode=="counter" else "action",effect_allies_only=False).model_dump())
        longstrider_labels = {"скороход", "длинноход", "longstrider", "spell-longstrider"}
        longstrider_known = class_key in {"ranger", "следопыт", "bard", "бард"}
        if (longstrider_known or class_key in {"wizard", "волшебник", "druid", "друид", "artificer", "изобретатель"}) and has_spell_card(
            longstrider_labels, known=longstrider_known,
        ):
            spells = [row for row in spells if row["name"].strip().lower() not in longstrider_labels]
            spells.append(CombatSimpleSpell(
                name="Скороход", mode="effect", level=1, range_ft=5, duration_rounds=600, speed_delta_ft=10,
            ).model_dump())
        ray_labels = {"луч холода", "ray of frost", "spell-ray-of-frost"}
        ray_ability = {"sorcerer": "cha", "чародей": "cha", "wizard": "int", "волшебник": "int",
                       "artificer": "int", "изобретатель": "int"}.get(class_key)
        if ray_ability and has_spell_card(ray_labels, known=True):
            spells = [row for row in spells if row["name"].strip().lower() not in ray_labels]
            proficiency = 2 + (min(20, level) - 1) // 4
            modifier = character_ability_modifier(root, character, ray_ability)
            dice_count = 1 + sum(level >= threshold for threshold in (5, 11, 17))
            spells.append(CombatSimpleSpell(
                name="Луч холода", mode="attack", level=0, range_ft=60,
                attack_bonus=proficiency + modifier, damage_dice=f"{dice_count}d8", damage_type="cold",
                duration_rounds=1, speed_delta_ft=-10,
            ).model_dump())
        wizard = class_key in {"wizard", "волшебник"}
        sorcerer = class_key in {"sorcerer", "чародей"}
        if wizard or sorcerer:
            for labels, definition in (
                ({"щит", "shield", "spell-shield"}, CombatSimpleSpell(
                    name="Щит", mode="effect", level=1, cost="reaction", range_ft=5, duration_rounds=1, ac_bonus=5,
                    blocks_projectile_tag="magic_missile",
                )),
                ({"волшебная стрела", "magic missile", "spell-magic-missile"}, CombatSimpleSpell(
                    extra_targets_per_level=1, name="Волшебная стрела", mode="projectiles", level=1, range_ft=120,
                    target_limit=3, damage_dice="1d4+1", damage_type="force", projectile_tag="magic_missile",
                )),
            ):
                if has_spell_card(labels, known=sorcerer):
                    spells = [row for row in spells if row["name"].strip().lower() not in labels]
                    spells.append(definition.model_dump())
        hold_labels = {"удержание личности", "hold person", "spell-hold-person"}
        hold_stat = {
            "cleric": "wis", "жрец": "wis", "druid": "wis", "друид": "wis", "wizard": "int", "волшебник": "int",
            "bard": "cha", "бард": "cha", "sorcerer": "cha", "чародей": "cha", "warlock": "cha", "колдун": "cha",
        }.get(class_key)
        knows_spells = class_key in {"bard", "бард", "sorcerer", "чародей", "warlock", "колдун"}
        oath_spell = vengeance and levels_in_class(root, class_name, level, {"paladin", "паладин"}) >= 5
        if oath_spell or (hold_stat and has_spell_card(hold_labels, known=knows_spells)):
            spells = [row for row in spells if row["name"].strip().lower() not in hold_labels]
            hold_modifier = character_ability_modifier(root, character, "cha" if oath_spell else hold_stat)
            spells.append(CombatSimpleSpell(
                extra_targets_per_level=1, target_spacing_ft=30, name="Удержание личности", mode="save", level=2, range_ft=60,
                concentration=True, duration_rounds=10, save_ability="wis", save_condition="paralyzed",
                save_dc=8 + 2 + (min(20, level) - 1) // 4 + hold_modifier, repeat_save_end_turn=True,
                target_creature_types=["humanoid", "гуманоид"],
            ).model_dump())
        entangle_labels = {"опутывание", "entangle", "spell-entangle"}
        if class_key in {"druid", "друид"} and has_spell_card(entangle_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in entangle_labels]
            spells.append(CombatSimpleSpell(
                name="Опутывание", mode="save", level=1, range_ft=90, concentration=True, duration_rounds=10,
                save_condition="restrained", save_ability="str", ground_square_ft=20,
                save_dc=10 + (min(20, level) - 1) // 4 + character_ability_modifier(root, character, "wis"),
            ).model_dump())
        if not ability:
            return spells

        faith_labels = {"щит веры", "shield of faith", "spell-shield-of-faith"}
        if class_key in {"cleric", "жрец", "paladin", "паладин"} and has_spell_card(faith_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in faith_labels]
            spells.append(CombatSimpleSpell(
                name="Щит веры", mode="effect", level=1, cost="bonus_action", range_ft=60,
                concentration=True, duration_rounds=100, ac_bonus=2, effect_allies_only=False,
            ).model_dump())

        bless_labels = {"благословение", "bless", "spell-bless"}
        bane_labels = {"порча", "bane", "spell-bane"}
        stats = root.get("stats") or root.get("abilities") or (character.stats if character else {}) or {}
        value = stats.get(ability) if isinstance(stats, dict) else None
        score = coerce_int(unwrap_lss_value(value.get("score") if isinstance(value, dict) and "score" in value else value, 10), 10)
        modifier = (score - 10) // 2
        aid_labels = {"подмога", "aid", "spell-aid"}
        if class_key in {"cleric", "жрец", "paladin", "паладин"} and has_spell_card(aid_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in aid_labels]
            spells.append(CombatSimpleSpell(
                name="Подмога", mode="effect", level=2, range_ft=30, duration_rounds=4800,
                hp_max_bonus=5, extra_hp_per_level=5, target_limit=3, effect_allies_only=False,
            ).model_dump())
        thunderous_labels = {"громовая кара", "thunderous smite", "spell-thunderous-smite"}
        if class_key in {"paladin", "паладин"} and has_spell_card(thunderous_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in thunderous_labels]
            spells.append(CombatSimpleSpell(
                name="Громовая кара", mode="effect", level=1, cost="bonus_action", range_ft=5,
                concentration=True, duration_rounds=10, melee_hit_rider=CombatMeleeHitRider(
                    damage_dice="2d6", damage_type="thunder", save_ability="str",
                    save_dc=8 + 2 + (min(20, level) - 1) // 4 + modifier, push_ft=10, prone=True,
                ),
            ).model_dump())
        guiding_labels = {"направляющий снаряд", "guiding bolt", "spell-guiding-bolt"}
        if class_key in {"cleric", "жрец"} and has_spell_card(guiding_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in guiding_labels]
            spells.append(CombatSimpleSpell(
                extra_dice_per_level=1, name="Направляющий снаряд", mode="attack", level=1, range_ft=120,
                attack_bonus=2 + (min(20, level) - 1) // 4 + modifier, damage_dice="4d6", damage_type="radiant",
                duration_rounds=1, next_attack_advantage=True,
            ).model_dump())
        for labels, name, sides, cost, reach, automatic in (
            ({"лечащее слово", "healing word", "spell-healing-word"}, "Лечащее слово", 4, "bonus_action", 60, False),
            ({"лечение ран", "cure wounds", "spell-cure-wounds"}, "Лечение ран", 8, "action", 5, life_domain),
        ):
            if cost == "bonus_action" and ability != "wis":
                continue
            if automatic or has_spell_card(labels, known=class_key in {"bard", "бард"}):
                spells = [row for row in spells if row["name"].strip().lower() not in labels]
                spells.append(CombatSimpleSpell(
                    extra_dice_per_level=1, name=name, mode="heal", level=1, range_ft=reach, cost=cost,
                    damage_dice=f"1d{sides}{modifier:+d}",
                ).model_dump())
        if life_domain or has_spell_card(bless_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in bless_labels]
            spells.append(CombatSimpleSpell(
                extra_targets_per_level=1, name="Благословение", mode="roll_buff", level=1, range_ft=30,
                concentration=True, duration_rounds=10, roll_bonus_die=4, target_limit=3,
            ).model_dump())
        if vengeance or (class_key in {"cleric", "жрец", "bard", "бард"} and
                         has_spell_card(bane_labels, known=class_key in {"bard", "бард"})):
            spells = [row for row in spells if row["name"].strip().lower() not in bane_labels]
            spells.append(CombatSimpleSpell(
                extra_targets_per_level=1, name="Порча", mode="roll_buff", level=1, range_ft=30, roll_modifier_sign=-1,
                concentration=True, duration_rounds=10, roll_bonus_die=4, target_limit=3,
                save_ability="cha", save_dc=max(1, min(40, 10 + (min(20, level) - 1) // 4 + modifier)),
            ).model_dump())
        return spells

    def patient_defense_action() -> dict:
        return {"id": "patient_defense", "name": "Терпеливая оборона · ки", "cost": "bonus_action",
                "resource_id": "ki", "effect": "dodge"}

    def step_of_the_wind_actions() -> list[dict]:
        return [
            {"id": f"step_of_the_wind_{effect}", "name": f"Шаг ветра · {label}",
             "cost": "bonus_action", "resource_id": "ki", "effect": effect, "jump_multiplier": 2}
            for effect, label in (("dash", "Рывок"), ("disengage", "Отход"))
        ]

    def normalized_class_actions(raw: Any) -> list[dict]:
        actions = [dict(row) for row in raw if isinstance(row, dict)] if isinstance(raw, list) else []
        legacy = next((row for row in actions if row.get("id") == "flurry_of_blows" and not row.get("resource_id")
                       and "total" in row and "remaining" in row), None)
        if legacy:
            actions.append({"id": "ki", "name": "Ки", "pool_only": True,
                            "total": legacy.pop("total"), "remaining": legacy.pop("remaining"),
                            "reset_on": legacy.pop("reset_on", "short_rest")})
            legacy["resource_id"] = "ki"
            actions.append(patient_defense_action())
        old_vow = next((row for row in actions if row.get("id") == "vow_of_enmity" and not row.get("resource_id")
                        and "total" in row and "remaining" in row), None)
        if old_vow:
            actions.append({"id": "channel_divinity", "name": "Божественный канал", "pool_only": True,
                            "total": old_vow.pop("total"), "remaining": old_vow.pop("remaining"),
                            "reset_on": old_vow.pop("reset_on", "short_rest")})
            old_vow["resource_id"] = "channel_divinity"
        if any(row.get("id") == "ki" and row.get("pool_only") for row in actions):
            known = {row.get("id"): row for row in actions}
            for wind_action in step_of_the_wind_actions():
                if wind_action["id"] in known:
                    known[wind_action["id"]].setdefault("jump_multiplier", wind_action["jump_multiplier"])
                else:
                    actions.append(wind_action)
        return actions

    def class_action_pool(actions: list[dict], action: dict) -> dict:
        resource_id = action.get("resource_id")
        if resource_id:
            return next((row for row in actions if row.get("pool_only") and row.get("id") == resource_id), {})
        return action

    def carry_class_uses(actions: list[dict], existing: dict, character_id: int) -> list[dict]:
        previous = {row["id"]: row for row in normalized_class_actions(existing.get("class_actions"))
                    if "id" in row} if existing.get("selected_character_id") == character_id else {}
        return [{**row, "remaining": max(0, min(row["total"], coerce_int(
            previous.get(row["id"], {}).get("remaining"), row["total"]
        )))} if "total" in row else dict(row) for row in actions]

    def character_basic_attacks(root: dict) -> list[dict]:
        weapons = root.get("weaponsList") or root.get("attacksList") or []
        if not isinstance(weapons, list):
            return []
        attacks = []
        for weapon in weapons:
            if not isinstance(weapon, dict):
                continue
            kind = unwrap_lss_value(weapon.get("attack_type") or weapon.get("attack_kind") or weapon.get("kind"), "")
            bonus = unwrap_lss_value(weapon.get("mod", weapon.get("attack_bonus")), None)
            if bonus in (None, "") or not re.fullmatch(r"[+-]?\d+", str(bonus).strip()):
                continue
            attack = {
                "name": str(unwrap_lss_value(weapon.get("name")) or "Рукопашная атака"),
                "attack_type": kind,
                "attack_bonus": int(bonus),
                "reach_ft": coerce_int(unwrap_lss_value(weapon.get("reach_ft"), 5), 5),
                "range_ft": unwrap_lss_value(weapon.get("range_ft")),
                "range_long_ft": unwrap_lss_value(weapon.get("range_long_ft")),
                "range": unwrap_lss_value(weapon.get("range")),
                "damage_dice": str(unwrap_lss_value(weapon.get("dmg") or weapon.get("damage_dice"))).lower().replace("к", "d"),
                "damage_type": unwrap_lss_value(weapon.get("damage_type"), ""),
                "on_hit_save": weapon.get("on_hit_save"),
                "unarmed": weapon.get("unarmed") is True,
                "catchable_projectile": unwrap_lss_value(weapon.get("catchable_projectile"), False) is True,
            }
            if normalize_basic_attack(attack):
                attacks.append(attack)
        return attacks

    def walking_speed(value: Any, *, fallback: Any = 30) -> float:
        raw = unwrap_lss_value(value, None)
        if raw in (None, ""):
            raw = unwrap_lss_value(fallback, 30)
        match = re.fullmatch(r"\s*(\d+(?:[.,]\d+)?)\s*(?:фт\.?|фут(?:ов|а)?|feet|ft\.?)?\s*", str(raw), re.I)
        return min(300, float(match[1].replace(",", "."))) if match else 30

    def swim_speed(value):
        raw = unwrap_lss_value(value, 0)
        return min(300, float(raw)) if re.fullmatch(r"[0-9]{1,3}(?:[.][0-9]+)?", str(raw)) else 0

    def character_darkvision(root: dict) -> int:
        raw_senses = root.get("senses")
        senses = unwrap_lss_value(raw_senses, raw_senses) or {}
        if isinstance(senses, dict):
            value = unwrap_lss_value(senses.get("darkvision_ft") or senses.get("darkvision"))
        else:
            match = re.search(r"(?:darkvision|т[её]мное зрение)\s*[:—-]?\s*(\d+)", str(senses), re.I)
            value = match[1] if match else 0
        return min(300, max(0, coerce_int(value, 0)))

    def basic_attack_limit(entry: dict) -> int:
        return min(8, max(1, coerce_int(unwrap_lss_value(entry.get("attacks_per_action"), 1), 1)))

    def normalize_combat_size(value: Any) -> str:
        value = str(unwrap_lss_value(value, "")).strip().lower()
        for size, pattern in (
            ("gargantuan", r"gargantuan|исполин|колосс|гигант|громадн"),
            ("huge", r"huge|огромн"),
            ("large", r"large|больш"),
            ("small", r"small|маленьк|малый"),
            ("tiny", r"tiny|крошеч"),
        ):
            if re.search(pattern, value):
                return size
        return "medium"

    def combat_footprint(entry: dict) -> int:
        return {"large": 2, "huge": 3, "gargantuan": 4}.get(entry.get("size"), 1)

    def read_combat_skill(row: dict, skill: str, ability: str) -> int:
        abilities = row.get("abilities")
        score = unwrap_lss_value(abilities.get(ability), 10) if isinstance(abilities, dict) else 10
        return coerce_int(row.get(f"{skill}_modifier"), (coerce_int(score, 10) - 10) // 2)

    # Приведение участника боя к ожидаемому формату: характеристики, ресурсы, состояния и геометрия.
    def normalize_combat_entry(payload: Any, index: int = 0) -> dict[str, Any]:
        row = payload if isinstance(payload, dict) else {}
        membership_id = coerce_int(row.get("membership_id"), 0)
        entry_type = str(row.get("entry_type") or ("member" if membership_id > 0 else "enemy")).strip() or "enemy"
        entry_id = str(
            row.get("entry_id")
            or (f"member:{membership_id}" if membership_id > 0 else f"enemy:{index + 1}")
        ).strip()
        return {
            "reaction_modes": dict(row.get("reaction_modes") or {}),
            "entry_id": entry_id,
            "entry_type": entry_type,
            "size": normalize_combat_size(row.get("size")),
            "membership_id": coerce_int(row.get("membership_id"), 0),
            "user_id": coerce_int(row.get("user_id"), 0),
            "selected_character_id": coerce_int(row.get("selected_character_id"), 0),
            "name": str(row.get("name") or f"Участник {index + 1}").strip(),
            "role_in_table": normalize_role_in_table(row.get("role_in_table")),
            "hp_current": max(0, coerce_int(row.get("hp_current"), 0)),
            "hp_max": max(0, coerce_int(row.get("hp_max"), 0)),
            "ac": max(0, coerce_int(row.get("ac"), 0)),
            "initiative": coerce_int(row.get("initiative"), 0),
            "initiative_roll": row.get("initiative_roll"),
            "initiative_modifier": row.get("initiative_modifier"),
            "martial_arts_modifier": coerce_int(row.get("martial_arts_modifier"), 0),
            "ki_wisdom_modifier": coerce_int(row.get("ki_wisdom_modifier"), 0),
            "proficiency_bonus": coerce_int(row.get("proficiency_bonus"), 2),
            "status": str(row.get("status") or "ready").strip(),
            "notes": str(row.get("notes") or "").strip(),
            "source": str(row.get("source") or "table").strip(),
            "enemy_ref": str(row.get("enemy_ref") or "").strip(),
            "attacks": row.get("attacks") if isinstance(row.get("attacks"), list) else [],
            "attacks_per_action": basic_attack_limit(row),
            "multiattack_same_kind": row.get("multiattack_same_kind") is True,
            "bonus_disengage": row.get("bonus_disengage") is True,
            "bonus_hide": row.get("bonus_hide") is True,
            "bonus_approach": row.get("bonus_approach") is True,
            "stealth_modifier": coerce_int(row.get("stealth_modifier"), 0),
            "passive_perception": max(0, coerce_int(row.get("passive_perception"), 10)),
            "stealth_total": row.get("stealth_total") if isinstance(row.get("stealth_total"), int) else None,
            "stealth_spotted_by": row.get("stealth_spotted_by") if isinstance(row.get("stealth_spotted_by"), list) else [],
            "attack_advantage_ally_radius_ft": walking_speed(row.get("attack_advantage_ally_radius_ft"), fallback=0),
            "ally_hit_damage": row.get("ally_hit_damage") if isinstance(row.get("ally_hit_damage"), dict) else None,
            "ally_hit_damage_used_turn": str(row.get("ally_hit_damage_used_turn") or ""),
            "surprise_damage_dice": str(row.get("surprise_damage_dice") or ""),
            "speed_ft": walking_speed(row.get("speed_ft")), "swim_ft": swim_speed(row.get("swim_ft")),
            "darkvision_ft": min(300, max(0, coerce_int(row.get("darkvision_ft"), 0))),
            "abilities": row.get("abilities") if isinstance(row.get("abilities"), dict) else {},
            "saving_throws": row.get("saving_throws") if isinstance(row.get("saving_throws"), dict) else {},
            "spells": row.get("spells") if isinstance(row.get("spells"), list) else [],
            "d20_rerolls": row.get("d20_rerolls") if isinstance(row.get("d20_rerolls"), list) else None,
            "race": row.get("race") if isinstance(row.get("race"), str) else None,
            "spell_slots": safe_spell_slots(row.get("spell_slots")),
            "life_domain": row.get("life_domain") is True,
            "divine_smite": row.get("divine_smite") is True,
            "colossus_slayer": row.get("colossus_slayer") is True,
            "colossus_slayer_used_turn": str(row.get("colossus_slayer_used_turn") or ""),
            "medicine_modifier": coerce_int(row.get("medicine_modifier"), 0),
            "athletics_modifier": read_combat_skill(row, "athletics", "str"),
            "acrobatics_modifier": read_combat_skill(row, "acrobatics", "dex"),
            "sheet_ac_base": row.get("sheet_ac_base"),
            "free_hand": row.get("free_hand") is True,
            "death_successes": max(0, min(3, coerce_int(row.get("death_successes"), 0))),
            "death_failures": max(0, min(3, coerce_int(row.get("death_failures"), 0))),
            "last_death_roll": row.get("last_death_roll") if isinstance(row.get("last_death_roll"), int) else None,
            "inorganic": row.get("inorganic") is True,
            "creature_type": str(row.get("creature_type") or "").strip().lower(),
            "class_actions": normalized_class_actions(row.get("class_actions")),
            "scene_state": row.get("scene_state") if isinstance(row.get("scene_state"), dict) else None,
            "temp_hp": max(0, coerce_int(row.get("temp_hp"), 0)),
            "resistances": row.get("resistances") if isinstance(row.get("resistances"), list) else [],
            "immunities": row.get("immunities") if isinstance(row.get("immunities"), list) else [],
            "vulnerabilities": row.get("vulnerabilities") if isinstance(row.get("vulnerabilities"), list) else [],
            "turn_resources": row.get("turn_resources") if isinstance(row.get("turn_resources"), dict) else None,
            "condition_keys": row.get("condition_keys") if isinstance(row.get("condition_keys"), list) else [],
            "buffs": row.get("buffs") if isinstance(row.get("buffs"), list) else [],
            "concentration": row.get("concentration") if isinstance(row.get("concentration"), dict) else None,
            "debuffs": row.get("debuffs") if isinstance(row.get("debuffs"), list) else [],
        }

    def normalize_combat_log_entry(payload: Any, index: int = 0) -> dict[str, Any]:
        row = payload if isinstance(payload, dict) else {}
        return {
            "id": str(row.get("id") or f"log_{index}_{int(datetime.utcnow().timestamp())}"),
            "type": str(row.get("type") or "note").strip(),
            "event_type": str(row.get("event_type") or row.get("type") or "note").strip(),
            "membership_id": coerce_int(row.get("membership_id"), 0),
            "entry_id": str(row.get("entry_id") or "").strip(),
            "target_entry_id": str(row.get("target_entry_id") or "").strip(),
            "target_name": str(row.get("target_name") or "").strip(),
            "actor_name": str(row.get("actor_name") or "Система").strip(),
            "dice": str(row.get("dice") or "").strip(),
            "modifier": coerce_int(row.get("modifier"), 0),
            "roll_total": coerce_int(row.get("roll_total"), 0),
            "damage": coerce_int(row.get("damage"), 0),
            "outcome": str(row.get("outcome") or "").strip(),
            "damage_type": str(row.get("damage_type") or "").strip(),
            "visibility": normalize_visibility_scope(row.get("visibility")),
            "round": max(1, coerce_int(row.get("round"), 1)),
            "reason": str(row.get("reason") or "").strip(),
            "text": str(row.get("text") or "").strip(),
            "created_at": str(row.get("created_at") or now_iso()),
        }

    def find_combat_entry(combat: dict[str, Any], *, entry_id: str | None = None, membership_id: int | None = None) -> dict[str, Any] | None:
        entries = combat.get("entries", [])
        if entry_id:
            for row in entries:
                if str(row.get("entry_id") or "").strip() == str(entry_id).strip():
                    return row
        if membership_id is not None:
            for row in entries:
                if coerce_int(row.get("membership_id"), 0) == int(membership_id):
                    return row
        return None

    def merchant_allowed(table, trader_id):
        return table.trader_access_mode != "restricted" or any(
            row.trader_id == trader_id and row.is_enabled for row in table.trader_accesses)

    def visible_merchants(table, grid, viewer, manage, active):
        locations = grid.get("merchants") or {}
        db = object_session(table)
        if not locations or not db or not manage and (not active or not viewer):
            return []
        rows = db.query(Trader.id,Trader.name,Trader.type).filter(Trader.id.in_(locations.values()))
        names = {row.id:row for row in rows}
        result = []
        for key, tid in locations.items():
            trader = names.get(tid)
            if not trader or not manage and not merchant_allowed(table,tid):
                continue
            x,y = map(int,key.split(","))
            step = grid["grid_size_ft"]
            point = dict(x=x*step,y=y*step,z=grid.get("elevations",{}).get(key,0))
            if manage or point_is_visible(grid,viewer,point):
                result.append(dict(cell=[x,y],id=tid,name=trader.name,type=trader.type))
        return result

    # Проекция общего боя для конкретного пользователя. Здесь важно не только отобразить, но и исключить скрытые данные из ответа.
    def serialize_combat(entry: PartyTable, *, viewer_user_id: int, can_manage: bool) -> dict[str, Any]:
        settings = entry.settings if isinstance(entry.settings, dict) else {}
        raw = settings.get("combat") if isinstance(settings.get("combat"), dict) else {}
        members_count = max(len(entry.memberships), 1)
        membership_map = {membership.id: membership for membership in entry.memberships}
        entries = [
            normalize_combat_entry(item, index)
            for index, item in enumerate(raw.get("entries") if isinstance(raw.get("entries"), list) else [])
        ]
        grid = raw.get("scene_grid") or {}
        prune_grapples(entries, grid)
        shared_player_view = bool(grid.get("opportunity_attacks")) and not can_manage
        viewer = next((row for row in entries if row["membership_id"] in membership_map and
                       membership_map[row["membership_id"]].user_id == viewer_user_id and row["scene_state"]), None)
        projected = project_shared_vision(grid, viewer, entries) if shared_player_view else None
        hydrated_entries: list[dict[str, Any]] = []
        visible_hp_ids = set()
        active_index = min(max(0, coerce_int(raw.get("turn_index"), 0)), max(len(entries) - 1, 0))
        next_index = next((index for index in ((active_index + offset) % len(entries) for offset in range(1, len(entries)))
                           if entries[index]["hp_current"] > 0 or needs_death_save(entries[index])), None)
        projected_turn_index = -1
        for index, row in enumerate(entries):
            if projected is not None and row["entry_id"] not in projected["visible_ids"]:
                continue
            normalized = normalize_combat_entry(row, index)
            normalized.pop("sheet_ac_base", None)
            membership = membership_map.get(int(normalized.get("membership_id") or 0))
            if "grappled" in combat_conditions(row) and "grappled" not in normalized["condition_keys"]:
                normalized["condition_keys"].append("grappled")
            if normalized["turn_resources"]:
                normalized["turn_resources"].update(
                    effective_speed=effective_speed(row), movement_remaining=movement_left(row), swim_remaining=movement_left(row, True) if row.get("swim_ft") else 0,
                )
                if grid.get("movement_rules") == "basic_grid" and index == active_index:
                    normalized["turn_resources"]["jump_range"] = jump_range(normalized, membership)
            if membership:
                sheet = extract_character_sheet_payload(membership.selected_character, membership)
                visibility_matrix = normalize_visibility_matrix(membership.hidden_sections, membership.visibility_preset)
                resolved_name, _, _ = resolve_character_name(membership.selected_character, membership)
                normalized["name"] = resolved_name or normalized["name"]
                normalized["portrait_url"] = sheet.get("portrait_url", "")
                normalized["level"] = sheet.get("identity", {}).get("level", 1)
                normalized["class_name"] = sheet.get("identity", {}).get("class_name", "")
                normalized["race"] = sheet.get("identity", {}).get("race", "")
                normalized["visibility_preset"] = membership.visibility_preset
                normalized["visibility_matrix"] = visibility_matrix
                normalized["entity_kind"] = "player" if membership.role_in_table == "player" else "gm"
                if can_view_scope(visibility_matrix.get("combat", "owner_only"), viewer_user_id=viewer_user_id, membership=membership, can_manage=can_manage):
                    visible_hp_ids.add(row["entry_id"])
                else:
                    normalized["hp_current"] = 0
                    normalized["hp_max"] = 0
                    normalized["ac"] = 0
            else:
                normalized["portrait_url"] = ""
                normalized["level"] = 0
                normalized["class_name"] = ""
                normalized["race"] = ""
                normalized["entity_kind"] = "enemy" if normalized["entry_type"] == "enemy" else "npc"
            if normalized["entry_type"] == "enemy" and not can_manage:
                normalized["hp_current"] = 0
                normalized["hp_max"] = 0
                normalized["ac"] = 0
            if not can_manage and (
                normalized["entry_type"] == "enemy"
                or not membership
                or not can_view_scope(visibility_matrix.get("combat", "owner_only"), viewer_user_id=viewer_user_id, membership=membership, can_manage=can_manage)
            ):
                normalized["temp_hp"] = 0
            # The server cannot yet determine line of sight. Share only the
            # viewer's own visible token until it can filter by scene visibility.
            if not can_manage:
                token = normalized.get("scene_state") or {}
                if not membership or membership.user_id != viewer_user_id or token.get("hidden") or not token.get("visible_to_players"):
                    normalized.pop("scene_state", None)
                    normalized.pop("turn_resources", None)
                    normalized.pop("condition_keys", None)
                    normalized.pop("saving_throws", None)
                    for field in ("stealth_total", "stealth_spotted_by", "stealth_modifier", "passive_perception"):
                        normalized.pop(field, None)
                    for field in ("medicine_modifier", "death_successes", "death_failures", "last_death_roll"):
                        normalized.pop(field, None)
                    normalized.pop("buffs", None)
                    normalized.pop("debuffs", None)
                    for field in ("resistances", "immunities", "vulnerabilities"):
                        normalized.pop(field, None)
                else:
                    for field in ("buffs", "debuffs"):
                        normalized[field] = [
                            {key: value for key, value in effect.items() if key not in {"source_entry_id", "source_name", "cast_id", "expires_at"}}
                            for effect in normalized[field]
                            if isinstance(effect, dict) and effect.get("visibility") == "public"
                        ]
            if projected is not None:
                if row is not viewer:
                    token = row["scene_state"]
                    normalized = {
                        "entry_id": row["entry_id"],
                        "entry_type": row["entry_type"],
                        "entity_kind": normalized["entity_kind"],
                        "size": row["size"],
                        "name": normalized["name"] if membership or token.get("name_revealed") else "Неизвестное существо",
                        "portrait_url": normalized["portrait_url"] if membership or token.get("name_revealed") else "",
                        "down": bool(membership and row["hp_current"] == 0 and not is_dead_for_healing(row)),
                        "dying": needs_death_save(row),
                        "scene_state": {key: token[key] for key in ("x", "y", "z") if key in token},
                    }
                    normalized["scene_state"]["visible_to_players"] = True
                else:
                    normalized["scene_state"] = {
                        key: value for key, value in normalized["scene_state"].items() if key != "detected_by"
                    }
                    normalized["scene_state"].update(visible_to_players=True, hidden=False)
                    normalized.pop("stealth_spotted_by", None)
                    concentration = normalized.get("concentration")
                    normalized["concentration"] = {"name": concentration["name"]} if concentration else None
                if index == active_index:
                    projected_turn_index = len(hydrated_entries)
            if grid.get("opportunity_attacks"):
                if not raw.get("active"):
                    phase = "upcoming"
                elif index == active_index:
                    phase = "current"
                elif row["hp_current"] == 0 and not needs_death_save(row):
                    phase = "out"
                else:
                    phase = "past" if index < active_index else "upcoming"
                normalized["initiative_phase"] = phase
                normalized["initiative_next"] = bool(raw.get("active") and index == next_index)
            if "class_actions" in normalized:
                actions = normalized["class_actions"]
                normalized["class_resources"] = [action for action in actions if not action.get("resource_id")]
                normalized["class_actions"] = [
                    {**action, **{key: pool[key] for key in ("total", "remaining", "reset_on") if key in pool}}
                    for action in actions if not action.get("pool_only") and (pool := class_action_pool(actions, action))
                ]
            conditions = combat_conditions(row)
            if "condition_keys" in normalized:
                normalized["condition_keys"] = sorted(conditions)
            if "paralyzed" in conditions:
                normalized["paralyzed"] = True
            if any(isinstance(effect, dict) and effect.get("mechanic") == "next_attack_advantage"
                   and [max(1, coerce_int(raw.get("round"), 1)), active_index] <= effect.get("expires_after", []) for effect in row["debuffs"]):
                normalized["next_attack_advantage"] = True
            if (grid.get("opportunity_attacks") and raw.get("active") and row["scene_state"]
                    and (can_manage or entries[active_index] is viewer)):
                actor = entries[active_index]
                if row is actor:
                    preview = {"distance": 0, "cover": 0}
                elif actor["scene_state"] and clearly_sees_combatant(grid, actor, row):
                    line = direct_line(grid, actor, row)
                    preview = ({"distance": line[0], "cover": line[1],
                                "maneuver_size_ok": combat_size_rank(row) <= combat_size_rank(actor) + 1}
                               if line else {"blocked": "full"})
                else:
                    preview = {"blocked": "unseen"}
                if not preview.get("blocked"):
                    if can_manage or actor["entry_type"] == row["entry_type"]:
                        preview["healable"] = can_receive_healing(row)
                    if any(action["id"] == "vow_of_enmity" for action in actor["class_actions"]):
                        preview["conscious"] = row["hp_current"] > 0 and "unconscious" not in row["condition_keys"]
                    preview["dead"] = is_dead_for_healing(row)
                normalized["attack_preview"] = preview
            normalized.pop("reaction_modes", None)
            if raw.get("active") and (
                (can_manage and row["entry_type"] == "enemy") or row is viewer
            ):
                normalized["reaction_options"] = reaction_options(row, grid)
            hydrated_entries.append(normalized)
        logs = []
        if not shared_player_view:
            raw_log = raw.get("log")
            for index, item in enumerate(raw_log if isinstance(raw_log, list) else []):
                if not isinstance(item, dict):
                    continue
                event = normalize_combat_log_entry(item, index)
                if not can_manage:
                    scope = str(item.get("visibility") or "").strip().lower()
                    author = membership_map.get(event["membership_id"])
                    own = author and author.user_id == viewer_user_id and author.status == "active"
                    if scope not in {"public", "revealed"} and not (scope == "owner_only" and own):
                        continue
                logs.append(event)
        logs = logs[-80:]
        return {
            "active": bool(raw.get("active", False)),
            "round": max(1, coerce_int(raw.get("round"), 1)),
            "turn_index": projected_turn_index if projected is not None else active_index,
            **({"vision": {key: value for key, value in projected.items() if key != "visible_ids"}} if projected is not None else {}),
            "lighting": lighting_projection(grid, projected, viewer) if grid and (can_manage or projected is not None) else None,
            "entries": hydrated_entries,
            "ability_check": public_ability_check(raw.get("ability_check"), viewer, can_manage) if raw.get("active") else None,
            **({"check_catalog": {"stats": CHECK_STATS, "skills": CHECK_SKILLS}} if can_manage else {}),
            "trap_events": [event for event in raw.get("trap_events", [])
                            if can_manage or viewer and viewer["entry_id"] == event["actor_id"]],
            **({"door_keys": door_key_choices(entry)} if can_manage and grid else {}),
            "loot_options": loot_view(raw,grid,entries,entries[active_index],can_manage)
                if entries and raw.get("active") and grid.get("opportunity_attacks")
                and (can_manage or entries[active_index] is viewer) and pack_character(entry,entries[active_index]) else [],
            **({"loot_list": {key: pile_summary(data["items"]) for key,data in raw.get("enemy_loot",{}).items()}}
               if can_manage else {}),
            "zones": zone_view(raw,grid,viewer,can_manage),
            "chests": chest_view(entry,raw,grid,viewer,can_manage,entries[active_index] if entries and raw.get("active") else None),
            "ground_items": ground_view(raw.get("ground_items", []), grid, viewer, can_manage),
            **({"item_uses": ITEM_USES, "periodic_rules": PERIODIC_RULES} if can_manage else {}),
            "pack": pack_options(entry, grid, entries, entries[active_index], viewer, can_manage)
                if entries and raw.get("active") and grid.get("opportunity_attacks") else {},
            "pickup_ids": [i["id"] for i in ground_view(raw.get("ground_items", []), grid, entries[active_index], False, True)]
                if entries and raw.get("active") and (can_manage or entries[active_index] is viewer)
                and pack_character(entry,entries[active_index]) else [],
            "door_options": door_actions(entry, grid, entries[active_index])
                if entries and raw.get("active") and (can_manage or entries[active_index] is viewer) else [],
            "disarm_options": list(known_traps(grid, entries[active_index], adjacent=True))
                if entries and raw.get("active") and (can_manage or entries[active_index] is viewer) else [],
            "map_image": raw.get("map_image") if can_manage or raw.get("active") else None,
            "map_merchants": visible_merchants(entry,grid,viewer,can_manage,raw.get("active")),
            "scene_grid": raw.get("scene_grid") if can_manage or not raw.get("scene_grid") else {
                **visible_movement_limits(grid, viewer),
                "elevations": visible_grid_layer(grid, viewer),
                "doors": visible_doors(grid, viewer),
                "traps": known_traps(grid, viewer),
                "surfaces": visible_grid_layer(grid, viewer, "surfaces"),
                "climbs": [edge for edge in grid.get("climbs", []) if viewer and all(
                    point_is_visible(grid, viewer, {"x": x * grid["grid_size_ft"], "y": y * grid["grid_size_ft"]})
                    for x, y in (edge["a"], edge["b"]))],
                **{key: value for key, value in raw["scene_grid"].items()
                if key in {"backdrop", "width", "height", "grid_size_ft", "movement_rules", "opportunity_attacks", "vision_radius_ft", "ambient_light"}}
            },
            "revision": max(0, coerce_int(raw.get("revision"), 0)),
            "movement_reaction": None if raw.get("pending_defense") else serialize_movement_reaction(raw, entry, viewer_user_id, can_manage),
            "last_shared_attack": public_shared_attack(raw, viewer, can_manage),
            "spell_terrain": visible_spell_terrain({**raw, "entries": entries}, viewer, can_manage),
            "smite_choice": public_smite_choice(raw, viewer, can_manage),
            "defense_choice": public_defense_choice(raw, entry, viewer_user_id, can_manage),
            "can_move_mark": bool(raw.get("active") and entries and (can_manage or entries[active_index] is viewer)
                                  and (entries[active_index]["turn_resources"] or {}).get("bonus_action_available")
                                  and mark_to_transfer(raw, entries[active_index])),
            "class_action_options": shared_class_action_options(
                {**raw, "entries": entries}, entries[active_index], hydrated_entries, visible_hp_ids, can_manage,
            ) if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "spell_options": shared_spell_options(entries[active_index], entries, {row["entry_id"] for row in hydrated_entries})
                if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "attack_limit": basic_attack_limit(entries[active_index]) if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else 1,
            "maneuver_options": shared_maneuver_options(entries[active_index], entries)
                if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "climb_choices": climb_choices({**raw, "entries": entries}, entries[active_index], can_manage)
                if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "grapple_controls": grapple_controls(entries, viewer, can_manage, projected),
            "attack_options": [
                {"index": index, "name": attack["name"], "reach": attack["reach"],
                 "normal_range": attack["normal_range"], "long_range": attack["long_range"]}
                for index, item in enumerate(entries[active_index]["attacks"] if entries and (can_manage or entries[active_index] is viewer) else [])
                if (attack := normalize_basic_attack(item))
            ] if grid.get("opportunity_attacks") else [],
            "log": logs,
            "updated_at": str(raw.get("updated_at") or entry.updated_at.isoformat() if entry.updated_at else now_iso()),
            "members_count": members_count,
        }

    # Граница изменения общего боя: сверяем ожидаемую ревизию, учитываем ожидающие реакции и создаём следующий снимок в settings.
    def mutate_combat_state(
        db: Session, table: PartyTable, *, expected_revision: int | None = None,
        allow_pending_reaction: bool = False, allow_pending_smite: bool = False,
        allow_pending_defense: bool = False, preserve_flurry: bool = False,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        # Refresh after taking the row lock so even an already-loaded table
        # compares against the version written by the preceding transaction.
        if db.get_bind().dialect.name == "sqlite":
            db.execute(update(PartyTable).where(PartyTable.id == table.id).values(updated_at=PartyTable.updated_at))
        db.refresh(table, attribute_names=["settings"], with_for_update=True)
        settings = dict(table.settings or {}) if isinstance(table.settings, dict) else {}
        raw = settings.get("combat") if isinstance(settings.get("combat"), dict) else {}
        revision = max(0, coerce_int(raw.get("revision"), 0))
        if expected_revision is not None and revision != expected_revision:
            raise HTTPException(status_code=409, detail={"code": "stale_combat_revision", "revision": revision})
        pending_reaction = raw.get("movement_reaction")
        if pending_reaction and not allow_pending_reaction:
            raise HTTPException(status_code=409, detail={"code": "movement_reaction_pending", "revision": revision})
        pending_smite = raw.get("pending_smite")
        if pending_smite and not allow_pending_smite:
            raise HTTPException(status_code=409, detail="Сначала заверши выбор Божественной кары")
        pending_defense = raw.get("pending_defense")
        if pending_defense and not allow_pending_defense:
            raise HTTPException(status_code=409, detail="Сначала заверши выбор защитной реакции")
        combat = {
            "map_image": raw.get("map_image"),
            "enemy_loot": raw.get("enemy_loot", {}),
            "zones": raw.get("zones",[]),
            "chests": raw.get("chests", {}),
            "ground_items": list(raw.get("ground_items", [])),
            "trap_events": [],
            "ability_check": raw.get("ability_check"),
            "pending_defense": pending_defense,
            "pending_smite": pending_smite,
            "movement_reaction": pending_reaction,
            "last_shared_attack": raw.get("last_shared_attack"),
            "active": bool(raw.get("active", False)),
            "round": max(1, coerce_int(raw.get("round"), 1)),
            "turn_index": max(0, coerce_int(raw.get("turn_index"), 0)),
            "scene_grid": raw.get("scene_grid"),
            "revision": revision + 1,
            "entries": [
                normalize_combat_entry(item, index)
                for index, item in enumerate(raw.get("entries") if isinstance(raw.get("entries"), list) else [])
            ],
            "log": [
                normalize_combat_log_entry(item, index)
                for index, item in enumerate(raw.get("log") if isinstance(raw.get("log"), list) else [])
            ][-80:],
            "updated_at": now_iso(),
        }
        prune_grapples(combat["entries"], combat["scene_grid"])
        membership_by_id = {membership.id: membership for membership in table.memberships}
        for entry in combat["entries"]:
            if entry["d20_rerolls"] is not None and entry["race"] is not None:
                continue
            membership = membership_by_id.get(entry["membership_id"])
            character = membership.selected_character if membership else None
            race = entry["race"] or ""
            if entry["race"] is None and character and character.id == entry["selected_character_id"]:
                info = get_character_lss_root(character).get("info")
                value = unwrap_lss_value(info.get("race")) if isinstance(info, dict) else ""
                race = str(value or character.race or "").strip()
                action_ids = {row.get("id") for row in entry["class_actions"]}
                entry["class_actions"].extend(row for row in character_zero_hp_guards(race) if row["id"] not in action_ids)
            entry["race"] = race
            if entry["d20_rerolls"] is None:
                entry["d20_rerolls"] = character_d20_rerolls(race)
        if not preserve_flurry and combat["turn_index"] < len(combat["entries"]):
            current = combat["entries"][combat["turn_index"]]
            if current["turn_resources"]:
                current["turn_resources"]["flurry_ready"] = False
        settings["combat"] = combat
        table.settings = settings
        return settings, combat

    # Журнал общего боя хранится вместе с состоянием; представление для игрока формируется отдельной проекцией.
    def append_combat_log(combat: dict[str, Any], **payload: Any) -> dict[str, Any]:
        entry = normalize_combat_log_entry(
            {
                "id": f"log_{int(datetime.utcnow().timestamp() * 1000)}_{random.randint(100, 999)}",
                "created_at": now_iso(),
                **payload,
            }
        )
        combat["log"] = [*combat.get("log", []), entry][-60:]
        combat["updated_at"] = now_iso()
        return entry

    def build_turn_log_entry(combat: dict[str, Any]) -> dict[str, Any]:
        entries = combat.get("entries", [])
        turn_index = min(max(0, coerce_int(combat.get("turn_index"), 0)), max(len(entries) - 1, 0))
        current = entries[turn_index] if entries else {}
        actor_name = str(current.get("name") or "Неизвестный").strip() or "Неизвестный"
        return append_combat_log(
            combat,
            type="turn",
            event_type="turn",
            actor_name=actor_name,
            entry_id=str(current.get("entry_id") or "").strip(),
            visibility="public",
            round=max(1, coerce_int(combat.get("round"), 1)),
            text=f"Раунд {max(1, coerce_int(combat.get('round'), 1))}: ход {actor_name}",
        )

    # Сборка состояния общего стола, участников, доступов и боя с учётом прав зрителя.
    def serialize_table(entry: PartyTable, *, viewer_user_id: int, can_manage: bool) -> dict[str, Any]:
        traders = []
        for access in sorted(entry.trader_accesses, key=lambda row: row.trader.name.lower() if row.trader else ""):
            traders.append(
                {
                    "id": access.id,
                    "trader_id": access.trader_id,
                    "name": access.trader.name if access.trader else f"Trader #{access.trader_id}",
                    "notes": access.notes or "",
                    "is_enabled": bool(access.is_enabled),
                }
            )

        grants = sorted(
            entry.grants,
            key=lambda row: row.created_at or datetime.min,
            reverse=True,
        )[:20]

        return {
            "id": entry.id,
            "title": entry.title,
            "token": entry.token,
            "status": entry.status,
            "notes": entry.notes or "",
            "trader_access_mode": entry.trader_access_mode or "open",
            "owner_user_id": entry.owner_user_id,
            "viewer_can_manage": can_manage,
            "created_at": entry.created_at.isoformat() if entry.created_at else now_iso(),
            "updated_at": entry.updated_at.isoformat() if entry.updated_at else now_iso(),
            "members": [
                serialize_membership(member, viewer_user_id=viewer_user_id, can_manage=can_manage)
                for member in entry.memberships
            ],
            "trader_accesses": traders,
            "shared_traders": [trader["name"] for trader in traders if trader["is_enabled"]],
            "grants": [serialize_party_grant(grant) for grant in grants],
            "combat": serialize_combat(entry, viewer_user_id=viewer_user_id, can_manage=can_manage),
        }

    def get_table_with_relations(db: Session, table_id: int) -> PartyTable:
        table = (
            db.query(PartyTable)
            .options(
                joinedload(PartyTable.memberships).joinedload(PartyMembership.user),
                joinedload(PartyTable.memberships).joinedload(PartyMembership.selected_character),
                joinedload(PartyTable.trader_accesses).joinedload(PartyTraderAccess.trader),
                joinedload(PartyTable.grants).joinedload(PartyGrant.item),
                joinedload(PartyTable.grants).joinedload(PartyGrant.granted_by),
            )
            .filter(PartyTable.id == table_id)
            .first()
        )
        if not table:
            raise HTTPException(status_code=404, detail="Стол не найден")
        return table

    def get_table_gm_membership(table: PartyTable, user_id: int) -> PartyMembership | None:
        for membership in table.memberships:
            if membership.user_id == user_id and membership.role_in_table == "gm":
                return membership
        return None

    # Управление столом разрешено администратору, владельцу или GM-участнику этого стола. Одна глобальная роль GM недостаточна.
    def require_table_gm_access(
        db: Session,
        table_id: int,
        current_user: User,
    ) -> PartyTable:
        table = get_table_with_relations(db, table_id)
        if current_user.role == "admin":
            return table
        if table.owner_user_id == current_user.id:
            return table
        membership = get_table_gm_membership(table, current_user.id)
        if membership:
            return table
        raise HTTPException(status_code=403, detail="Нет доступа к управлению этим столом")

    # Доступ к столу получают администратор, владелец или его участник. Иначе сервер отвечает 403.
    def require_table_membership_access(
        db: Session,
        table_id: int,
        current_user: User,
    ) -> PartyTable:
        table = get_table_with_relations(db, table_id)
        if current_user.role == "admin":
            return table
        if table.owner_user_id == current_user.id:
            return table
        membership = get_membership_for_user(table, current_user.id)
        if membership:
            return table
        raise HTTPException(status_code=403, detail="Нет доступа к этому столу")

    def find_user_for_invite(
        db: Session,
        *,
        user_id: int | None,
        nickname: str | None,
        email: str | None,
    ) -> User:
        user = None
        if user_id is not None:
            user = db.query(User).filter(User.id == user_id).first()
        elif nickname:
            normalized = normalize_nickname_candidate(nickname)
            user = db.query(User).filter(User.nickname == normalized).first()
        elif email:
            user = db.query(User).filter(User.email == str(email or "").strip().lower()).first()

        if not user:
            raise HTTPException(
                status_code=404,
                detail="Пользователь для приглашения не найден",
            )
        return user

    def get_membership_for_user(table: PartyTable, user_id: int) -> PartyMembership | None:
        for membership in table.memberships:
            if membership.user_id == user_id:
                return membership
        return None

    def get_item_or_404(db: Session, item_id: int) -> Item:
        item = db.query(Item).filter(Item.id == item_id).first()
        if not item:
            raise HTTPException(status_code=404, detail="Предмет не найден")
        return item

    def get_trader_or_404(db: Session, trader_id: int) -> Trader:
        trader = db.query(Trader).filter(Trader.id == trader_id).first()
        if not trader:
            raise HTTPException(status_code=404, detail="Торговец не найден")
        return trader

    def get_or_create_user_item(db: Session, user_id: int, item_id: int) -> UserItem:
        row = (
            db.query(UserItem)
            .filter(UserItem.user_id == user_id, UserItem.item_id == item_id)
            .first()
        )
        if row:
            return row

        row = UserItem(
            user_id=user_id,
            item_id=item_id,
            quantity=0,
            source="gm_grant",
        )
        db.add(row)
        db.flush()
        return row

    @router.post("/gm/activate")
    def activate_gm_mode(
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        ensure_default_character(db, current_user)
        if current_user.role != "admin":
            current_user.role = "gm"
            db.add(current_user)
            db.commit()
            db.refresh(current_user)
        return {
            "status": "ok",
            "user": serialize_user_brief(current_user),
            "gm_mode": {
                "enabled": True,
                "scope": "global-test",
            },
        }

    @router.post("/gm/deactivate")
    def deactivate_gm_mode(
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        ensure_default_character(db, current_user)
        if current_user.role != "admin":
            current_user.role = "player"
            db.add(current_user)
            db.commit()
            db.refresh(current_user)
        return {
            "status": "ok",
            "user": serialize_user_brief(current_user),
            "gm_mode": {
                "enabled": current_user.role == "gm",
                "scope": "global-test",
            },
        }

    @router.get("/profile/me")
    def get_my_profile(
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        nickname = (current_user.nickname or "").strip()
        if not nickname:
            current_user.nickname = build_unique_nickname(
                db,
                email=current_user.email,
            )
            db.add(current_user)
            db.commit()
            db.refresh(current_user)

        ensure_default_character(db, current_user)
        return {
            "status": "ok",
            "user": serialize_user_brief(current_user),
        }

    @router.patch("/profile/me")
    def update_my_profile(
        payload: ProfileUpdateRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        if payload.nickname is not None:
            normalized = normalize_nickname_candidate(payload.nickname)
            if len(normalized) < 3:
                raise HTTPException(
                    status_code=400,
                    detail="Ник должен содержать минимум 3 символа",
                )

            existing = db.query(User).filter(User.nickname == normalized).first()
            if existing and existing.id != current_user.id:
                raise HTTPException(status_code=400, detail="Такой ник уже занят")
            current_user.nickname = normalized

        if payload.display_name is not None:
            current_user.display_name = str(payload.display_name or "").strip()[:120]

        if payload.bio is not None:
            current_user.bio = str(payload.bio or "").strip()[:1200]

        db.add(current_user)
        db.commit()
        db.refresh(current_user)

        return {
            "status": "ok",
            "user": serialize_user_brief(current_user),
        }

    @router.get("/gm/users/search")
    def search_users(
        q: str = Query(default="", max_length=80),
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        needle = str(q or "").strip().lower()
        if not needle:
            return {
                "status": "ok",
                "users": [],
            }

        rows = (
            db.query(User)
            .filter(
                User.is_active.is_(True),
                or_(
                    User.nickname.ilike(f"%{needle}%"),
                    User.email.ilike(f"%{needle}%"),
                    User.display_name.ilike(f"%{needle}%"),
                ),
            )
            .order_by(User.nickname.asc(), User.email.asc())
            .limit(20)
            .all()
        )

        return {
            "status": "ok",
            "users": [serialize_user_brief(row) for row in rows],
        }

    @router.get("/gm/items/search")
    def search_items(
        q: str = Query(default="", max_length=120),
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        query = db.query(Item)
        needle = str(q or "").strip()
        if needle:
            query = query.filter(Item.name.ilike(f"%{needle}%"))

        rows = query.order_by(Item.name.asc()).limit(30).all()
        return {
            "status": "ok",
            "items": [
                {
                    "id": row.id,
                    "name": row.name,
                    "category": row.category,
                    "rarity": row.rarity,
                }
                for row in rows
            ],
        }

    @router.get("/gm/traders/search")
    def search_traders(
        q: str = Query(default="", max_length=120),
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        query = db.query(Trader)
        needle = str(q or "").strip()
        if needle:
            query = query.filter(Trader.name.ilike(f"%{needle}%"))

        rows = query.order_by(Trader.name.asc()).limit(40).all()
        return {
            "status": "ok",
            "traders": [
                {
                    "id": row.id,
                    "name": row.name,
                    "type": row.type,
                    "region": row.region,
                }
                for row in rows
            ],
        }

    @router.get("/gm/master-room")
    def get_master_room(
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        tables = (
            db.query(PartyTable)
            .options(
                joinedload(PartyTable.memberships).joinedload(PartyMembership.user),
                joinedload(PartyTable.trader_accesses).joinedload(PartyTraderAccess.trader),
                joinedload(PartyTable.grants).joinedload(PartyGrant.item),
                joinedload(PartyTable.grants).joinedload(PartyGrant.granted_by),
            )
            .join(PartyMembership, PartyMembership.table_id == PartyTable.id)
            .filter(
                PartyMembership.user_id == current_user.id,
            )
            .order_by(PartyTable.updated_at.desc(), PartyTable.id.desc())
            .all()
        )

        owned = (
            db.query(PartyTable)
            .options(
                joinedload(PartyTable.memberships).joinedload(PartyMembership.user),
                joinedload(PartyTable.trader_accesses).joinedload(PartyTraderAccess.trader),
                joinedload(PartyTable.grants).joinedload(PartyGrant.item),
                joinedload(PartyTable.grants).joinedload(PartyGrant.granted_by),
            )
            .filter(PartyTable.owner_user_id == current_user.id)
            .order_by(PartyTable.updated_at.desc(), PartyTable.id.desc())
            .all()
        )

        deduped: dict[int, PartyTable] = {}
        for entry in [*owned, *tables]:
            deduped[entry.id] = entry

        return {
            "status": "ok",
            "tables": [
                serialize_table(
                    entry,
                    viewer_user_id=current_user.id,
                    can_manage=bool(entry.owner_user_id == current_user.id or get_table_gm_membership(entry, current_user.id)),
                )
                for entry in deduped.values()
            ],
        }

    @router.post("/gm/tables")
    def create_table(
        payload: CreateTableRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        character = ensure_default_character(db, current_user)

        table = PartyTable(
            owner_user_id=current_user.id,
            title=str(payload.title).strip(),
            token=uuid4().hex[:16] if payload.shared_battle else normalize_token(payload.token, str(payload.title)),
            notes=str(payload.notes or "").strip(),
            trader_access_mode=normalize_access_mode(payload.trader_access_mode),
            status="active",
            settings={"combat": {"scene_grid": river_fort_grid() if payload.scene_preset == "river-fort" else {
                "width": 40, "height": 30, "grid_size_ft": 5,
                "movement_rules": "basic_grid", "opportunity_attacks": True,
            }}} if payload.shared_battle else {},
        )
        db.add(table)
        db.flush()

        membership = PartyMembership(
            table_id=table.id,
            user_id=current_user.id,
            role_in_table="gm",
            visibility_preset="full",
            selected_character_id=character.id,
            selected_character_name=resolve_character_name(character)[0],
            hidden_sections={},
            notes="",
            status="active",
        )
        db.add(membership)
        db.commit()

        table = get_table_with_relations(db, table.id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.post("/gm/tables/join")
    def join_shared_table(
        payload: JoinSharedTableRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        token = payload.token.strip().lower()
        table = db.query(PartyTable).filter(PartyTable.token == token, PartyTable.status == "active").first()
        grid = ((table.settings or {}).get("combat") or {}).get("scene_grid") if table else None
        if not grid or not grid.get("opportunity_attacks"):
            raise HTTPException(status_code=404, detail="Общий стол по этому коду не найден")

        membership = get_membership_for_user(table, current_user.id)
        if membership is None:
            _, combat = mutate_combat_state(db, table)
            membership = db.query(PartyMembership).filter_by(table_id=table.id, user_id=current_user.id).first()
            if membership is None:
                if combat["active"]:
                    raise HTTPException(status_code=409, detail="Бой уже начался. Попросите мастера завершить его перед присоединением")
                character = ensure_default_character(db, current_user)
                db.add(PartyMembership(
                    table_id=table.id, user_id=current_user.id, role_in_table="player",
                    selected_character_id=character.id, selected_character_name=resolve_character_name(character)[0],
                    status="active",
                ))
                table_id = table.id
                db.commit()
                table = get_table_with_relations(db, table_id)
        return {"table": serialize_table(table, viewer_user_id=current_user.id, can_manage=can_manage_combat(table, current_user))}

    @router.patch("/gm/tables/{table_id}")
    def update_table(
        table_id: int,
        payload: UpdateTableRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)

        if payload.title is not None:
            table.title = str(payload.title or "").strip() or table.title
        if payload.notes is not None:
            table.notes = str(payload.notes or "").strip()
        if payload.trader_access_mode is not None:
            table.trader_access_mode = normalize_access_mode(payload.trader_access_mode)
        if payload.status is not None:
            table.status = str(payload.status or "").strip() or table.status

        db.add(table)
        db.commit()

        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.delete("/gm/tables/{table_id}")
    def delete_table(
        table_id: int,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        db.delete(table)
        db.commit()
        return {"status": "ok"}

    @router.post("/gm/tables/{table_id}/members")
    def add_member(
        table_id: int,
        payload: AddMemberRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        target_user = find_user_for_invite(
            db,
            user_id=payload.user_id,
            nickname=payload.nickname,
            email=payload.email,
        )

        if get_membership_for_user(table, target_user.id):
            raise HTTPException(status_code=400, detail="Игрок уже добавлен в этот стол")

        character = ensure_default_character(db, target_user)
        role_in_table = normalize_role_in_table(payload.role_in_table)

        membership = PartyMembership(
            table_id=table.id,
            user_id=target_user.id,
            role_in_table=role_in_table,
            visibility_preset="basic" if role_in_table != "gm" else "full",
            selected_character_id=character.id,
            selected_character_name=resolve_character_name(character)[0],
            hidden_sections={},
            status="active",
            notes="",
        )
        db.add(membership)

        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.get("/gm/tables/{table_id}/sheets")
    def party_sheets(table_id: int, current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        if not shared_mode(table):
            raise HTTPException(404, "Нужен общий стол")
        manager = can_manage_combat(table, current_user)
        if not manager and not any(m.user_id == current_user.id and m.status == "active" for m in table.memberships):
            raise HTTPException(403, "Требуется участие в общем столе")
        heroes = db.query(Character).filter_by(user_id=current_user.id).order_by(Character.id).all()
        choices = [{"id": hero.id, "name": resolve_character_name(hero)[0], "level": hero.level} for hero in heroes]
        return {"heroes": choices, "members": [
            {"id": m.id, "name": resolve_character_name(m.selected_character, m)[0],
             "sections": shared_sections(m, current_user.id, manager),
             **({"access": sheet_access(m), "character_id": m.selected_character_id}
                if m.user_id == current_user.id else {})}
            for m in table.memberships if m.status == "active" and m.selected_character_id
        ]}

    @router.patch("/gm/tables/{table_id}/sheets/me")
    def share_sheet(table_id: int, payload: dict, current_user: User = Depends(get_current_active_user),
                    db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        member = get_membership_for_user(table, current_user.id)
        if not shared_mode(table) or not member or member.status != "active":
            raise HTTPException(403, "Требуется участие в общем столе")
        if not member.selected_character_id or payload.get("character_id") != member.selected_character_id:
            raise HTTPException(409, "Персонаж изменился. Откройте настройки заново.")
        scopes = payload.get("access")
        if not isinstance(scopes, dict) or set(scopes) != set(sheet_sections) or any(
                v not in ("self", "gm", "party") for v in scopes.values()):
            raise HTTPException(422, "Проверьте разделы и права доступа")
        member.hidden_sections = {**(member.hidden_sections or {}), "player_access": {
            "character_id": member.selected_character_id, **scopes}}
        db.commit()
        return {"status": "ok"}

    @router.patch("/gm/tables/{table_id}/members/{membership_id}")
    def update_member(
        table_id: int,
        membership_id: int,
        payload: UpdateMemberRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        membership = next((row for row in table.memberships if row.id == membership_id), None)
        if not membership:
            raise HTTPException(status_code=404, detail="Участник стола не найден")
        can_manage = bool(table.owner_user_id == current_user.id or get_table_gm_membership(table, current_user.id))
        is_self = membership.user_id == current_user.id
        if not can_manage and not is_self:
            raise HTTPException(status_code=403, detail="Можно обновлять только своего участника")

        if payload.role_in_table is not None:
            if not can_manage:
                raise HTTPException(status_code=403, detail="Игрок не может менять роль в столе")
            membership.role_in_table = normalize_role_in_table(payload.role_in_table)
            membership.visibility_preset = "full" if membership.role_in_table == "gm" else membership.visibility_preset

        if payload.visibility_preset is not None:
            if not can_manage:
                raise HTTPException(status_code=403, detail="Игрок не может менять visibility preset")
            membership.visibility_preset = normalize_visibility(payload.visibility_preset)
        if payload.selected_character_id is not None:
            if shared_mode(table) and payload.selected_character_id != membership.selected_character_id:
                if not is_self or membership.status != "active":
                    raise HTTPException(403, "Героя выбирает его владелец")
                if (table.settings.get("combat") or {}).get("active"):
                    raise HTTPException(409, "Сменить героя можно после боя")
            character = (
                db.query(Character)
                .filter(
                    Character.id == payload.selected_character_id,
                    Character.user_id == membership.user_id,
                )
                .first()
            )
            if not character:
                raise HTTPException(status_code=404, detail="Персонаж участника не найден")
            if membership.selected_character_id != character.id:
                membership.hidden_sections = {k: v for k, v in (membership.hidden_sections or {}).items() if k != "player_access"}
            membership.selected_character_id = character.id
            membership.selected_character_name = resolve_character_name(character)[0]
        if payload.selected_character_name is not None:
            membership.selected_character_name = str(payload.selected_character_name or "").strip()
        if payload.notes is not None:
            if not can_manage:
                raise HTTPException(status_code=403, detail="Игрок не может менять GM notes участника")
            membership.notes = str(payload.notes or "").strip()
        if payload.hidden_sections is not None:
            if not can_manage:
                raise HTTPException(status_code=403, detail="Игрок не может менять visibility matrix")
            hidden = sanitize_hidden_sections(payload.hidden_sections, membership.visibility_preset)
            hidden.pop("player_access", None)
            if "player_access" in (membership.hidden_sections or {}):
                hidden["player_access"] = membership.hidden_sections["player_access"]
            membership.hidden_sections = hidden

        db.add(membership)
        db.commit()

        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=can_manage),
        }

    @router.delete("/gm/tables/{table_id}/members/{membership_id}")
    def delete_member(
        table_id: int,
        membership_id: int,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        membership = next((row for row in table.memberships if row.id == membership_id), None)
        if not membership:
            raise HTTPException(status_code=404, detail="Участник стола не найден")
        if membership.user_id == table.owner_user_id:
            raise HTTPException(status_code=400, detail="Нельзя удалить владельца стола")

        db.delete(membership)
        db.commit()

        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.post("/gm/tables/{table_id}/trader-accesses")
    def add_trader_access(
        table_id: int,
        payload: TraderAccessRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        trader = get_trader_or_404(db, payload.trader_id)

        existing = (
            db.query(PartyTraderAccess)
            .filter(
                PartyTraderAccess.table_id == table.id,
                PartyTraderAccess.trader_id == trader.id,
            )
            .first()
        )

        if existing:
            existing.is_enabled = True
            existing.notes = str(payload.notes or "").strip()
            db.add(existing)
        else:
            db.add(
                PartyTraderAccess(
                    table_id=table.id,
                    trader_id=trader.id,
                    created_by_user_id=current_user.id,
                    is_enabled=True,
                    notes=str(payload.notes or "").strip(),
                )
            )

        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.delete("/gm/tables/{table_id}/trader-accesses/{trader_id}")
    def remove_trader_access(
        table_id: int,
        trader_id: int,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        access = (
            db.query(PartyTraderAccess)
            .filter(
                PartyTraderAccess.table_id == table.id,
                PartyTraderAccess.trader_id == trader_id,
            )
            .first()
        )
        if access:
            db.delete(access)
            db.commit()

        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    # Выдача из каталога в запас аккаунта: проверка получателя, запись награды и синхронизация старого инвентаря героя.
    @router.post("/gm/tables/{table_id}/grants/item")
    def grant_item(
        table_id: int,
        payload: GrantItemRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        item = get_item_or_404(db, payload.item_id)

        membership = None
        target_user_id = payload.user_id

        if payload.membership_id is not None:
            membership = next((row for row in table.memberships if row.id == payload.membership_id), None)
            if not membership:
                raise HTTPException(status_code=404, detail="Участник стола не найден")
            target_user_id = membership.user_id

        if target_user_id is None:
            raise HTTPException(status_code=400, detail="Нужно выбрать игрока для выдачи")

        if not any(row.user_id == target_user_id for row in table.memberships):
            raise HTTPException(status_code=400, detail="Игрок не состоит в этом столе")

        user_item = get_or_create_user_item(db, target_user_id, item.id)
        user_item.quantity = int(user_item.quantity or 0) + int(payload.quantity or 0)
        user_item.source = "gm_grant"
        db.add(user_item)

        db.add(
            PartyGrant(
                table_id=table.id,
                membership_id=membership.id if membership else None,
                target_user_id=target_user_id,
                item_id=item.id,
                created_by_user_id=current_user.id,
                grant_type="item",
                quantity=int(payload.quantity or 0),
                notes=str(payload.notes or "").strip(),
                meta={},
            )
        )
        db.commit()
        sync_character_inventory(db, target_user_id)
        db.commit()

        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    # Установка геометрии Переправы разрешена только на пустой общей карте до начала боя; подготовленную сцену не заменяем.
    def prepare_fort(combat):
        old = combat["scene_grid"] or {}
        if (not old.get("opportunity_attacks") or combat["active"] or old.get("backdrop")
                or combat.get("chests") or combat.get("ground_items") or combat.get("zones") or old.get("starts") or old.get("objects") or old.get("merchants") or combat.get("map_image")
                or any(old.get(k) for k in ("doors","traps","surfaces","elevations","climbs","walls",
                                             "blocked_edges","difficult_cells","lights","light_zones"))):
            raise HTTPException(status_code=409,detail="Переправа доступна только на пустой карте до начала боя.")
        combat["scene_grid"] = river_fort_grid()

    # Подготовка общего боя на сервере: состояние стола преобразуется в начальный снимок боевых участников.
    @router.post("/gm/tables/{table_id}/combat/bootstrap")
    def bootstrap_combat(
        table_id: int,
        payload: CombatBootstrapRequest | None = None,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table)
        shared = bool((combat["scene_grid"] or {}).get("opportunity_attacks"))
        if shared and combat["active"]:
            raise HTTPException(status_code=409, detail="Бой уже начался")
        existing_by_membership = {
            int(entry.get("membership_id") or 0): entry
            for entry in combat.get("entries", [])
            if int(entry.get("membership_id") or 0) > 0
        }

        entries: list[dict[str, Any]] = []
        for membership in table.memberships:
            if shared and (membership.role_in_table == "gm" or membership.status != "active"):
                continue
            character = None
            if membership.selected_character_id:
                character = (
                    db.query(Character)
                    .filter(
                        Character.id == membership.selected_character_id,
                        Character.user_id == membership.user_id,
                    )
                    .first()
                )
            if not character:
                character = ensure_default_character(db, membership.user)

            snapshot = extract_character_combat_snapshot(character, membership)
            existing = existing_by_membership.get(membership.id, {})
            entries.append(
                normalize_combat_entry(
                    {
                        "entry_id": f"member:{membership.id}",
                        "entry_type": "member",
                        "creature_type": snapshot["creature_type"],
                        "size": snapshot["size"],
                        "membership_id": membership.id,
                        "user_id": membership.user_id,
                        "selected_character_id": membership.selected_character_id or character.id,
                        "name": snapshot["name"],
                        "role_in_table": membership.role_in_table,
                        "hp_current": existing.get("hp_current", snapshot["hp_current"]),
                        "hp_max": existing.get("hp_max", snapshot["hp_max"]),
                        "ac": existing.get("ac", snapshot["ac"]),
                        "initiative": existing.get("initiative", snapshot["initiative"]),
                        "initiative_modifier": snapshot["initiative_modifier"],
                        "martial_arts_modifier": snapshot["martial_arts_modifier"],
                        "ki_wisdom_modifier": snapshot["ki_wisdom_modifier"],
                        "proficiency_bonus": snapshot["proficiency_bonus"],
                        "status": existing.get("status", "ready"),
                        "notes": existing.get("notes", ""),
                        "source": "character",
                        "attacks": snapshot["attacks"] if shared else [],
                        "attacks_per_action": snapshot["attacks_per_action"] if shared else 1,
                        "speed_ft": snapshot["speed_ft"], "swim_ft": snapshot["swim_ft"],
                        "darkvision_ft": snapshot["darkvision_ft"],
                        "race": snapshot["race"],
                        "spells": snapshot["spells"] if shared else [],
                        "d20_rerolls": snapshot["d20_rerolls"] if shared else [],
                        "spell_slots": snapshot["spell_slots"] if shared else [],
                        "life_domain": snapshot["life_domain"] if shared else False,
                        "divine_smite": shared and snapshot["divine_smite"],
                        "colossus_slayer": shared and snapshot["colossus_slayer"],
                        "medicine_modifier": snapshot["medicine_modifier"],
                        "athletics_modifier": snapshot["athletics_modifier"],
                        "acrobatics_modifier": snapshot["acrobatics_modifier"],
                        "sheet_ac_base": existing.get("sheet_ac_base") if existing else snapshot["ac"],
                        "free_hand": snapshot["free_hand"],
                        "stealth_modifier": snapshot["stealth_modifier"],
                        "passive_perception": snapshot["passive_perception"],
                        "saving_throws": snapshot["saving_throws"] if shared else {},
                        "class_actions": carry_class_uses(snapshot["class_actions"], existing, membership.selected_character_id or character.id) if shared else [],
                        **(
                            {
                                "scene_state": existing.get("scene_state"),
                                "turn_resources": existing.get("turn_resources"),
                                "condition_keys": existing.get("condition_keys"),
                                "temp_hp": existing.get("temp_hp", 0),
                                "buffs": existing.get("buffs"),
                                "debuffs": existing.get("debuffs"),
                            }
                            if existing.get("selected_character_id") == (membership.selected_character_id or character.id)
                            else {}
                        ),
                    }
                )
            )

        if shared:
            if not entries:
                raise HTTPException(status_code=422, detail="Для общего боя нужен хотя бы один игрок")
            enemies = [entry for entry in combat["entries"] if entry["entry_type"] == "enemy"]
            prepared = [*entries, *enemies]
            surprised = set(payload.surprised_entry_ids) if payload else set()
            if payload and payload.auto_invisible_surprise:
                surprised.update(invisible_ambush_targets(prepared))
            if surprised - {entry["entry_id"] for entry in prepared}:
                raise HTTPException(status_code=422, detail="Выбранный участник не входит в этот бой")
            if payload and payload.scene_preset == "river-fort":
                prepare_fort(combat)
            grid = combat["scene_grid"]
            step = grid["grid_size_ft"]
            columns, rows = int(grid["width"] // step), int(grid["height"] // step)
            reserved = set()
            starts = grid.pop("starts", {})
            # Reserve explicit positions before placing the rest, preserving initiative order.
            for entry in sorted(prepared, key=lambda e: e["entry_id"] not in starts):
                side = combat_footprint(entry)
                xs = range(1, columns - side + 2)
                ys = range(1, rows - side + 2)
                if grid.get("backdrop") == "river-fort":
                    home = 19 if entry["entry_type"] == "enemy" else 13
                    xs = sorted(xs, key=lambda x: abs(x-home))
                    ys = sorted(ys, key=lambda y: abs(y-4))
                chosen = starts.get(entry["entry_id"])
                if chosen is not None:
                    xs, ys = [chosen[0]], [chosen[1]]
                for x in xs:
                    for y in ys:
                        if chosen is None and grid.get("backdrop") == "river-fort" and (abs(y-4)>2 or x<10 or x+side>23 or
                                (x<18 and x+side>15) or (x<=12<x+side and y==2)):
                            continue
                        cells = {(x + dx, y + dy) for dx in range(side) for dy in range(side)}
                        origin = {"x": x * step, "y": y * step}
                        if footprint_fits_map(grid,entry,origin["x"],origin["y"]) and not cells & reserved and not footprint_path_blocked(grid, entry, origin, origin["x"], origin["y"], [(x, y)]):
                            reserved.update(cells)
                            break
                    else:
                        continue
                    break
                else:
                    if chosen is not None:
                        raise HTTPException(status_code=422, detail=f"Проверьте стартовую клетку участника {entry['name']}")
                    raise HTTPException(status_code=422, detail="На карте не хватает свободных клеток для боевого состава")
                hp_bonus = active_hp_max_bonus(entry)
                if hp_bonus:
                    entry["hp_max"] -= hp_bonus
                entry["hp_current"] = entry["hp_max"]
                entry["temp_hp"] = 0
                entry["buffs"] = []
                entry["debuffs"] = []
                entry["concentration"] = None
                reset_death_saves(entry)
                entry["ally_hit_damage_used_turn"] = ""
                entry["colossus_slayer_used_turn"] = ""
                clear_disengage(entry)
                entry["stealth_total"] = None
                entry["stealth_spotted_by"] = []
                entry["condition_keys"] = sorted(set(entry["condition_keys"]) - {
                    "prone", "unconscious", "stable", "dead", "dying", "down", "surprised",
                })
                if entry["entry_id"] in surprised:
                    entry["condition_keys"].append("surprised")
                entry["status"] = "hostile" if entry["entry_type"] == "enemy" else "ready"
                entry["scene_state"] = CombatTokenState(
                    x=origin["x"], y=origin["y"], visible_to_players=True,
                    z=ground_level(combat["scene_grid"], origin["x"], origin["y"], combat_footprint(entry)),
                    darkvision_ft=entry["darkvision_ft"],
                ).model_dump()
                entry["initiative_roll"] = None
                if payload and payload.roll_initiative:
                    modifier = entry["initiative_modifier"]
                    if modifier is None:
                        modifier = (coerce_int(unwrap_lss_value(entry["abilities"].get("dex"), 10), 10) - 10) // 2
                    entry["initiative_roll"], dice = roll_d20(entry, "check")
                    entry["initiative"] = entry["initiative_roll"] + modifier
                    if dice.get("reroll"):
                        append_combat_log(combat, type="check", event_type="check", actor_name=entry["name"],
                                          entry_id=entry["entry_id"], roll_total=entry["initiative"], visibility="gm_only",
                                          text=f"{entry['name']}: инициатива {entry['initiative']}{reroll_text(dice)}")
                speed = entry["speed_ft"]
                entry["turn_resources"] = {**CombatTurnResources(movement_total=speed, movement_used=0).model_dump(),
                                           "movement_remaining": speed}
            entries = prepared
            combat["round"] = 1
            combat["zones"] = [zone for zone in combat["zones"] if zone.get("prepared_rounds")]
            for zone in combat["zones"]:
                zone["expires"] = [1 + zone.pop("prepared_rounds"), 0]
            combat["turn_index"] = 0

        entries.sort(key=lambda row: (-coerce_int(row.get("initiative"), 0), row.get("name", "")))
        combat["entries"] = entries
        combat["ability_check"] = None
        sync_carried_lights(combat)
        combat["active"] = True
        combat["round"] = max(1, coerce_int(combat.get("round"), 1))
        combat["turn_index"] = min(max(0, coerce_int(combat.get("turn_index"), 0)), max(len(entries) - 1, 0))
        append_combat_log(
            combat,
            type="system",
            event_type="sync",
            actor_name="Система",
            visibility="public",
            round=max(1, coerce_int(combat.get("round"), 1)),
            text=f"Боевой состав синхронизирован: {len(entries)} участников",
        )
        build_turn_log_entry(combat)

        flag_modified(table, "settings")
        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    def effective_walls(grid):
        walls = list(grid.get("walls") or [])
        for door in grid.get("doors", []):
            if door["state"] == "open":
                continue
            (x,y), (u,v) = door["a"], door["b"]
            half = grid["grid_size_ft"] / 2
            dx, dy = abs(y-v), abs(x-u)
            walls.append(dict(x1=(x+u-dx)*half, x2=(x+u+dx)*half,
                              y1=(y+v-dy)*half, y2=(y+v+dy)*half,
                              blocks_vision=True, blocks_movement=True, height=1000))
        return walls

    # Представление экземпляра предмета в боевом рюкзаке; его не следует путать с общей строкой UserItem.
    def new_pack_item(payload):
        item = dict(instance_id="gm-"+uuid4().hex,name=payload.name.strip(),quantity=payload.quantity or 1,
                    equipped=False,attuned=False,custom=True,slot="inventory",automation_approved=False)
        if payload.use_id:
            item["use_id"] = payload.use_id
        return item

    def carried_items(root):
        items = root.get("inventory")
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict) and coerce_int(item.get("quantity", 1), 0) > 0:
                yield item

    def pack_character(table, row):
        if not row or row["entry_type"] != "member":
            return None
        member = next((m for m in table.memberships if m.id == row["membership_id"] and m.status == "active"), None)
        char = member.selected_character if member else None
        return char if char and char.user_id == member.user_id and char.id == row["selected_character_id"] else None

    def transferable(item):
        return (isinstance(item.get("instance_id"), str) and 0 < len(item["instance_id"]) <= 256
                and not item.get("equipped") and not item.get("attuned"))

    def ground_view(piles, grid, actor, manage, nearby=False):
        result = []
        if not grid or not manage and (not actor or not actor["scene_state"]):
            return result
        for pile in piles:
            point = pile["point"]
            if not manage and not point_is_visible(grid, actor, point):
                continue
            if nearby and not any(combat_distance(pos,point)<=5 and visible_from(grid,actor,pos,point)
                    and not any(wall_crosses_sight(w,pos,point,flag="blocks_movement") for w in effective_walls(grid))
                    for pos in occupied_points(grid,actor)):
                continue
            item = pile["item"]
            result.append({"id":pile["id"], "x":point["x"], "y":point["y"],
                           "name":str(item.get("name") or "Предмет"), "quantity":coerce_int(item.get("quantity",1),1)})
        return result

    def split_stack(item, quantity):
        count = coerce_int(item.get("quantity",1),0)
        amount = count if quantity is None else quantity
        if not 0 < amount <= count:
            raise HTTPException(status_code=422,detail="Проверь количество в стопке")
        if amount == count:
            return item, None
        if item.get("charges_max") or item.get("charges_current"):
            raise HTTPException(status_code=422,detail="Предметы с зарядами передаются целиком")
        return ({**item,"instance_id":"split-"+uuid4().hex,"quantity":amount},
                {**item,"quantity":count-amount})

    def pack_options(table, grid, entries, actor, viewer, manage):
        result = {}
        if manage:
            result["grant"] = [{"id":row["entry_id"], "name":row["name"]} for row in entries if pack_character(table,row)]
        char = pack_character(table, actor)
        if not char or not actor["scene_state"] or (not manage and actor is not viewer):
            return result
        visible = project_shared_vision(grid, actor, entries)["visible_ids"]
        result["targets"] = [{"id":row["entry_id"], "name":row["name"]} for row in entries
                             if row is not actor and row["entry_id"] in visible and row["scene_state"]
                             and row["hp_current"] > 0 and pack_character(table,row)
                             and any(combat_distance(a,b) <= 5 and visible_from(grid, actor, a, b)
                                     and not any(wall_crosses_sight(w,a,b,flag="blocks_movement") for w in effective_walls(grid))
                                     for a in occupied_points(grid,actor) for b in occupied_points(grid,row))]
        result["items"] = [{"id":i["instance_id"], "name":str(i.get("name") or "Предмет") + " ×" + str(i.get("quantity",1))}
                           for i in carried_items(get_character_lss_root(char)) if transferable(i)]
        result["uses"] = []
        for item in carried_items(get_character_lss_root(char)):
            use = ITEM_USES.get(str(item.get("use_id")))
            if not use or not transferable(item):
                continue
            targets = [{"id":row["entry_id"],"name":row["name"]} for row in entries
                       if item_target(grid,actor,row,use)]
            result["uses"].append({"id":item["instance_id"],"name":str(item.get("name") or "Предмет"),
                                   "quantity":coerce_int(item.get("quantity",1),1),"targets":targets,**use})
        return result

    def item_target(grid,actor,row,use):
        if not row or row["entry_type"]!="member" or not row["scene_state"] or not actor["scene_state"]:
            return False
        if is_dead_for_healing(row) or (row["hp_current"]<=0 and use["effect"]!="heal"):
            return False
        if use["effect"]=="cleanse" and use["condition"] not in combat_conditions(row):
            return False
        if use["effect"]=="temp_hp" and row["temp_hp"]>=use["amount"]:
            return False
        if use["effect"]=="periodic" and not can_receive_healing(row):
            return False
        if use["effect"]=="heal" and (not can_receive_healing(row) or row["hp_current"]>=row["hp_max"]):
            return False
        if row is actor:
            return True
        return (row["scene_state"].get("visible_to_players") and clearly_sees_combatant(grid,actor,row)
                and any(combat_distance(a,b)<=use["range_ft"] and visible_from(grid,actor,a,b)
                        and not any(wall_crosses_sight(w,a,b,flag="blocks_movement") for w in effective_walls(grid))
                        for a in occupied_points(grid,actor) for b in occupied_points(grid,row)))

    def write_pack(char, items):
        data = dict(char.data or {})
        outer = dict(data["lss"]) if isinstance(data.get("lss"),dict) else data
        root = dict(get_character_lss_root(char))
        root.update(inventory=items, pack_revision=uuid4().hex)
        if isinstance(outer.get("data"), str):
            try:
                parsed = json.loads(outer["data"])
            except ValueError:
                parsed = None
            if not isinstance(parsed,dict):
                raise HTTPException(status_code=409, detail="Проверь формат ЛСС")
            outer["data"] = json.dumps(root,ensure_ascii=False)
        elif isinstance(outer.get("data"), dict):
            outer["data"] = root
        else:
            outer = root
        char.data = {**data,"lss":outer} if isinstance(data.get("lss"),dict) else outer
        flag_modified(char,"data")

    def door_key_choices(table):
        choices = []
        for member in table.memberships:
            character = member.selected_character
            if character:
                for item in carried_items(get_character_lss_root(character)):
                    ident = item.get("instance_id")
                    if isinstance(ident, str) and 0 < len(ident) <= 256:
                        choices.append({"id": ident, "label": f"{character.name} · {item.get('name') or ident}"})
        return choices

    def tool_name(value):
        return str(value or "").strip().casefold().replace("’", "'").replace("_", " ").replace("-", " ")

    def tool_rank(root, names):
        rank = 0
        for field in ("tool_proficiencies", "proficiencies", "item_proficiencies", "prof"):
            values = root.get(field)
            if isinstance(values, str):
                values = re.split(r"[,;\n:]", values)
            if isinstance(values, dict):
                values = [{"name": k, "isProf": v} for k,v in values.items()]
            for value in values if isinstance(values, list) else []:
                row = value if isinstance(value, dict) else {"name":value}
                if tool_name(row.get("name") or row.get("id")) in names:
                    rank = max(rank, min(2, coerce_int(unwrap_lss_value(row.get("isProf", 1), 0), 0)))
        return rank

    def lock_access(table, actor, door):
        if door["state"] != "locked" or actor["entry_type"] != "member":
            return {}
        member = next((m for m in table.memberships if m.id == actor["membership_id"]), None)
        character = member.selected_character if member else None
        if not character or character.id != actor["selected_character_id"]:
            return {}
        root = get_character_lss_root(character)
        names = {"воровские инструменты", "thieves' tools", "thieves tools"}
        access = {}
        for item in carried_items(root):
            if door.get("key_id") and item.get("instance_id") == door["key_id"]:
                access["key"] = True
            if any(tool_name(item.get(field)) in names for field in ("tool_type", "catalog_id", "name")):
                access["tools"] = tool_rank(root, names) * actor["proficiency_bonus"]
        return access

    def door_actions(table, grid, actor):
        visible = visible_doors(grid, actor)
        result = []
        for door in grid.get("doors", []):
            public = {k:door[k] for k in ("a","b","state")}
            if public in visible and touches_door(grid, actor, door):
                result.append({**public, **lock_access(table, actor, door)})
        return result

    def touches_door(grid, actor, door, both=False):
        if not actor or not actor.get("scene_state"):
            return False
        step = grid["grid_size_ft"]
        cells = {(round(p["x"]/step), round(p["y"]/step)) for p in occupied_points(grid, actor)}
        ends = {tuple(door["a"]), tuple(door["b"])}
        return ends <= cells if both else bool(ends & cells)

    def visible_doors(grid, viewer):
        if not grid or not viewer or not viewer.get("scene_state"):
            return []
        step = grid["grid_size_ft"]
        return [{k: door[k] for k in ("a","b","state")} for door in grid.get("doors", [])
                if any(point_is_visible(grid, viewer, {"x": x*step, "y": y*step})
                       for x,y in (door["a"],door["b"]))]

    def server_grid_wall_blocks(wall: dict, start: dict, x: float, y: float) -> bool:
        if not wall["blocks_movement"]:
            return False
        x1, x2, y1, y2 = wall["x1"], wall["x2"], wall["y1"], wall["y2"]
        if start["y"] == y and x1 == x2:
            return min(start["x"], x) < x1 < max(start["x"], x) and min(y1, y2) <= y <= max(y1, y2)
        if start["x"] == x and y1 == y2:
            return min(start["y"], y) < y1 < max(start["y"], y) and min(x1, x2) <= x <= max(x1, x2)
        return False

    def grid_path_blocked(grid: dict, origin: dict, x: float, y: float, nodes: list[tuple]) -> bool:
        if scene_objects.obstructed(grid,nodes):
            return True
        blocked_edges = {frozenset(map(tuple, edge)) for edge in grid.get("blocked_edges", [])}
        return any(frozenset((a, b)) in blocked_edges for a, b in zip(nodes, nodes[1:])) or any(
            server_grid_wall_blocks(wall, origin, x, y) for wall in effective_walls(grid)
        )

    def footprint_fits_map(grid: dict, entry: dict, x: float, y: float) -> bool:
        extension = (combat_footprint(entry) - 1) * grid["grid_size_ft"]
        return 0 <= x <= grid["width"] - extension and 0 <= y <= grid["height"] - extension

    def footprint_surfaces(grid, entry, cell):
        surfaces = grid.get("surfaces") or {}
        side = combat_footprint(entry)
        return {surfaces.get(f"{cell[0]+dx},{cell[1]+dy}") for dx in range(side) for dy in range(side)}

    def footprint_on_difficult_ground(combat: dict, entry: dict, cell: tuple, elevation: float) -> bool:
        side = combat_footprint(entry)
        if footprint_surfaces(combat["scene_grid"], entry, cell) & {"mud", "shallows"}:
            return True
        return any(difficult_grid_cell(combat, (cell[0] + dx, cell[1] + dy), elevation)
                   for dx in range(side) for dy in range(side))

    def footprint_path_blocked(grid: dict, mover: dict, origin: dict, x: float, y: float, nodes: list[tuple]) -> bool:
        side, step = combat_footprint(mover), grid["grid_size_ft"]
        for dx in range(side):
            for dy in range(side):
                start = {**origin, "x": origin["x"] + dx * step, "y": origin["y"] + dy * step}
                end_x, end_y = x + dx * step, y + dy * step
                shifted = [(nx + dx, ny + dy) for nx, ny in nodes]
                if grid_path_blocked(grid, start, end_x, end_y, shifted):
                    return True
                end = {"x": end_x, "y": end_y}
                ix, iy = shifted[-1]
                for ax, ay in ((1, 0), (0, 1)):
                    if dx + ax < side and dy + ay < side and grid_path_blocked(
                        grid, end, end_x + ax * step, end_y + ay * step, [(ix, iy), (ix + ax, iy + ay)]
                    ):
                        return True
        return False

    def ground_level(grid, x, y, side=1):
        terrain = grid.get("elevations")
        if not terrain:
            return 0
        step = grid["grid_size_ft"]
        ix, iy = round(x / step), round(y / step)
        return max(terrain.get(f"{ix+dx},{iy+dy}", 0) for dx in range(side) for dy in range(side))

    def level_change(grid, mover, x, y):
        point = mover["scene_state"]
        side = combat_footprint(mover)
        return ground_level(grid, x, y, side) - ground_level(grid, point["x"], point["y"], side)

    def climb_plan(combat, actor, origin, destination, rise):
        grid = combat["scene_grid"]
        edge = next((e for e in grid.get("climbs", []) if
                     {tuple(e["a"]), tuple(e["b"])} == {origin, destination}), None)
        ladder = bool(edge and edge["kind"] == "ladder")
        hard = footprint_on_difficult_ground(combat, actor, destination, actor["scene_state"]["z"] + rise)
        length = max(abs(rise), grid["grid_size_ft"])
        return {"rise": rise, "ladder": ladder, "cost": length * (1 + int(not ladder) + int(hard)),
                "dc": edge.get("dc", 15) if edge and not ladder else None}

    def climb_choices(combat, actor, can_manage):
        grid, point = combat["scene_grid"], actor["scene_state"]
        if not point or not grid.get("elevations") or held_by(combat, actor):
            return []
        step = grid["grid_size_ft"]
        start = (round(point["x"]/step), round(point["y"]/step))
        choices = []
        for direction, dx, dy in (("n",0,-1), ("s",0,1), ("e",1,0), ("w",-1,0)):
            end = (start[0]+dx, start[1]+dy)
            x, y = end[0]*step, end[1]*step
            rise = level_change(grid, actor, x, y)
            if (not rise or not footprint_fits_map(grid, actor, x, y)
                    or footprint_path_blocked(grid, actor, point, x, y, [start,end])):
                continue
            if not can_manage and not point_is_visible(grid, actor, {"x":x, "y":y, "z":point["z"]+rise}):
                continue
            plan = climb_plan(combat, actor, start, end, rise)
            if abs(rise) > 5 or plan["ladder"] or plan["dc"]:
                choices.append({"direction":direction, **plan})
        return choices

    def settle_drop(combat, mover, drop):
        count = min(20, int(drop // 10))
        if count <= 0:
            return
        damage = apply_shared_damage(combat, mover, sum(random.randint(1, 6) for _ in range(count)), "bludgeoning")
        if damage and "prone" not in mover["condition_keys"]:
            mover["condition_keys"].append("prone")
        if mover["turn_resources"]:
            mover["turn_resources"]["run_up_ft"] = 0
        append_combat_log(combat, type="move", event_type="move", entry_id=mover["entry_id"],
                          actor_name=mover["name"], damage=damage, visibility="gm_only",
                          text=f"{mover['name']}: падение с {drop:g} фт., урон {damage}")

    def visible_movement_limits(grid, viewer):
        if not viewer or not viewer.get("scene_state"):
            return {}
        size = grid["grid_size_ft"]
        seen = {}
        def visible(cell):
            if cell not in seen:
                seen[cell] = point_is_visible(grid, viewer, {"x":cell[0]*size, "y":cell[1]*size})
            return seen[cell]
        edges = {tuple(sorted((tuple(a),tuple(b)))) for a,b in grid.get("blocked_edges") or []
                 if visible(tuple(a)) and visible(tuple(b))}
        # Project only a blocked crossing at a visible wall face, never the whole wall.
        for wall in grid.get("walls") or []:
            if not wall["blocks_movement"]:
                continue
            vertical = wall["x1"] == wall["x2"]
            axis, along = ("x","y") if vertical else ("y","x")
            cut = wall[axis+"1"]/size
            if cut.is_integer() or wall[axis+"1"] != wall[axis+"2"]:
                continue
            low,high = sorted((wall[along+"1"],wall[along+"2"]))
            center = viewer["scene_state"][along]
            radius = grid.get("vision_radius_ft") or 30
            start = math.ceil(max(low,center-radius,0)/size)
            stop = min(start+600, math.floor(min(high,center+radius)/size))
            for n in range(start,stop+1):
                a,b = (math.floor(cut),n),(math.ceil(cut),n)
                if not vertical:
                    a,b = a[::-1],b[::-1]
                for near in (a,b):
                    if not visible(near):
                        continue
                    face = {along:n*size, axis:wall[axis+"1"]*.999 + near[0 if vertical else 1]*size*.001}
                    if point_is_visible(grid,viewer,face):
                        edges.add((a,b))
                        break
        # Reveal only the visible tiles of a partially explored object.
        objects = []
        for obj in grid.get("objects",[]):
            footprint = list(scene_objects.cells(obj))
            exposed = [cell for cell in footprint if visible(cell)]
            if len(exposed) == len(footprint):
                objects.append(obj)
            else:
                objects.extend(dict(obj,x=x,y=y,width=1,depth=1) for x,y in exposed)
        return {"objects":objects, "blocked_edges": sorted(edges),
                "difficult_cells": [cell for cell in grid.get("difficult_cells") or [] if visible(tuple(cell))]}

    def visible_grid_layer(grid, viewer, layer="elevations"):
        result = {}
        if viewer and grid.get(layer):
            for key, value in grid[layer].items():
                x, y = (int(n) * grid["grid_size_ft"] for n in key.split(","))
                if point_is_visible(grid, viewer, {"x": x, "y": y}):
                    result[key] = value
        return result

    def occupied_grid_landing(entries: list[dict], mover: dict, x: float, y: float, step: float, rise: float = 0) -> bool:
        destination = {**mover["scene_state"], "x": x, "y": y, "z": mover["scene_state"]["z"] + rise}
        return any(other is not mover and other["scene_state"]
                   and combatant_distance(mover, other, step, origin=destination) < step for other in entries)

    def can_manage_combat(table: PartyTable, user: User) -> bool:
        return bool(user.role == "admin" or table.owner_user_id == user.id or get_table_gm_membership(table, user.id))

    def user_controls_combatant(table: PartyTable, user_id: int, entry: dict) -> bool:
        return any(
            row.id == entry["membership_id"] and row.user_id == user_id and row.status == "active"
            for row in table.memberships
        )

    def serialize_movement_reaction(combat: dict, table: PartyTable, user_id: int, can_manage: bool) -> dict | None:
        pending = combat.get("movement_reaction")
        if not pending or not pending.get("candidates"):
            return None
        owner = find_combat_entry(combat, entry_id=pending["candidates"][0]["entry_id"])
        mover = find_combat_entry(combat, entry_id=pending["mover_entry_id"])
        may_decide = bool(owner and (can_manage or user_controls_combatant(table, user_id, owner)))
        may_cancel = bool(mover and (can_manage or user_controls_combatant(table, user_id, mover)))
        if not (may_decide or may_cancel):
            return {"status": "waiting", "can_decide": False, "can_cancel": False}
        return {
            "status": "waiting",
            "id": pending["id"],
            "can_decide": may_decide,
            "can_cancel": may_cancel,
            **({"attack_name": pending["candidates"][0]["attack"]["name"]} if may_decide else {}),
            **({"owner_entry_id": owner["entry_id"], "mover_entry_id": mover["entry_id"]} if can_manage and owner and mover else {}),
        }

    def wall_crosses_sight(wall: dict, start: dict, end: dict, *, flag: str = "blocks_vision") -> bool:
        if not wall.get(flag):
            return False
        axis, other = ("x", "y") if wall["x1"] == wall["x2"] else ("y", "x")
        delta = end[axis] - start[axis]
        if not delta:
            return False
        distance = (wall[f"{axis}1"] - start[axis]) / delta
        if "z" in start and "z" in end and start["z"] + 5 + distance * (end["z"] - start["z"]) > wall.get("height", 10):
            return False
        intersection = start[other] + (end[other] - start[other]) * distance
        bounds = sorted((wall[f"{other}1"], wall[f"{other}2"]))
        return 0 < distance < 1 and bounds[0] <= intersection <= bounds[1]

    def known_traps(grid, actor, *, adjacent=False, search=None):
        result = {}
        if not actor or not actor.get("scene_state") or not grid:
            return result
        step = grid["grid_size_ft"]
        for key, trap in grid.get("traps", {}).items():
            x, y = map(int, key.split(","))
            point = {"x": x * step, "y": y * step, "z": grid.get("elevations", {}).get(key, 0)}
            distance = min(combat_distance(pos, point) for pos in occupied_points(grid, actor))
            if distance > (5 if adjacent else 10) or not point_is_visible(grid, actor, point):
                continue
            spotted = trap.setdefault("spotted", [])
            if search is not None and search >= trap["detect_dc"] and actor["entry_id"] not in spotted:
                spotted.append(actor["entry_id"])
            if actor["entry_id"] in spotted or actor["passive_perception"] >= trap["detect_dc"]:
                result[key] = {"kind": trap["kind"]}
        return result

    def map_action_event(combat, actor, text):
        combat.setdefault("trap_events", []).append({"actor_id": actor["entry_id"], "text": text})
        append_combat_log(combat, type="check", event_type="check", actor_name=actor["name"],
                          entry_id=actor["entry_id"], visibility="gm_only", text=actor["name"] + " · " + text)

    def trigger_rune(combat, actor, key):
        trap = combat["scene_grid"]["traps"].pop(key)
        resolve_rune(combat,actor,trap)

    def resolve_rune(combat,actor,trap):
        kind = trap["kind"]
        ability, label = {"fire": ("dex", "Огонь · Ловкость"), "cold": ("con", "Холод · Телосложение")}[kind]
        save = roll_shared_save(actor, ability, trap["save_dc"])
        roll = roll_attack_damage(normalize_damage_dice("2d6"), False)
        damage = apply_shared_damage(combat, actor, roll // 2 if save["saved"] else roll, kind)
        outcome = "успех" if save["saved"] else "провал"
        map_action_event(combat, actor, f"{label} {save['total']} против {save['dc']} · {outcome} · урон {damage}")

    def apply_periodic_roll(combat,target,effect):
        count,sides,bonus = normalize_damage_dice(effect["dice"])
        roll = sum(random.randint(1,sides) for _ in range(count))+bonus
        if effect.get("healing"):
            healed = 0
            if target["hp_current"]>0 and can_receive_healing(target):
                healed,_ = heal_shared_target(target,roll)
            outcome = f"+{healed} ОЗ"
        else:
            damage = apply_shared_damage(combat,target,roll,effect["damage_type"])
            outcome = f"урон {damage}"
        return outcome

    def zone_cells(grid,zone):
        step = grid["grid_size_ft"]
        x,y = zone["cell"]
        r = zone["radius"]
        origin = {"x":x*step,"y":y*step}
        level = ground_level(grid,x*step,y*step)
        walls = effective_walls(grid)
        for i in range(max(0,x-r),min(int(grid["width"]//step),x+r)+1):
            for j in range(max(0,y-r),min(int(grid["height"]//step),y+r)+1):
                point = {"x":i*step,"y":j*step}
                if ground_level(grid,i*step,j*step)!=level:
                    continue
                if not any(wall_crosses_sight(w,origin,point,flag="blocks_movement") for w in walls):
                    yield (i,j)

    def zone_view(raw,grid,viewer,manage):
        if not grid or not manage and (not viewer or not viewer["scene_state"]):
            return []
        step = grid["grid_size_ft"]
        result = []
        for zone in raw.get("zones",[]):
            cells = [(x,y) for x,y in zone_cells(grid,zone) if manage or
                     point_is_visible(grid,viewer,{"x":x*step,"y":y*step})]
            if cells:
                remaining = max(1,zone["expires"][0]-raw["round"]+int(raw["turn_index"]<zone["expires"][1]))
                result.append(dict(kind=zone["kind"],cells=cells,remaining=remaining,
                                   **({"center":zone["cell"]} if manage else {})))
        return result

    def apply_zones(combat,actor,previous=None):
        grid = combat["scene_grid"]
        if not combat.get("zones") or not actor["scene_state"]:
            return
        step = grid["grid_size_ft"]
        def footprint(pos):
            return {(round(p["x"]/step),round(p["y"]/step)) for p in occupied_points(grid,{**actor,"scene_state":pos})
                    if p.get("z",0)==ground_level(grid,p["x"],p["y"])}
        old = footprint(previous) if previous else set()
        now = footprint(actor["scene_state"])
        for zone in sorted(combat["zones"],key=lambda z:bool(ZONE_RULES[z["kind"]].get("healing"))):
            if actor["entry_id"] in zone["affected"] or is_dead_for_healing(actor):
                continue
            cells = set(zone_cells(grid,zone))
            if old & cells or not now & cells:
                continue
            zone["affected"].append(actor["entry_id"])
            effect = ZONE_RULES[zone["kind"]]
            outcome = apply_periodic_roll(combat,actor,effect)
            map_action_event(combat,actor,f"{actor['name']} · {effect['name']} · {outcome}")

    @router.post("/gm/tables/{table_id}/combat/zone")
    def manage_zone(table_id:int,payload:ZoneRequest,current_user:User=Depends(get_current_active_user),
                    db:Session=Depends(get_db)):
        table = require_table_gm_access(db,table_id,current_user)
        _,combat = mutate_combat_state(db,table,expected_revision=payload.expected_revision,preserve_flurry=True)
        grid = combat["scene_grid"] or {}
        if not grid.get("opportunity_attacks"):
            raise HTTPException(status_code=422,detail="Нужен общий бой")
        x,y = payload.cell
        step = grid["grid_size_ft"]
        if min(x,y)<0 or x*step>grid["width"] or y*step>grid["height"]:
            raise HTTPException(status_code=422,detail="За пределами карты")
        zones = combat["zones"]
        existing = next((z for z in zones if tuple(z["cell"])==payload.cell),None)
        if payload.kind=="remove":
            if not existing:
                raise HTTPException(status_code=422,detail="Выбери центр зоны")
            zones.remove(existing)
        else:
            if existing or len(zones)>=50:
                raise HTTPException(status_code=422,detail="Выбери свободный центр зоны")
            zones.append(dict(cell=payload.cell,kind=payload.kind,radius=payload.radius,affected=[],
                              prepared_rounds=payload.rounds if not combat["active"] else None,
                              expires=[combat["round"]+payload.rounds,combat["turn_index"]]))
        flag_modified(table,"settings")
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=True)

    def check_map_entry(combat, actor, previous):
        check_rune_entry(combat,actor,previous)
        apply_zones(combat,actor,previous)

    def check_rune_entry(combat, actor, previous):
        grid = combat["scene_grid"]
        traps = grid.get("traps")
        if not traps:
            return
        step = grid["grid_size_ft"]
        def cells(pos):
            for point in occupied_points(grid, {**actor, "scene_state": pos}):
                key = f"{round(point['x']/step)},{round(point['y']/step)}"
                if key in traps and point.get("z", 0) == grid.get("elevations", {}).get(key, 0):
                    yield key
        old = set(cells(previous))
        for key in cells(actor["scene_state"]):
            if key not in old:
                trigger_rune(combat, actor, key)

    def occupied_points(grid, entry):
        origin = entry["scene_state"]
        step = grid.get("grid_size_ft") or 5
        for x in range(combat_footprint(entry)):
            for y in range(combat_footprint(entry)):
                yield {**origin, "x": origin["x"] + x * step, "y": origin["y"] + y * step}

    def point_is_visible(grid: dict, viewer: dict, point: dict) -> bool:
        return any(visible_from(grid, viewer, origin, point) for origin in occupied_points(grid, viewer))

    def visible_from(grid, viewer, origin, point):
        if "blinded" in viewer["condition_keys"]:
            return False
        distance = math.hypot(point["x"] - origin["x"], point["y"] - origin["y"])
        if distance > (grid.get("vision_radius_ft") or 30):
            return False
        if grid.get("elevations") and "z" not in point:
            point = {**point, "z": ground_level(grid, point["x"], point["y"])}
        if grid.get("elevations"):
            # Sample intervening terrain at half-cell intervals, eyes 5 ft above the surface.
            samples = min(512, math.ceil(2 * distance / grid["grid_size_ft"]))
            for index in range(1, samples):
                t = index / samples
                x = origin["x"] + (point["x"] - origin["x"]) * t
                y = origin["y"] + (point["y"] - origin["y"]) * t
                if (round(x/grid["grid_size_ft"]), round(y/grid["grid_size_ft"])) in (
                        (round(end["x"]/grid["grid_size_ft"]), round(end["y"]/grid["grid_size_ft"])) for end in (origin, point)):
                    continue
                if ground_level(grid, x, y) >= origin["z"] + 5 + (point["z"] - origin["z"]) * t:
                    return False
        if scene_objects.obscured(grid,origin,point) or any(wall_crosses_sight(wall, origin, point) for wall in effective_walls(grid)):
            return False
        light = light_at(grid, point)
        return light in {"bright", "dim"} or (
            light == "darkness" and distance <= (origin.get("darkvision_ft") or 0)
        )

    def positioned_lights(grid, positions, *, strict=False):
        if not grid or not grid.get("lights"):
            return grid
        lights = []
        seen = set()
        for source in grid["lights"]:
            carrier = source.get("carrier_id")
            if not carrier:
                lights.append(source)
                continue
            point = positions.get(carrier)
            if not point or carrier in seen:
                if strict:
                    raise HTTPException(status_code=422, detail="Выбери одного носителя для каждого переносимого источника")
                continue
            seen.add(carrier)
            lights.append({**source, "x": point["x"], "y": point["y"]})
        return {**grid, "lights": lights}

    def sync_carried_lights(combat, *, strict=False):
        grid = combat.get("scene_grid")
        if grid and grid.get("lights"):
            combat["scene_grid"] = positioned_lights(
                grid, {row["entry_id"]: row["scene_state"] for row in combat["entries"]}, strict=strict)

    def light_at(grid, point):
        light = grid.get("ambient_light") or "bright"
        for zone in grid.get("light_zones") or []:
            if zone["x"] <= point["x"] <= zone["x"] + zone["width"] and zone["y"] <= point["y"] <= zone["y"] + zone["height"]:
                light = zone["light"]
                if light == "magical_darkness":
                    break
        if light == "magical_darkness":
            return light
        for source in grid.get("lights") or []:
            distance = math.hypot(point["x"] - source["x"], point["y"] - source["y"])
            if distance > source["dim_ft"] or scene_objects.obscured(grid,source,point) or any(
                    wall_crosses_sight(wall, source, point) for wall in effective_walls(grid)):
                continue
            if distance <= source["bright_ft"]:
                return "bright"
            if light == "darkness":
                light = "dim"
        return light

    def lighting_projection(grid, vision=None, viewer=None):
        # Never send hidden light coordinates or radii to players.
        sources = grid.get("lights") or []
        ambient = grid.get("ambient_light") or "bright"
        if not sources and not grid.get("light_zones") and ambient == "bright":
            return None
        if vision is not None:
            if not viewer:
                return None
            sample = vision["sample_ft"]
            cells = vision["cells"]
            sources = [src for src in sources if (not src.get("carrier_id") or src["carrier_id"] in vision["visible_ids"])
                       and point_is_visible(grid, viewer, src)]
        else:
            sample = max(1, grid["width"] / 64, grid["height"] / 64)
            cells = ((x * sample, y * sample) for x in range(math.ceil(grid["width"] / sample))
                     for y in range(math.ceil(grid["height"] / sample)))
        # Merge adjacent samples in each column for a compact SVG overlay.
        runs = []
        for x, y in cells:
            light = light_at(grid, {"x": x + sample / 2, "y": y + sample / 2})
            if runs and runs[-1][0] == x and runs[-1][3] == light and abs(runs[-1][1] + runs[-1][2] - y) < .001:
                runs[-1][2] += sample
            else:
                runs.append([x, y, sample, light])
        return {"runs": runs, "sample_ft": sample, "points": [[src["x"], src["y"]] for src in sources]}

    def physical_cover(grid, origin, target, points):
        manual = target["scene_state"].get("cover")
        if manual == "full":
            return None
        walls = effective_walls(grid)
        clear = []
        grades = []
        for point in points:
            if any(wall_crosses_sight(wall, origin, point, flag="blocks_movement") for wall in walls):
                continue
            grade = scene_objects.cover_grade(grid, origin, point)
            if grade is not None:
                grades.append(grade)
                clear.append(point)
        if not clear:
            return None
        # Grid approximation: physical barriers count, darkness alone does not.
        bonus = 5 if 4 * len(clear) <= len(points) else 2 if 2 * len(clear) <= len(points) else 0
        return max(bonus, min(grades), {"half": 2, "three_quarters": 5}.get(manual, 0)), clear

    def direct_line(grid, actor, target):
        points = list(occupied_points(grid, target))
        options = []
        for origin in occupied_points(grid, actor):
            result = physical_cover(grid, origin, target, points)
            if result:
                bonus, clear = result
                options.extend((combat_distance(origin, point), bonus) for point in clear
                               if visible_from(grid, actor, origin, point))
        return min(options, default=None)

    def opposing_observers(combat: dict, actor: dict) -> list[dict]:
        return [viewer for viewer in combat["entries"]
                if viewer["entry_type"] != actor["entry_type"] and viewer["scene_state"] and can_act(viewer)]

    def clearly_sees_combatant(grid: dict, viewer: dict, target: dict) -> bool:
        point = target["scene_state"]
        return ("invisible" not in target["condition_keys"] and not point.get("hidden")
                and any(point_is_visible(grid, viewer, cell) for cell in occupied_points(grid, target)))

    def stealth_observer_in_range(grid: dict, viewer: dict, actor: dict) -> bool:
        return combatant_distance(viewer, actor, grid.get("grid_size_ft") or 5) <= (grid.get("vision_radius_ft") or 30)

    def update_stealth_detection(combat: dict, actor: dict) -> None:
        total = actor["stealth_total"]
        if total is None:
            return
        grid = combat["scene_grid"]
        observers = opposing_observers(combat, actor)
        spotted = set(actor["stealth_spotted_by"])
        for viewer in observers:
            if clearly_sees_combatant(grid, viewer, actor) or (
                stealth_observer_in_range(grid, viewer, actor) and viewer["passive_perception"] >= total
            ):
                spotted.add(viewer["entry_id"])
        actor["stealth_spotted_by"] = sorted(spotted)
        if observers and all(viewer["entry_id"] in spotted for viewer in observers):
            reveal_stealth(combat, actor)

    def reveal_stealth(combat: dict, actor: dict) -> None:
        if actor["stealth_total"] is None:
            return
        actor["stealth_total"] = None
        actor["stealth_spotted_by"] = []
        actor["scene_state"]["detected_by"] = [
            viewer["entry_id"] for viewer in opposing_observers(combat, actor)
            if stealth_observer_in_range(combat["scene_grid"], viewer, actor)
        ][:50]

    def project_shared_vision(grid: dict, viewer: dict | None, entries: list[dict]) -> dict:
        if viewer is None:
            return {"visible_ids": set(), "cells": [], "markers": [], "sample_ft": 1}
        origin = viewer["scene_state"]
        visible_ids = {viewer["entry_id"]}
        markers = []
        for target in entries:
            point = target["scene_state"]
            if target is viewer or not point or not point.get("visible_to_players"):
                continue
            if clearly_sees_combatant(grid, viewer, target):
                visible_ids.add(target["entry_id"])
            elif viewer["entry_id"] in (point.get("detected_by") or []) or (
                viewer["entry_id"] in target["stealth_spotted_by"] and stealth_observer_in_range(grid, viewer, target)
            ):
                markers.append({"x": point["x"], "y": point["y"]})

        radius = grid.get("vision_radius_ft") or 30
        extent = (combat_footprint(viewer) - 1) * (grid.get("grid_size_ft") or 5)
        sample = max(1, radius / 20)
        cells = []
        for ix in range(max(0, math.floor((origin["x"] - radius) / sample)),
                        min(math.ceil(grid["width"] / sample), math.ceil((origin["x"] + extent + radius) / sample))):
            for iy in range(max(0, math.floor((origin["y"] - radius) / sample)),
                            min(math.ceil(grid["height"] / sample), math.ceil((origin["y"] + extent + radius) / sample))):
                x, y = ix * sample, iy * sample
                if point_is_visible(grid, viewer, {"x": x + sample / 2, "y": y + sample / 2}):
                    cells.append([round(x, 4), round(y, 4)])
        return {"visible_ids": visible_ids, "cells": cells, "markers": markers, "sample_ft": sample}

    def safe_spell_rows(raw: Any) -> list[dict]:
        spells = []
        for row in raw[:100] if isinstance(raw, list) else []:
            try:
                spells.append(CombatSimpleSpell.model_validate(row).model_dump())
            except ValueError:
                continue
        return spells

    def safe_spell_slots(raw: Any) -> list[dict]:
        slots = {}
        for row in raw[:9] if isinstance(raw, list) else []:
            try:
                slot = CombatSpellSlot.model_validate(row)
            except ValueError:
                continue
            if slot.remaining <= slot.total:
                slots[slot.level] = slot.model_dump()
        return list(slots.values())

    def normalize_damage_dice(text: Any) -> tuple | None:
        match = re.fullmatch(r"(\d{0,2})d(\d{1,3})([+-]\d{1,3})?", str(text).lower().replace(" ", "").replace("к", "d"))
        if not match:
            return None
        count, sides, modifier = int(match[1] or "1"), int(match[2]), int(match[3] or "0")
        return (count, sides, modifier) if 1 <= count <= 20 and 2 <= sides <= 100 else None

    def normalize_basic_spell(raw: Any) -> tuple | None:
        try:
            spell = CombatSimpleSpell.model_validate(raw)
        except ValueError:
            return None
        if spell.mode in {"counter","dispel"}:
            cost = "reaction" if spell.mode=="counter" else "action"
            return (spell,None) if spell.prepared and spell.cost==cost and spell.level>=3 and not spell.area and not spell.ground_square_ft else None
        if spell.area and (spell.mode!="save" or spell.duration_rounds or spell.ground_square_ft
                           or spell.save_condition or spell.concentration or spell.melee_hit_rider):
            return None
        if spell.ground_square_ft and not (spell.concentration and spell.save_condition and not spell.damage_dice):
            return None
        if spell.save_condition:
            if not (spell.prepared and spell.mode == "save" and spell.save_ability and spell.save_dc and spell.duration_rounds):
                return None
            dice = normalize_damage_dice(spell.damage_dice)
            return (spell, dice) if dice or not spell.damage_dice else None
        if spell.hp_max_bonus:
            return (spell, None) if (spell.prepared and spell.mode == "effect" and spell.duration_rounds
                                     and not (spell.concentration or spell.melee_hit_rider or spell.damage_dice
                                              or spell.ac_bonus or spell.speed_delta_ft or spell.next_attack_advantage)) else None
        if spell.melee_hit_rider:
            return (spell, None) if (spell.prepared and spell.mode == "effect" and spell.duration_rounds
                                     and normalize_damage_dice(spell.melee_hit_rider.damage_dice)) else None
        if spell.prepared and spell.mode == "roll_buff":
            valid_save = (spell.save_ability is None) == (spell.save_dc is None)
            return (spell, None) if spell.duration_rounds and spell.roll_bonus_die and valid_save else None
        if spell.prepared and spell.mode == "mark":
            return (spell, None) if spell.concentration and spell.duration_rounds and normalize_damage_dice(spell.damage_dice) else None
        if spell.next_attack_advantage and (spell.mode != "attack" or spell.ac_bonus or spell.speed_delta_ft):
            return None
        if not spell.prepared or bool(spell.duration_rounds) != bool(spell.ac_bonus or spell.speed_delta_ft or spell.next_attack_advantage):
            return None
        if spell.concentration and not spell.duration_rounds:
            return None
        if spell.mode == "effect":
            return (spell, None) if spell.duration_rounds and not spell.damage_dice else None
        if spell.mode == "projectiles" and (spell.duration_rounds or spell.cost == "reaction"):
            return None
        if spell.mode == "attack" and spell.attack_bonus is None:
            return None
        if spell.mode == "save" and (not spell.save_ability or spell.save_dc is None):
            return None
        dice = normalize_damage_dice(spell.damage_dice)
        return (spell, dice) if dice else None

    def creature_type_matches(entry: dict, allowed: list[str]) -> bool:
        raw = entry["creature_type"]
        kind = re.split(r"\s*[,(]", raw, maxsplit=1)[0].strip()
        if not kind and entry["entry_type"] == "member":
            kind = "humanoid"
        return kind in allowed

    def scale_spell(spell,level):
        delta = level-spell.level
        if delta<0 or (not spell.level and level):
            raise HTTPException(status_code=422,detail="Недопустимый круг ячейки")
        if not delta:
            return spell
        changes = {"level":level}
        if spell.extra_dice_per_level:
            dice = normalize_damage_dice(spell.damage_dice)
            if not dice or dice[0]+delta*spell.extra_dice_per_level>20:
                raise HTTPException(status_code=422,detail="Неверная формула повышения круга")
            n,sides,bonus = dice
            changes["damage_dice"] = f"{n+delta*spell.extra_dice_per_level}d{sides}" + (f"{bonus:+d}" if bonus else "")
        changes["target_limit"] = min(20,spell.target_limit+delta*spell.extra_targets_per_level)
        changes["hp_max_bonus"] = min(500,spell.hp_max_bonus+delta*spell.extra_hp_per_level)
        return spell.model_copy(update=changes)

    def cast_variant(actor,selected,requested):
        base,_ = selected
        level = base.level if requested is None else requested
        spell = scale_spell(base,level)
        slot = find_spell_slot(actor,level)
        if level and (not slot or not slot["remaining"]):
            raise HTTPException(status_code=422,detail="Нет ячеек выбранного круга")
        return spell,normalize_damage_dice(spell.damage_dice)

    def slot_options(entry,spell):
        if not spell.level:
            return []
        rows = []
        for slot in sorted(entry["spell_slots"],key=lambda r:r["level"]):
            if slot["level"]<spell.level or not slot["remaining"]:
                continue
            try:
                scaled = scale_spell(spell,slot["level"])
            except HTTPException:
                continue
            rows.append(dict(level=scaled.level,remaining=slot["remaining"],dice=scaled.damage_dice,
                             target_limit=scaled.target_limit,hp_max_bonus=scaled.hp_max_bonus,
                             life_bonus=2+scaled.level if entry["life_domain"] and scaled.mode=="heal" else 0))
        return rows

    def shared_spell_options(entry: dict, entries: list[dict], visible_ids: set[str]) -> list[dict]:
        options = []
        for index, raw in enumerate(entry["spells"]):
            normalized = normalize_basic_spell(raw)
            if not normalized:
                continue
            spell, _ = normalized
            if spell.cost == "reaction":
                continue
            slot = find_spell_slot(entry, spell.level)
            options.append({"index": index, "name": spell.name, "slots":slot_options(entry,spell),
                            "cover_applies": "ac" if spell.mode == "attack" else "dex" if spell.mode == "save" and spell.save_ability == "dex" else None, "level": spell.level, "range_ft": spell.range_ft,
                            "remaining": slot["remaining"] if slot else 0, "mode": spell.mode,
                            "cost": spell.cost, "target_limit": spell.target_limit, "effect_allies_only": spell.effect_allies_only,
                            "self_only": bool(spell.melee_hit_rider), "allow_downed": bool(spell.hp_max_bonus),
                            "ground_square_ft": spell.ground_square_ft,
                            "area": spell.area.model_dump() if spell.area else None,
                            **({"eligible_target_ids": [row["entry_id"] for row in entries if row["entry_id"] in visible_ids
                                                        and creature_type_matches(row, spell.target_creature_types)]}
                               if spell.target_creature_types else {}), "available": spell_action_available(entry.get("turn_resources") or {}, spell)})
        return options

    def spell_action_available(turn: dict, spell: CombatSimpleSpell) -> bool:
        if spell.cost == "reaction" or not turn.get(f"{spell.cost}_available"):
            return False
        return not ((spell.cost == "bonus_action" and turn.get("leveled_action_spell_cast"))
                    or (spell.cost == "action" and spell.level and turn.get("bonus_spell_cast")))

    def is_dead_for_healing(entry: dict) -> bool:
        return bool({"dead", "killed", "defeated"} & set(entry["condition_keys"] + [entry["status"].lower()]))

    def reset_death_saves(entry: dict) -> None:
        entry.update(death_successes=0, death_failures=0, last_death_roll=None)

    def needs_death_save(entry: dict) -> bool:
        return is_downed_member(entry) and entry["status"] != "stable" and "stable" not in entry["condition_keys"]

    def is_downed_member(entry: dict) -> bool:
        return entry["entry_type"] == "member" and entry["hp_current"] == 0 and not is_dead_for_healing(entry)

    def set_zero_hp_status(entry: dict, status: str) -> None:
        conditions = set(entry["condition_keys"]) - {"stable", "dying", "down", "dead"}
        entry["status"] = status
        entry["condition_keys"] = sorted(conditions | {"prone", "unconscious", status})
        if status == "stable":
            reset_death_saves(entry)

    def roll_d20(entry: dict, context: Literal["attack", "save", "check"], mode: str = "normal") -> tuple[int, dict]:
        rolls = [random.randint(1, 20) for _ in range(1 if mode == "normal" else 2)]
        details = {"rolls": rolls, "roll_mode": mode}
        for rule in entry.get("d20_rerolls") or []:
            if not isinstance(rule, dict) or context not in rule.get("contexts", []):
                continue
            face = rule.get("face")
            if face in rolls:
                index = rolls.index(face)
                replacement = random.randint(1, 20)
                rolls[index] = replacement
                details["reroll"] = {"name": rule["name"], "from": face, "to": replacement, "index": index}
                break
        return (min(rolls) if mode == "disadvantage" else max(rolls)), details

    def reroll_text(details: dict) -> str:
        reroll = details.get("reroll")
        return f" · {reroll['name']}: {reroll['from']} → {reroll['to']}" if reroll else ""

    def roll_death_save(combat: dict, entry: dict) -> None:
        roll, dice = roll_d20(entry, "save")
        if roll == 20:
            heal_shared_target(entry, 1)
        elif roll != 1 and roll + roll_attack_save_modifier(entry) >= 10:
            entry["death_successes"] += 1
            if entry["death_successes"] >= 3:
                set_zero_hp_status(entry, "stable")
        else:
            entry["death_failures"] = min(3, entry["death_failures"] + (2 if roll == 1 else 1))
            if entry["death_failures"] >= 3:
                set_zero_hp_status(entry, "dead")
        entry["last_death_roll"] = roll
        append_combat_log(
            combat, type="save", event_type="save", entry_id=entry["entry_id"], actor_name=entry["name"],
            roll_total=roll, visibility="gm_only", text=f"{entry['name']}: спасбросок от смерти — {roll}{reroll_text(dice)}",
        )

    def heal_shared_target(target: dict, amount: int) -> tuple[int, bool]:
        healed = min(max(0, amount), max(0, target["hp_max"] - target["hp_current"]))
        raised = healed > 0 and target["hp_current"] == 0
        target["hp_current"] += healed
        if raised:
            reset_death_saves(target)
            target["status"] = "ready"
            target["condition_keys"] = sorted((set(target["condition_keys"]) - {"unconscious", "dying", "down", "stable"}) | {"prone"})
        return healed, raised

    def find_spell_slot(entry: dict, level: int) -> dict | None:
        return next((slot for slot in entry["spell_slots"] if slot["level"] == level), None)

    def normalize_basic_attack(attack: Any) -> dict | None:
        if not isinstance(attack, dict):
            return None
        kind = str(attack.get("attack_type") or attack.get("attack_kind") or "").strip().lower()
        if re.fullmatch(r"ranged(?:_weapon)?(?:_attack)?|дальнобойная", kind):
            range_text = re.fullmatch(r"\s*(\d+)\s*(?:/\s*(\d+))?\s*(?:ft\.?|фт\.?|футов)?\s*", str(attack.get("range") or ""), re.I)
            normal_range = coerce_int(attack.get("range_ft"), int(range_text[1]) if range_text else 0)
            long_range = coerce_int(attack.get("range_long_ft"), int(range_text[2]) if range_text and range_text[2] else normal_range)
            if not 0 < normal_range <= long_range:
                return None
            reach = 0
        elif re.fullmatch(r"melee(?:_weapon)?(?:_attack)?|рукопашная", kind):
            reach = coerce_int(attack.get("reach_ft"), 5)
            normal_range = long_range = 0
        else:
            return None
        dice = normalize_damage_dice(attack.get("damage_dice"))
        if not dice or len(attack.get("damage_parts") or []) > 1:
            return None
        raw_effect = attack.get("on_hit_save")
        try:
            effect = CombatHitSaveEffect.model_validate(raw_effect) if raw_effect is not None else None
        except ValidationError:
            return None
        return {
            "on_hit_save": effect.model_dump() if effect else None,
            "unarmed": attack.get("unarmed") is True,
            "catchable_projectile": attack.get("catchable_projectile") is True,
            "name": str(attack.get("name") or ("Дальнобойная атака" if normal_range else "Рукопашная атака"))[:120],
            "bonus": coerce_int(attack.get("attack_bonus"), 0),
            "reach": reach,
            "normal_range": normal_range,
            "long_range": long_range,
            "dice": dice,
            "damage_type": str(attack.get("damage_type") or "").lower(),
        }

    def can_act(entry: dict) -> bool:
        return entry["hp_current"] > 0 and not combat_conditions(entry).intersection(
            {"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
        )

    def combat_distance(origin: dict, point: dict) -> float:
        return max(abs(origin.get(axis, 0) - point.get(axis, 0)) for axis in ("x", "y", "z"))

    def combatant_distance(actor: dict, target: dict, step: float, *, origin: dict | None = None,
                           destination: dict | None = None) -> float:
        origin = origin if origin is not None else actor["scene_state"]
        destination = destination if destination is not None else target["scene_state"]
        actor_extension = (combat_footprint(actor) - 1) * step
        target_extension = (combat_footprint(target) - 1) * step
        return max(
            destination["x"] - origin["x"] - actor_extension,
            origin["x"] - destination["x"] - target_extension,
            destination["y"] - origin["y"] - actor_extension,
            origin["y"] - destination["y"] - target_extension,
            abs(origin.get("z", 0) - destination.get("z", 0)),
        )

    def has_ally_near_target(combat: dict, actor: dict, target: dict, radius: float) -> bool:
        point = target["scene_state"]
        return bool(radius > 0 and point and any(
            ally is not actor and ally is not target and ally["entry_type"] == actor["entry_type"]
            and ally["scene_state"] and can_act(ally)
            and combatant_distance(ally, target, combat["scene_grid"]["grid_size_ft"]) <= radius
            for ally in combat["entries"]
        ))

    def roll_ally_hit_damage(combat: dict, actor: dict, target: dict, critical: bool) -> int:
        effect = actor["ally_hit_damage"]
        if not effect:
            return 0
        radius = walking_speed(effect.get("radius_ft"), fallback=0)
        dice = normalize_damage_dice(effect.get("damage_dice"))
        if not dice or not has_ally_near_target(combat, actor, target, radius):
            return 0
        return roll_once_per_turn_damage(combat, actor, dice, "ally_hit_damage_used_turn", critical)

    def roll_once_per_turn_damage(combat: dict, actor: dict, dice: tuple, used_field: str, critical: bool) -> int:
        turn = f'{combat["round"]}:{combat["turn_index"]}'
        if actor[used_field] == turn:
            return 0
        actor[used_field] = turn
        return roll_attack_damage(dice, critical)

    def roll_attack_damage(dice: tuple, critical: bool) -> int:
        count, sides, modifier = dice
        return max(0, sum(random.randint(1, sides) for _ in range(count * (2 if critical else 1))) + modifier)

    def combat_conditions(entry: dict) -> set[str]:
        conditions = set(entry["condition_keys"])
        conditions.update(effect["condition"] for effect in entry["debuffs"]
                          if isinstance(effect, dict) and effect.get("mechanic") in {"timed_condition","periodic"} and effect.get("condition"))
        if any(isinstance(effect, dict) and effect.get("mechanic") == "grapple" for effect in entry["debuffs"]):
            conditions.add("grappled")
        return conditions

    def roll_attack_hit(combat: dict, actor: dict, attack: dict, target: dict, cover_bonus: int, disadvantage: str) -> dict:
        unconscious = "unconscious" in target["condition_keys"] or target["hp_current"] == 0
        target_conditions = combat_conditions(target)
        paralyzed = "paralyzed" in target_conditions
        if "restrained" in combat_conditions(actor):
            disadvantage = disadvantage or "атакующий удержан"
        distance = combatant_distance(actor, target, combat["scene_grid"]["grid_size_ft"])
        ally_advantage = has_ally_near_target(combat, actor, target, actor["attack_advantage_ally_radius_ft"])
        hidden_advantage = (actor["stealth_total"] is not None and
                            not clearly_sees_combatant(combat["scene_grid"], target, actor))
        clock = [combat["round"], combat["turn_index"]]
        marked_advantage = target["hp_current"] > 0 and not unconscious and any(
            effect.get("mechanic") == "attack_advantage_against" and effect.get("target_entry_id") == target["entry_id"]
            and clock < effect.get("expires_at", [])
            for effect in actor["buffs"] if isinstance(effect, dict)
        )
        next_attack = take_next_attack_advantage(target, clock)
        advantage = (unconscious or paralyzed or "restrained" in target_conditions or ("prone" in target["condition_keys"] and distance <= 5)
                     or ally_advantage or hidden_advantage or marked_advantage or bool(next_attack))
        if (has_dodge(target) and actor["scene_state"] and clearly_sees_combatant(combat["scene_grid"], target, actor)
                and (actor["stealth_total"] is None or target["entry_id"] in actor["stealth_spotted_by"])):
            disadvantage = disadvantage or "цель уклоняется"
        reveal_stealth(combat, actor)
        if "prone" in target["condition_keys"] and distance > 5:
            disadvantage = disadvantage or "цель лежит"
        roll_mode = "normal" if advantage == bool(disadvantage) else "advantage" if advantage else "disadvantage"
        natural, dice = roll_d20(actor, "attack", roll_mode)
        bonus_die = roll_attack_save_modifier(actor)
        total = natural + attack["bonus"] + bonus_die
        hit = attack_hits(target, total, natural, cover_bonus)
        critical = hit and (natural == 20 or ((unconscious or paralyzed) and distance <= 5))
        return {"attack_name": attack["name"], "total": total, "hit": hit, "critical": critical,
                "cover_bonus": cover_bonus, **dice, "disadvantage": disadvantage, "roll_bonus": bonus_die,
                "advantage_cancelled": advantage and bool(disadvantage),
                "ally_advantage": ally_advantage, "hidden_advantage": hidden_advantage,
                "marked_advantage": marked_advantage, **({"next_attack_advantage": next_attack} if next_attack else {})}

    def take_next_attack_advantage(target: dict, clock: list[int]) -> str | None:
        consumed = None
        remaining = []
        for effect in target["debuffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "next_attack_advantage":
                if clock <= effect["expires_after"]:
                    consumed = effect["name"]
            else:
                remaining.append(effect)
        if len(remaining) != len(target["debuffs"]):
            target["debuffs"] = remaining
        return consumed

    def apply_basic_attack(combat: dict, actor: dict, attack: dict, target: dict, cover_bonus: int = 0,
                           disadvantage: str = "", *, weapon_attack: bool = True, roll: dict | None = None,
                           smite_dice: int = 0, damage_reduction: int = 0) -> dict:
        if roll is None:
            roll = roll_attack_hit(combat, actor, attack, target, cover_bonus, disadvantage)
        hit, critical = roll["hit"], roll["critical"]
        damage = roll_attack_damage(attack["dice"], critical) if hit else 0
        extra_damage = roll_ally_hit_damage(combat, actor, target, critical) if hit and weapon_attack else 0
        surprise_dice = None
        if hit and combat["round"] == 1 and actor["entry_type"] != target["entry_type"] and "surprised" in target["condition_keys"]:
            surprise_dice = normalize_damage_dice(actor["surprise_damage_dice"])
        surprise_damage = roll_attack_damage(surprise_dice, critical) if surprise_dice else 0
        smite = roll_attack_damage((smite_dice, 8, 0), critical) if hit and smite_dice else 0
        mark_damage = 0
        if hit and weapon_attack:
            clock = [combat["round"], combat["turn_index"]]
            for effect in target["debuffs"]:
                if (isinstance(effect, dict) and effect.get("mechanic") == "marked_weapon_damage"
                        and effect.get("source_entry_id") == actor["entry_id"] and not effect.get("retarget_after")
                        and clock < effect.get("expires_at", [])):
                    dice = normalize_damage_dice(effect.get("damage_dice"))
                    if dice:
                        mark_damage += roll_attack_damage(dice, critical)
        colossus_damage = 0
        if hit and weapon_attack and actor["colossus_slayer"] and target["hp_current"] < target["hp_max"]:
            colossus_damage = roll_once_per_turn_damage(combat, actor, (1, 8, 0), "colossus_slayer_used_turn", critical)
        parts = {attack["damage_type"]: damage + extra_damage + surprise_damage + mark_damage + colossus_damage}
        if smite:
            parts["radiant"] = parts.get("radiant", 0) + smite
        rider = None
        rider_damage = 0
        if hit and weapon_attack and not attack["normal_range"] and not attack.get("unarmed"):
            rider = take_melee_hit_rider(combat, actor)
            if rider:
                rider_damage = roll_attack_damage(normalize_damage_dice(rider["damage_dice"]), critical)
                kind = rider["damage_type"]
                parts[kind] = parts.get(kind, 0) + rider_damage
        reduced = 0
        for kind in parts:
            reduction = min(parts[kind], damage_reduction - reduced)
            parts[kind] -= reduction
            reduced += reduction
        damage = apply_damage_total(combat, target, sum(adjust_damage(target, value, kind) for kind, value in parts.items()),
                                    critical=critical)
        outcome = {**roll, "damage": damage, "ally_hit_damage": extra_damage, "surprise_damage": surprise_damage,
                   "smite_damage": smite, "mark_damage": mark_damage, "colossus_damage": colossus_damage}
        if damage_reduction:
            outcome.update(damage_reduced=reduced, attack_damage_negated=reduced > 0 and not any(parts.values()))
        effect = attack.get("on_hit_save")
        if hit and effect and target["hp_current"] > 0:
            result = roll_shared_save(target, effect["ability"], effect["dc"], cover_bonus)
            condition = effect["condition"]
            if not result["saved"] and condition not in target["condition_keys"]:
                target["condition_keys"].append(condition)
                clear_invalid_dodge(target)
            outcome["on_hit_save"] = {**result, "condition": condition if not result["saved"] else None}
        if rider:
            result = {"name": rider["name"], "damage": adjust_damage(target, rider_damage, rider["damage_type"])}
            if target["hp_current"] > 0:
                result.update(roll_shared_save(target, rider["save_ability"], rider["save_dc"]))
                if not result["saved"]:
                    result["moved_ft"] = push_combatant_away(combat, actor, target, rider["push_ft"])
                    if rider["prone"] and "prone" not in target["condition_keys"]:
                        target["condition_keys"].append("prone")
                    result["prone"] = rider["prone"]
            outcome["melee_hit_rider"] = result
        return outcome

    def take_melee_hit_rider(combat: dict, actor: dict) -> dict | None:
        clock = [combat["round"], combat["turn_index"]]
        effect = next((row for row in actor["buffs"] if isinstance(row, dict)
                       and row.get("mechanic") == "melee_hit_rider" and clock < row.get("expires_at", [])), None)
        if effect:
            if actor.get("concentration") and actor["concentration"]["cast_id"] == effect["cast_id"]:
                end_shared_concentration(combat, actor)
            else:
                actor["buffs"].remove(effect)
        return effect

    def clear_attack_marks(combat: dict, target: dict) -> None:
        for actor in combat["entries"]:
            actor["buffs"] = [effect for effect in actor["buffs"] if not (
                isinstance(effect, dict) and effect.get("mechanic") == "attack_advantage_against"
                and effect.get("target_entry_id") == target["entry_id"]
            )]

    def attack_hits(target: dict, total: int, natural: int, cover: int) -> bool:
        return natural == 20 or (natural != 1 and total >= target["ac"] + active_ac_bonus(target) + cover)

    def active_ac_bonus(target: dict) -> int:
        by_name = {}
        for effect in target["buffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "ac_bonus":
                name = effect["name"].casefold()
                by_name[name] = max(by_name.get(name, 0), effect["amount"])
        return sum(by_name.values())

    def end_shared_concentration(combat: dict, source: dict) -> None:
        concentration = source.get("concentration")
        if not concentration:
            return
        source["concentration"] = None
        for entry in combat["entries"]:
            for key in ("buffs", "debuffs"):
                entry[key] = [effect for effect in entry[key] if not isinstance(effect, dict) or
                              effect.get("cast_id") != concentration["cast_id"]]

    def resolve_end_turn_condition_saves(combat: dict, entry: dict) -> None:
        clock = [combat["round"], combat["turn_index"]]
        for effect in list(entry["debuffs"]):
            if (not isinstance(effect, dict) or effect.get("mechanic") != "timed_condition"
                    or not effect.get("repeat_save_end_turn") or clock >= effect.get("expires_at", [])):
                continue
            result = roll_shared_save(entry, effect["save_ability"], effect["save_dc"])
            if result["saved"]:
                entry["debuffs"].remove(effect)
            append_combat_log(combat, type="save", event_type="save", entry_id=entry["entry_id"],
                              actor_name=entry["name"], visibility="gm_only", roll_total=result["total"],
                              text=f"{entry['name']}: {effect['name']}, {result['total']} / {result['dc']} — "
                                   f"{'эффект снят' if result['saved'] else 'эффект продолжается'}{reroll_text(result)}")

    def expire_shared_effects(combat: dict, outgoing: dict) -> None:
        clock = [combat["round"], combat["turn_index"]]
        for entry in combat["entries"]:
            previous_bonus = active_hp_max_bonus(entry)
            for key in ("buffs", "debuffs"):
                remaining = []
                for item in entry[key]:
                    if not isinstance(item, dict):
                        remaining.append(item)
                        continue
                    effect = dict(item)
                    expires = effect.get("expires_at")
                    if effect.get("expires_after") and clock > effect["expires_after"]:
                        continue
                    if expires:
                        if clock >= expires:
                            continue
                        effect["remaining_rounds"] = max(1, expires[0] - clock[0])
                    elif entry is outgoing and effect.get("tick_on") in {"end_turn", "target_turn_end"}:
                        effect["remaining_rounds"] = coerce_int(effect.get("remaining_rounds"), 1) - 1
                        if effect["remaining_rounds"] <= 0:
                            continue
                    remaining.append(effect)
                entry[key] = remaining
            reconcile_hp_max_bonus(combat, entry, previous_bonus)
            clear_invalid_dodge(entry)
        clear_finished_concentration(combat)

    def clear_finished_concentration(combat):
        active_casts = {effect.get("cast_id") for entry in combat["entries"]
                        for effect in entry["buffs"] + entry["debuffs"] if isinstance(effect, dict)}
        for entry in combat["entries"]:
            if entry.get("concentration") and entry["concentration"]["cast_id"] not in active_casts:
                entry["concentration"] = None

    def mark_to_transfer(combat: dict, actor: dict) -> tuple | None:
        concentration = actor.get("concentration")
        if not concentration:
            return None
        clock = [combat["round"], combat["turn_index"]]
        for target in combat["entries"]:
            for effect in target["debuffs"]:
                if (isinstance(effect, dict) and effect.get("mechanic") == "marked_weapon_damage"
                        and effect.get("cast_id") == concentration["cast_id"] and effect.get("retarget_after") is not None
                        and effect["retarget_after"] < clock < effect.get("expires_at", [])):
                    return target, effect
        return None

    def flag_marked_target_dropped(combat: dict, target: dict) -> None:
        for effect in target["debuffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "marked_weapon_damage":
                effect.setdefault("retarget_after", [combat["round"], combat["turn_index"]])

    def apply_shared_effect(combat: dict, actor: dict, target: dict, spell: CombatSimpleSpell, *,
                            cast_id: str | None = None, expires_at: list[int] | None = None) -> None:
        cast_id = cast_id or uuid4().hex
        previous_bonus = active_hp_max_bonus(target) if spell.hp_max_bonus else 0
        if spell.hp_max_bonus:
            mechanic = {"mechanic": "hp_max_bonus", "amount": spell.hp_max_bonus}
        elif spell.mode == "roll_buff":
            mechanic = {"mechanic": "attack_save_bonus", "die": spell.roll_bonus_die, "sign": spell.roll_modifier_sign}
        elif spell.mode == "mark":
            mechanic = {"mechanic": "marked_weapon_damage", "damage_dice": spell.damage_dice, "range_ft": spell.range_ft}
        elif spell.save_condition:
            mechanic = {"mechanic": "timed_condition", "condition": spell.save_condition,
                        "save_ability": spell.save_ability, "save_dc": spell.save_dc,
                        "repeat_save_end_turn": spell.repeat_save_end_turn,
                        "escape_check": bool(spell.ground_square_ft)}
        elif spell.melee_hit_rider:
            mechanic = {"mechanic": "melee_hit_rider", **spell.melee_hit_rider.model_dump()}
        elif spell.next_attack_advantage:
            mechanic = {"mechanic": "next_attack_advantage"}
        elif spell.speed_delta_ft:
            mechanic = {"mechanic": "speed_delta", "amount": spell.speed_delta_ft}
        else:
            mechanic = {"mechanic": "ac_bonus", "amount": spell.ac_bonus}
        harmful = spell.mode == "mark" or (spell.mode == "roll_buff" and spell.roll_modifier_sign < 0) or spell.speed_delta_ft < 0 or spell.next_attack_advantage or bool(spell.save_condition)
        effect_bucket = "debuffs" if harmful else "buffs"
        if mechanic["mechanic"] in {"ac_bonus", "speed_delta", "hp_max_bonus"}:
            target[effect_bucket] = [
                effect for effect in target[effect_bucket] if not isinstance(effect, dict)
                or effect.get("source_entry_id") != actor["entry_id"] or effect.get("name") != spell.name
                or effect.get("mechanic") != mechanic["mechanic"]
                or (spell.hp_max_bonus and effect.get("amount", 0) > spell.hp_max_bonus)
            ]
        target[effect_bucket].append({
            "id": uuid4().hex, "cast_id": cast_id, "name": spell.name,
            "source_entry_id": actor["entry_id"], "target_entry_id": target["entry_id"],
            **mechanic, "magic_level":spell.level,
            "duration_value": spell.duration_rounds, "remaining_rounds": spell.duration_rounds,
            ("expires_after" if spell.next_attack_advantage else "expires_at"):
                expires_at or [combat["round"] + spell.duration_rounds, combat["turn_index"]],
            "visibility": "public",
            **({"blocks_projectile_tag": spell.blocks_projectile_tag} if spell.blocks_projectile_tag else {}),
        })
        if spell.hp_max_bonus:
            reconcile_hp_max_bonus(combat, target, previous_bonus)
        if spell.save_condition == "paralyzed":
            end_shared_concentration(combat, target)
        clear_invalid_dodge(target)
        if spell.concentration:
            actor["concentration"] = {"cast_id": cast_id, "name": spell.name}

    def active_hp_max_bonus(entry: dict) -> int:
        by_name = {}
        for effect in entry["buffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "hp_max_bonus":
                name = effect["name"].casefold()
                by_name[name] = max(by_name.get(name, 0), effect["amount"])
        return sum(by_name.values())

    def reconcile_hp_max_bonus(combat: dict, entry: dict, previous_bonus: int) -> None:
        change = active_hp_max_bonus(entry) - previous_bonus
        if not change:
            return
        entry["hp_max"] = max(1, entry["hp_max"] + change)
        if change > 0:
            heal_shared_target(entry, change)
        elif entry["hp_current"] > 0:
            entry["hp_current"] = max(0, entry["hp_current"] + change)
            if entry["hp_current"] == 0:
                flag_marked_target_dropped(combat, entry)
                clear_attack_marks(combat, entry)
                end_shared_concentration(combat, entry)
                if entry["entry_type"] == "member":
                    set_zero_hp_status(entry, "dying")
                else:
                    entry["status"] = "down"

    def apply_shared_damage(combat: dict, target: dict, damage: int, kind: str, *, critical: bool = False) -> int:
        return apply_damage_total(combat, target, adjust_damage(target, damage, kind), critical=critical)

    def adjust_damage(target: dict, damage: int, kind: str) -> int:
        if kind and kind in target["immunities"]:
            damage = 0
        elif kind:
            resistant, vulnerable = kind in target["resistances"], kind in target["vulnerabilities"]
            resistant = resistant or any(isinstance(buff,dict) and buff.get("mechanic")=="resistance"
                                         and buff.get("damage_type")==kind for buff in target["buffs"])
            if resistant and not vulnerable:
                damage //= 2
            elif vulnerable and not resistant:
                damage *= 2
        return damage

    # Серверное изменение ОЗ: учитывается текущий боевой снимок, ресурс временных ОЗ и результирующий статус.
    def apply_damage_total(combat: dict, target: dict, damage: int, *, critical: bool) -> int:
        absorbed = min(target["temp_hp"], damage)
        target["temp_hp"] -= absorbed
        previous_hp = target["hp_current"]
        remaining_damage = damage - absorbed
        target["hp_current"] = max(0, previous_hp - remaining_damage)
        excess_damage = remaining_damage - previous_hp
        if previous_hp > 0 and 0 <= excess_damage < target["hp_max"] and not is_dead_for_healing(target):
            apply_zero_hp_guard(combat, target)
        if damage:
            target["debuffs"] = [effect for effect in target["debuffs"]
                                 if not isinstance(effect, dict) or effect.get("mechanic") != "turned"]
        if target["hp_current"] == 0 and damage:
            if previous_hp > 0:
                flag_marked_target_dropped(combat, target)
            clear_attack_marks(combat, target)
        clear_invalid_dodge(target)
        if target["hp_current"] == 0 and damage and not is_dead_for_healing(target):
            if target["entry_type"] != "member":
                target["status"] = "down"
            elif excess_damage >= target["hp_max"]:
                set_zero_hp_status(target, "dead")
            else:
                set_zero_hp_status(target, "dying")
                if previous_hp == 0:
                    target["death_failures"] = min(3, target["death_failures"] + (2 if critical else 1))
                    if target["death_failures"] >= 3:
                        set_zero_hp_status(target, "dead")
            end_shared_concentration(combat, target)
        elif damage and target.get("concentration"):
            dc = max(10, damage // 2)
            result = roll_shared_save(target, "con", dc)
            total = result["total"]
            if total < dc:
                end_shared_concentration(combat, target)
            append_combat_log(
                combat, type="save", event_type="save", entry_id=target["entry_id"],
                actor_name=target["name"], visibility="gm_only", roll_total=total,
                text=f"{target['name']}: концентрация, {total} против Сл {dc}{reroll_text(result)}",
            )
        return damage

    def apply_zero_hp_guard(combat: dict, target: dict) -> None:
        guard = next((row for row in target["class_actions"] if row.get("effect") == "survive_at_one"
                      and row.get("remaining", 0) > 0), None)
        if not guard:
            return
        guard["remaining"] -= 1
        target["hp_current"] = 1
        append_combat_log(
            combat, type="effect", event_type="effect", actor_name=target["name"], entry_id=target["entry_id"],
            visibility="gm_only", text=f"{target['name']}: {guard['name']} — остаётся 1 ХП",
        )

    def public_shared_attack(combat: dict, viewer: dict | None, can_manage: bool) -> dict | None:
        last = combat.get("last_shared_attack")
        if not last or not (can_manage or (viewer and viewer["entry_id"] == last["actor_id"])):
            return None
        private = {"actor_id"}
        if last.get("hide_check"):
            actor = find_combat_entry(combat, entry_id=last["actor_id"])
            last = {**last, "hidden": bool(actor and actor["stealth_total"] is not None)}
        if not can_manage:
            if last.get("turned_creatures"):
                private.update({"target_saves", "affected_count"})
            private.update({"healing_allocations", "area_outcomes"})
            if last.get("area_damage") or last.get("ground_control"):
                private.update({"damage", "affected_count"})
        return {key: value for key, value in last.items() if key not in private}

    def reactions_blocked(entry: dict) -> bool:
        return any(isinstance(effect, dict) and effect.get("mechanic") in {"no_reactions", "turned"}
                   for effect in entry["debuffs"])

    def turning_sources(combat: dict, entry: dict) -> list[dict]:
        return [source["scene_state"] for effect in entry["debuffs"]
                if isinstance(effect, dict) and effect.get("mechanic") == "turned"
                and (source := find_combat_entry(combat, entry_id=effect["source_entry_id"])) and source["scene_state"]]

    def can_move_while_turned(origin: dict, point: dict, sources: list[dict]) -> bool:
        return all(combat_distance(point, source) > combat_distance(origin, source) for source in sources)

    def reaction_mode(entry, key):
        default = "auto" if key == "opportunity" else "ask"
        return entry.get("reaction_modes", {}).get(key, default)

    def reaction_spell_key(spell):
        return f"spell:{spell.mode}:{spell.level}:{spell.name}"

    def reaction_options(entry, grid):
        choices = {"opportunity": "Атака по возможности"} if grid.get("opportunity_attacks") else {}
        for row in entry["spells"]:
            if row.get("cost") != "reaction":
                continue
            selected = normalize_basic_spell(row)
            if selected and selected[0].mode in ("counter", "effect"):
                choices[reaction_spell_key(selected[0])] = selected[0].name
        for rule in entry["class_actions"]:
            if rule.get("effect") in ("reduce_attack_damage", "damage_reaction"):
                choices["class:" + rule["id"]] = rule["name"]
        return [{"key": k, "name": label, "mode": reaction_mode(entry, k)} for k,label in choices.items()]

    @router.post("/gm/tables/{table_id}/combat/reaction-mode")
    def set_reaction_mode(table_id: int, payload: ReactionPreference,
                          current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, preserve_flurry=True)
        row = find_combat_entry(combat, entry_id=payload.entry_id)
        if not row or not ((manage and row["entry_type"] == "enemy") or user_controls_combatant(table,current_user.id,row)):
            raise HTTPException(status_code=403, detail="Можно настроить только свои реакции")
        if not combat["active"] or payload.key not in {item["key"] for item in reaction_options(row, combat["scene_grid"])}:
            raise HTTPException(status_code=422, detail="Реакция недоступна")
        row["reaction_modes"][payload.key] = payload.mode
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=manage)

    def simple_opportunity_attacks(combat: dict, mover: dict, x: float, y: float) -> list[dict]:
        grid = combat["scene_grid"]
        origin = mover["scene_state"]
        if not grid.get("opportunity_attacks") or combat_conditions(mover).intersection({"disengaged", "invisible"}) or origin.get("cover") == "full":
            return []
        candidates = []
        for owner in combat["entries"]:
            position = owner["scene_state"]
            resources = owner["turn_resources"]
            if (reaction_mode(owner,"opportunity") == "off" or owner["entry_type"] == mover["entry_type"] or owner["hp_current"] <= 0
                or not position or position["z"] != origin["z"] or not resources
                or not resources.get("reaction_available", True)
                or "surprised" in owner["condition_keys"]
                or reactions_blocked(owner)
                or combat_conditions(owner).intersection({"blinded", "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"})):
                continue
            if not clearly_sees_combatant(grid, owner, mover):
                continue
            line = direct_line(grid, owner, mover)
            if not line:
                continue
            step = grid["grid_size_ft"]
            before = line[0]
            after = combatant_distance(owner, mover, step, destination={**origin, "x": x, "y": y, "z": origin["z"] + level_change(grid, mover, x, y)})
            for raw in owner["attacks"]:
                attack = normalize_basic_attack(raw)
                if attack and not attack["normal_range"] and before <= attack["reach"] < after:
                    candidates.append({"entry_id": owner["entry_id"], "attack": attack})
                    break
        return candidates

    def effective_speed(entry: dict, swimming=False) -> float:
        if swimming and not entry.get("swim_ft"):
            return 0
        if combat_conditions(entry) & {"restrained", "paralyzed", "grappled"}:
            return 0
        modifiers = {}
        for effect in entry["buffs"] + entry["debuffs"]:
            if not isinstance(effect, dict) or effect.get("mechanic") != "speed_delta":
                continue
            key = str(effect.get("name", "")).strip().casefold()
            amount = coerce_int(effect.get("amount"), 0)
            if abs(amount) > abs(modifiers.get(key, 0)):
                modifiers[key] = amount
        base = entry["swim_ft"] if swimming else entry["turn_resources"]["movement_total"]
        speed = max(0, base + sum(modifiers.values()))
        return speed // 2 if entry.get("_drag_slow") else speed

    def movement_left(entry: dict, swimming=False) -> float:
        resources = entry["turn_resources"]
        speed = effective_speed(entry, swimming)
        # dash_ft holds the flat bonus from saves made before Dash was counted.
        allowance = speed * (1 + resources.get("dash_count", 0)) + resources.get("dash_ft", 0)
        return max(0, round(allowance - resources["movement_used"], 8))

    def jump_stats(entry: dict, membership: PartyMembership | None) -> tuple[int, int]:
        character = membership.selected_character if membership else None
        if character and character.id == entry["selected_character_id"]:
            root = get_character_lss_root(character)
            stats = root.get("stats") or root.get("abilities") or character.stats or {}
            strength = stats.get("str", 10) if isinstance(stats, dict) else 10
            level = character.level or 1
            acrobatics = character_skill_modifier(root, character, level, "acrobatics", "dex")
        else:
            strength = entry["abilities"].get("str", 10)
            dexterity = entry["abilities"].get("dex", 10)
            dexterity = dexterity.get("score", dexterity) if isinstance(dexterity, dict) else dexterity
            acrobatics = (coerce_int(unwrap_lss_value(dexterity, 10), 10) - 10) // 2
        strength = strength.get("score", strength) if isinstance(strength, dict) else strength
        return max(0, coerce_int(unwrap_lss_value(strength, 10), 10)), acrobatics

    def jump_range(entry: dict, membership: PartyMembership | None) -> float:
        strength, _ = jump_stats(entry, membership)
        resources = entry["turn_resources"]
        run_up = resources.get("run_up_ft", 0) >= 10
        return strength * resources.get("jump_multiplier", 1) / (1 if run_up else 2)

    def commit_basic_step(combat: dict, entry: dict, x: float, y: float, cost: float, *,
                          bonus_approach: bool = False, jump: bool = False, landing_check: int | None = None, climb: dict | None = None, water: dict | None = None) -> None:
        position, resources = entry["scene_state"], entry["turn_resources"]
        rise = level_change(combat["scene_grid"], entry, x, y)
        dragged = held_by(combat, entry)
        used = round(resources["movement_used"] + cost, 8)
        distance = max(abs(position["x"] - x), abs(position["y"] - y))
        check = climb or water
        if check and check["dc"]:
            natural, dice = roll_d20(entry, "check", "disadvantage" if "poisoned" in combat_conditions(entry) else "normal")
            total = natural + entry["athletics_modifier"]
            success = total >= check["dc"]
            combat["last_shared_attack"] = {"actor_id": entry["entry_id"], "climb_check": bool(climb),
                "swim_check": bool(water), "total": total, "dc": check["dc"], "success": success, "cost": cost, **dice}
            append_combat_log(combat, type="check", event_type="check", actor_name=entry["name"],
                entry_id=entry["entry_id"], visibility="gm_only", roll_total=total,
                text=f"{entry['name']}: Атлетика {total} против Сл {check['dc']}, расход {cost:g} фт.")
            if not success:
                resources["run_up_ft"] = 0
                if bonus_approach:
                    resources["approach_remaining"] -= cost
                else:
                    resources["movement_used"] = used
                    resources["movement_remaining"] = movement_left(entry)
                return
        if dragged and grapple_from(dragged, entry["entry_id"]).get("drag", True):
            previous_drag = dragged["scene_state"]
            dragged["scene_state"] = drag_destination(dragged, position, x, y)
            check_map_entry(combat, dragged, previous_drag)
        resources["run_up_ft"] = 0 if jump or climb or water else min(10, resources.get("run_up_ft", 0) + distance)
        entry["scene_state"] = {**position, "x": x, "y": y, "z": position["z"] + rise, "detected_by": []}
        if not climb:
            settle_drop(combat, entry, -rise)
        if landing_check is not None:
            natural, dice = roll_d20(entry, "check")
            total = natural + landing_check
            if total < 10:
                entry["condition_keys"].append("prone")
            append_combat_log(
                combat, type="check", event_type="check", actor_name=entry["name"], entry_id=entry["entry_id"],
                roll_total=total, visibility="gm_only", text=f"{entry['name']}: Акробатика при приземлении, {total} против Сл 10{reroll_text(dice)}",
            )
        check_map_entry(combat, entry, position)
        sync_carried_lights(combat)
        for combatant in combat["entries"]:
            update_stealth_detection(combat, combatant)
        if bonus_approach:
            remaining = max(0, round(resources["approach_remaining"] - cost, 8))
            resources["approach_remaining"] = remaining
        else:
            resources["movement_used"] = used
            remaining = resources["movement_remaining"] = movement_left(entry)
        append_combat_log(
            combat, type="move", event_type="move", actor_name=entry["name"],
            visibility="gm_only", text=f"{entry['name']}: {'лазание' if climb else 'прыжок' if jump else 'шаг'}, расход {cost:g} фт., осталось {remaining:g} фт.",
        )

    def equipment_preview(db, table, combat, entry_id, *, lock=False):
        actor = find_combat_entry(combat, entry_id=entry_id)
        character = pack_character(table, actor)
        if not combat.get("active") or not character:
            raise HTTPException(status_code=409, detail="Проверь бой и выбранного персонажа")
        db.refresh(character, attribute_names=["data", "user_id"], with_for_update=lock)
        if character.user_id != actor["user_id"]:
            raise HTTPException(status_code=409, detail="Изменился владелец персонажа")
        root = get_character_lss_root(character)
        vitality = root.get("vitality")
        value = unwrap_lss_value(vitality.get("ac")) if isinstance(vitality, dict) else None
        sheet_ac = coerce_int(value or root.get("ac"), 0)
        if sheet_ac <= 0:
            raise HTTPException(status_code=422, detail="Сначала сохрани КД в ЛСС")
        base = actor.get("sheet_ac_base")
        # Carry forward the GM adjustment. Legacy encounters lack a baseline.
        updated = actor["ac"] if base is None else actor["ac"] + sheet_ac - base
        if updated < 0:
            raise HTTPException(status_code=409, detail="Проверь ручную поправку КД")
        return actor, dict(expected_revision=combat["revision"], sheet_ac=sheet_ac,
                           free_hand=character_has_free_hand(root), ac=updated, legacy=base is None)

    @router.get("/gm/tables/{table_id}/combat/equipment/{entry_id}")
    def preview_equipment(table_id: int, entry_id: str, current_user: User = Depends(get_current_active_user),
                          db: Session = Depends(get_db)):
        table = require_table_gm_access(db, table_id, current_user)
        combat = (table.settings or {}).get("combat") or {}
        if not combat.get("active"):
            raise HTTPException(status_code=409, detail="Бой не активен")
        _, preview = equipment_preview(db, table, combat, entry_id)
        return preview

    @router.post("/gm/tables/{table_id}/combat/equipment/{entry_id}")
    def sync_equipment(table_id: int, entry_id: str, payload: EquipmentSyncRequest,
                       current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, preserve_flurry=True)
        actor, preview = equipment_preview(db, table, combat, entry_id, lock=True)
        if payload.sheet_ac != preview["sheet_ac"] or payload.free_hand != preview["free_hand"]:
            raise HTTPException(status_code=409, detail="Лист изменился, повтори сверку")
        if not preview["free_hand"] and any(grapple_from(row, entry_id) for row in combat["entries"]):
            raise HTTPException(status_code=409, detail="Сначала отпусти захваченную цель")
        before = actor["ac"]
        if before == preview["ac"] and actor["free_hand"] == preview["free_hand"]:
            raise HTTPException(status_code=409, detail="Изменений нет")
        actor["ac"] = preview["ac"]
        if not preview["legacy"]:
            actor["sheet_ac_base"] = preview["sheet_ac"]
        actor["free_hand"] = preview["free_hand"]
        for action in actor["class_actions"]:
            if action.get("id") == "deflect_missiles":
                action["catch_projectile"] = actor["free_hand"]
        hand = "есть свободная рука" if actor["free_hand"] else "обе руки заняты"
        map_action_event(combat, actor, f"Мастер сверил ЛСС · КД {before} → {actor['ac']} · {hand}")
        flag_modified(table, "settings")
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage_combat(table, current_user))

    @router.get("/gm/tables/{table_id}/combat")
    def get_shared_combat(table_id: int, current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage_combat(table, current_user))

    def set_periodic(target,rule,phase,ticks,dc,remove=False):
        spec = PERIODIC_RULES[rule]
        bucket = "buffs" if spec.get("healing") else "debuffs"
        target[bucket] = [e for e in target[bucket] if not (
            isinstance(e,dict) and e.get("mechanic")=="periodic" and e.get("rule")==rule)]
        if remove:
            return
        if is_dead_for_healing(target) or (spec.get("healing") and not can_receive_healing(target)):
            raise HTTPException(status_code=422,detail="Эффект недоступен для этой цели")
        target[bucket].append(dict(id=uuid4().hex,mechanic="periodic",rule=rule,phase=phase,
            target_entry_id=target["entry_id"],visibility="public",duration_value=ticks,remaining_rounds=ticks,
            save_dc=dc if spec.get("ability") else None,**spec))

    def resolve_periodic(combat,target,phase):
        # Resolve damage first, then regeneration. Each effect counts target turns only.
        for bucket in ("debuffs","buffs"):
            for effect in list(target[bucket]):
                if (not isinstance(effect,dict) or effect.get("mechanic")!="periodic"
                        or effect.get("phase")!=phase or effect not in target[bucket]):
                    continue
                if is_dead_for_healing(target):
                    target[bucket].remove(effect)
                    continue
                outcome = apply_periodic_roll(combat,target,effect)
                effect["remaining_rounds"] -= 1
                if effect["remaining_rounds"] and effect.get("save_dc") and not is_dead_for_healing(target):
                    save = roll_shared_save(target,effect["ability"],effect["save_dc"])
                    outcome += f" · спасбросок {save['total']} против {save['dc']}"
                    if save["saved"]:
                        effect["remaining_rounds"]=0
                if not effect["remaining_rounds"] or is_dead_for_healing(target):
                    if effect in target[bucket]:
                        target[bucket].remove(effect)
                    outcome += " · эффект завершён"
                map_action_event(combat,target,f"{effect['name']} · {outcome}")

    @router.post("/gm/tables/{table_id}/combat/periodic")
    def manage_periodic(table_id:int,payload:PeriodicRequest,current_user:User=Depends(get_current_active_user),
                        db:Session=Depends(get_db)):
        table = require_table_gm_access(db,table_id,current_user)
        _,combat = mutate_combat_state(db,table,expected_revision=payload.expected_revision,preserve_flurry=True)
        target = find_combat_entry(combat,entry_id=payload.target_entry_id)
        if not target or not combat["active"] or not (combat["scene_grid"] or {}).get("opportunity_attacks"):
            raise HTTPException(status_code=422,detail="Нужен участник общего боя")
        set_periodic(target,payload.rule,payload.phase,payload.ticks,payload.dc,payload.remove)
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=True)

    @router.post("/gm/tables/{table_id}/combat/turn")
    def advance_shared_turn(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        entries, index = combat["entries"], combat["turn_index"]
        if not combat["active"] or not (combat["scene_grid"] or {}).get("opportunity_attacks") or index >= len(entries):
            raise HTTPException(status_code=422, detail="Нет активного общего боя")
        if not can_manage and not user_controls_combatant(table, current_user.id, entries[index]):
            raise HTTPException(status_code=403, detail="Завершить ход может его владелец")
        resolve_periodic(combat,entries[index],"end")
        next_index = next((index + offset for offset in range(1, len(entries) + 1)
                           if (entries[(index + offset) % len(entries)]["hp_current"] > 0
                               or needs_death_save(entries[(index + offset) % len(entries)]))), None)
        if next_index is None and combat.get("trap_events"):
            # Retain the final end-of-turn damage even if nobody can take a turn.
            combat["active"] = False
            db.commit()
            return serialize_combat(table,viewer_user_id=current_user.id,can_manage=can_manage)
        if next_index is None:
            raise HTTPException(status_code=422, detail="Нет участников, способных продолжать бой")
        resolve_end_turn_condition_saves(combat, entries[index])
        combat["round"] += next_index // len(entries)
        combat["turn_index"] = next_index % len(entries)
        expire_shared_effects(combat, entries[index])
        clear_disengage(entries[index])
        clear_bonus_approach(entries[index])
        clear_turn_movement_bonuses(entries[index])
        end_surprise(entries[index])
        upcoming = entries[combat["turn_index"]]
        if upcoming["turn_resources"]:
            total = upcoming["turn_resources"]["movement_total"]
            upcoming["turn_resources"] = {
                **CombatTurnResources(movement_total=total, movement_used=0).model_dump(),
                "movement_remaining": total,
            }
        build_turn_log_entry(combat)
        clock = [combat["round"],combat["turn_index"]]
        combat["zones"] = [z for z in combat["zones"] if clock < z["expires"]]
        for zone in combat["zones"]:
            zone["affected"] = []
        apply_zones(combat,upcoming)
        resolve_periodic(combat,upcoming,"start")
        if needs_death_save(upcoming):
            roll_death_save(combat, upcoming)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def ranged_threatens_attacker(grid: dict, enemy: dict, actor: dict) -> bool:
        origin, point = enemy["scene_state"], actor["scene_state"]
        return bool(
            enemy["entry_type"] != actor["entry_type"] and enemy["hp_current"] > 0 and origin
            and not combat_conditions(enemy).intersection({"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"})
            and "invisible" not in actor["condition_keys"]
            and combatant_distance(enemy, actor, grid["grid_size_ft"]) <= 5
            and clearly_sees_combatant(grid, enemy, actor)
        )

    # Расчёт базовой атаки на общем столе: проверка, результат броска и изменение боевого состояния.
    @router.post("/gm/tables/{table_id}/combat/attack")
    def shared_basic_attack(
        table_id: int, payload: CombatAttackRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage)
        resources = actor["turn_resources"]
        if payload.strikes is None:
            if payload.target_entry_id is None or payload.attack_index is None:
                raise HTTPException(status_code=422, detail="Выбери атаку и цель")
            strikes = [CombatAttackStrike(target_entry_id=payload.target_entry_id, attack_index=payload.attack_index)]
        elif payload.target_entry_id is not None or payload.attack_index is not None:
            raise HTTPException(status_code=422, detail="Передай одну атаку или серию")
        else:
            strikes = payload.strikes
        if len(strikes) > basic_attack_limit(actor):
            raise HTTPException(status_code=422, detail="У участника меньше атак за действие")

        sequence = []
        available = shared_maneuver_options(actor, combat["entries"])
        for strike in strikes:
            if (strike.attack_index is None) == (strike.maneuver is None):
                raise HTTPException(status_code=422, detail="Выбери оружие или манёвр")
            if strike.maneuver:
                if strike.maneuver not in available:
                    raise HTTPException(status_code=422, detail="Этот манёвр недоступен")
                target, distance, _ = shared_action_target(combat, actor, strike.target_entry_id, can_manage)
                if distance > 5 or combat_size_rank(target) > combat_size_rank(actor) + 1:
                    raise HTTPException(status_code=422, detail="Цель слишком далека или крупна")
                sequence.append({"maneuver": strike.maneuver, "target_id": target["entry_id"]})
            else:
                attack, target, cover, long_range = prepare_basic_strike(combat, actor, strike, can_manage)
                sequence.append({"attack": attack, "target_id": target["entry_id"], "cover": cover, "long_range": long_range})
        if actor["multiattack_same_kind"] and len({bool(item["attack"]["normal_range"]) for item in sequence}) > 1:
            raise HTTPException(status_code=422, detail="Выбери только рукопашные или только дальнобойные атаки")
        resources.update(action_available=False, flurry_ready=True)
        continue_attack_sequence(combat, actor, sequence, [])
        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def record_weapon_hit(combat: dict, actor: dict, item: dict, target: dict, roll: dict, smite_dice: int = 0,
                          damage_reduction: int = 0) -> dict:
        outcome = apply_basic_attack(combat, actor, item["attack"], target, item["cover"], roll=roll,
                                     smite_dice=smite_dice, damage_reduction=damage_reduction)
        if item.get("open_hand") and outcome["hit"] and target["hp_current"] > 0:
            outcome["open_hand"] = apply_open_hand(combat, actor, target, item["open_hand"])
        append_combat_log(
            combat, type="attack", event_type="attack", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=outcome["total"], damage=outcome["damage"],
            text=f"{actor['name']}: {outcome['attack_name']} — {'попадание' if outcome['hit'] else 'промах'}{reroll_text(outcome)}",
        )
        return outcome

    def apply_open_hand(combat: dict, actor: dict, target: dict, choice: dict) -> dict:
        effect = choice["effect"]
        if effect == "no_reactions":
            target["debuffs"].append({
                "id": uuid4().hex, "name": "Техника открытой ладони", "mechanic": "no_reactions",
                "source_entry_id": actor["entry_id"], "visibility": "public",
                "expires_after": [combat["round"] + 1, combat["turn_index"]],
            })
            return {"effect": effect}
        dc = 8 + actor["proficiency_bonus"] + actor["ki_wisdom_modifier"]
        result = roll_shared_save(target, "dex" if effect == "prone" else "str", dc)
        if not result["saved"]:
            if effect == "prone" and "prone" not in target["condition_keys"]:
                target["condition_keys"].append("prone")
            elif effect == "push":
                result["moved_ft"] = push_combatant_away(combat, actor, target, choice["push_ft"])
        return {"effect": effect, **result}

    def push_combatant_away(combat: dict, actor: dict, target: dict, distance: int) -> float:
        origin, position = actor["scene_state"], target["scene_state"]
        grid, moved = combat["scene_grid"], 0
        step = grid["grid_size_ft"]
        dx, dy = position["x"] - origin["x"], position["y"] - origin["y"]
        if not dx and not dy:
            return 0
        direction = (int(math.copysign(1, dx)), 0) if abs(dx) >= abs(dy) else (0, int(math.copysign(1, dy)))
        for _ in range(int(distance // step)):
            x, y = round(position["x"] + step * direction[0], 8), round(position["y"] + step * direction[1], 8)
            start = (round(position["x"] / step), round(position["y"] / step))
            end = (start[0] + direction[0], start[1] + direction[1])
            rise = level_change(grid, target, x, y)
            if (rise > 0 or not footprint_fits_map(grid, target, x, y)
                    or footprint_path_blocked(grid, target, position, x, y, [start, end])
                    or occupied_grid_landing(combat["entries"], target, x, y, step, rise)):
                break
            position = {**position, "x": x, "y": y, "z": target["scene_state"]["z"] + rise, "detected_by": []}
            previous = target["scene_state"]
            target["scene_state"] = position
            check_map_entry(combat, target, previous)
            moved += step
            if rise < 0 or target["hp_current"] <= 0:
                break
        if moved:
            if target["turn_resources"]:
                target["turn_resources"]["run_up_ft"] = 0
            if rise < 0:
                settle_drop(combat, target, -rise)
            sync_carried_lights(combat)
            for combatant in combat["entries"]:
                update_stealth_detection(combat, combatant)
        return moved

    MANEUVER_NAMES = {"grapple": "Захват", "shove_prone": "Сбить с ног", "shove_push": "Оттолкнуть"}

    def combat_size_rank(entry: dict) -> int:
        return ("tiny", "small", "medium", "large", "huge", "gargantuan").index(entry["size"])

    def grapple_from(target: dict, source_id: str) -> dict | None:
        return next((effect for effect in target["debuffs"] if isinstance(effect, dict)
                     and effect.get("mechanic") == "grapple" and effect.get("source_entry_id") == source_id), None)

    def prune_grapples(entries: list[dict], grid: dict) -> None:
        by_id = {entry["entry_id"]: entry for entry in entries}
        for row in entries:
            row.pop("_drag_slow", None)
        for target in entries:
            for effect in target["debuffs"][:]:
                if not isinstance(effect, dict) or effect.get("mechanic") != "grapple":
                    continue
                holder = by_id.get(effect.get("source_entry_id"))
                if (not holder or not can_act(holder) or not holder["scene_state"] or not target["scene_state"]
                        or combatant_distance(holder, target, grid.get("grid_size_ft") or 5) > 5):
                    target["debuffs"].remove(effect)
                elif effect.get("drag", True) and combat_size_rank(holder) - combat_size_rank(target) < 2:
                    holder["_drag_slow"] = True

    def held_by(combat: dict, holder: dict):
        return next((row for row in combat["entries"] if grapple_from(row, holder["entry_id"])), None)

    def drag_destination(target, origin, x, y):
        point = target["scene_state"]
        return {**point, "x": round(point["x"] + x - origin["x"], 8),
                "y": round(point["y"] + y - origin["y"], 8), "detected_by": []}

    def shared_maneuver_options(actor: dict, entries: list[dict]) -> list[str]:
        if actor["multiattack_same_kind"] or (actor["entry_type"] == "enemy" and basic_attack_limit(actor) > 1):
            return []
        can_grapple = actor["free_hand"] and not any(grapple_from(row, actor["entry_id"]) for row in entries)
        return ["shove_prone", "shove_push", *(["grapple"] if can_grapple else [])]

    def grapple_controls(entries: list[dict], viewer: dict | None, can_manage: bool, projection: dict | None) -> list[dict]:
        visible_ids = projection["visible_ids"] if projection else {entry["entry_id"] for entry in entries}
        by_id = {entry["entry_id"]: entry for entry in entries}

        def visible_name(entry: dict) -> str:
            visible = entry["entry_id"] in visible_ids
            named = (entry["entry_type"] != "enemy" or (entry["scene_state"] or {}).get("name_revealed"))
            return entry["name"] if can_manage or (visible and named) else "Существо"

        controls = []
        for target in entries:
            for effect in target["debuffs"]:
                if not isinstance(effect, dict) or effect.get("mechanic") != "grapple":
                    continue
                holder = by_id.get(effect.get("source_entry_id"))
                if holder and (can_manage or holder is viewer or target is viewer):
                    controls.append({"holder_id": holder["entry_id"], "target_id": target["entry_id"],
                                     "drag": effect.get("drag", True), "holder_name": visible_name(holder), "target_name": visible_name(target)})
        return controls

    def contest_skill_total(entry: dict, skill: str) -> int:
        disadvantage = "poisoned" in combat_conditions(entry)
        natural, _ = roll_d20(entry, "check", "disadvantage" if disadvantage else "normal")
        return natural + entry[f"{skill}_modifier"]

    def resolve_maneuver(combat: dict, actor: dict, target: dict, maneuver: str, skill: str | None) -> dict:
        total = contest_skill_total(actor, "athletics") if skill else None
        defense = contest_skill_total(target, skill) if skill else None
        success = skill is None or total > defense
        moved = 0
        if success and maneuver == "grapple":
            target["debuffs"].append({"mechanic": "grapple", "name": "Захват",
                                      "source_entry_id": actor["entry_id"], "visibility": "public"})
            clear_invalid_dodge(target)
        elif success and maneuver == "shove_prone":
            if "prone" not in target["condition_keys"]:
                target["condition_keys"].append("prone")
                clear_invalid_dodge(target)
        elif success:
            moved = push_combatant_away(combat, actor, target, 5)
            prune_grapples(combat["entries"], combat["scene_grid"])
        name = MANEUVER_NAMES[maneuver]
        append_combat_log(combat, type="check", event_type="check", actor_name=actor["name"], entry_id=actor["entry_id"],
                          target_entry_id=target["entry_id"], visibility="gm_only", roll_total=total,
                          text=f"{actor['name']}: {name} — {'успех' if success else 'неудача'}")
        return {"attack_name": name, "maneuver": maneuver, "success": success,
                "total": total, "defense_total": defense, "moved_ft": moved}

    def continue_attack_sequence(combat: dict, actor: dict, sequence: list[dict], outcomes: list[dict]) -> None:
        for index, item in enumerate(sequence):
            if actor["hp_current"] <= 0:
                break
            target = find_combat_entry(combat, entry_id=item["target_id"])
            distance = combatant_distance(actor, target, combat["scene_grid"]["grid_size_ft"])
            if maneuver := item.get("maneuver"):
                if distance > 5 or maneuver not in shared_maneuver_options(actor, combat["entries"]):
                    outcomes.append({"attack_name": MANEUVER_NAMES[maneuver], "skipped": True, "out_of_reach": distance > 5})
                elif not can_act(target):
                    outcomes.append(resolve_maneuver(combat, actor, target, maneuver, None))
                else:
                    combat["pending_defense"] = {"kind": "maneuver_contest", "actor_id": actor["entry_id"],
                                                  "target_id": target["entry_id"], "maneuver": maneuver,
                                                  "remaining": sequence[index + 1:], "outcomes": outcomes}
                    return
                continue
            attack = item["attack"]
            if distance > (attack["long_range"] if attack["normal_range"] else attack.get("reach", 5)):
                outcomes.append({"attack_name": attack["name"], "skipped": True, "out_of_reach": True})
                continue
            if target["hp_current"] <= 0 and not is_downed_member(target):
                outcomes.append({"attack_name": attack["name"], "skipped": True})
                continue
            disadvantage = ""
            if attack["normal_range"] and distance > attack["normal_range"]:
                disadvantage = "дальняя дистанция"
            elif attack["normal_range"] and any(ranged_threatens_attacker(combat["scene_grid"], enemy, actor) for enemy in combat["entries"]):
                disadvantage = "противник в 5 фт."
            roll = roll_attack_hit(combat, actor, attack, target, item["cover"], disadvantage)
            remaining = sequence[index + 1:]
            if queue_defense(combat, actor, target, roll, item=item, remaining=remaining, outcomes=outcomes):
                return
            if queue_attack_reduction(combat, actor, target, roll, item, remaining, outcomes):
                return
            if offer_smite(combat, actor, item, roll, remaining, outcomes):
                return
            outcome = record_weapon_hit(combat, actor, item, target, roll)
            outcomes.append(outcome)
            if queue_damage_reactions(combat, actor, [(target, outcome["damage"])], remaining=remaining, outcomes=outcomes):
                return
        combat["last_shared_attack"] = {**outcomes[0], "actor_id": actor["entry_id"]}
        if len(outcomes) > 1:
            combat["last_shared_attack"]["strikes"] = outcomes

    def offer_smite(combat: dict, actor: dict, item: dict, roll: dict, remaining: list, outcomes: list) -> bool:
        attack = item["attack"]
        if not (roll["hit"] and actor["divine_smite"] and not attack["normal_range"] and not attack.get("unarmed")
                and any(slot["remaining"] > 0 for slot in actor["spell_slots"])):
            return False
        combat["pending_smite"] = {"actor_id": actor["entry_id"], "item": item, "roll": roll,
                                   "remaining": remaining, "outcomes": outcomes}
        return True

    def queue_defense(combat: dict, actor: dict, target: dict, roll: dict | None, *,
                      projectile_tag: str = "", **context: Any) -> bool:
        if ((roll is not None and not roll["hit"]) or target["hp_current"] <= 0 or not target["turn_resources"]
                or not target["turn_resources"].get("reaction_available", True)
                or combat_conditions(target) & {"surprised", "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
                or reactions_blocked(target)):
            return False
        for row in target["spells"]:
            normalized = normalize_basic_spell(row)
            if not normalized:
                continue
            spell, _ = normalized
            matches_trigger = spell.blocks_projectile_tag == projectile_tag if projectile_tag else bool(spell.ac_bonus)
            if spell.cost == "reaction" and spell.mode == "effect" and matches_trigger and spell.level:
                mode = reaction_mode(target, reaction_spell_key(spell))
                if mode == "auto" and roll and spell.ac_bonus:
                    natural = min(roll["rolls"]) if roll["roll_mode"] == "disadvantage" else max(roll["rolls"])
                    if attack_hits(target, roll["total"] - spell.ac_bonus, natural, roll["cover_bonus"]):
                        continue
                if mode != "off" and slot_options(target,spell):
                    combat["pending_defense"] = {"actor_id": actor["entry_id"], "target_id": target["entry_id"],
                                                 "spell": spell.model_dump(), "roll": roll, **context}
                    return True
        return False

    def queue_attack_reduction(combat: dict, actor: dict, target: dict, roll: dict, item: dict,
                               remaining: list, outcomes: list) -> bool:
        if (not roll["hit"] or not item["attack"]["normal_range"] or not can_act(target)
                or not target["turn_resources"] or not target["turn_resources"].get("reaction_available", True)
                or "surprised" in combat_conditions(target) or reactions_blocked(target)):
            return False
        rule = next((row for row in target["class_actions"] if row.get("effect") == "reduce_attack_damage"
                     and reaction_mode(target,"class:"+row["id"]) != "off" and row.get("attack_kind") == "ranged_weapon" and row.get("reduction_dice")), None)
        if not rule:
            return False
        combat["pending_defense"] = {"kind": "attack_reduction", "actor_id": actor["entry_id"],
                                     "target_id": target["entry_id"], "roll": roll, "item": item,
                                     "remaining": remaining, "outcomes": outcomes, "rule": rule}
        return True

    def queue_damage_reactions(combat: dict, source: dict, targets: list[tuple], **context: Any) -> bool:
        if source["hp_current"] <= 0 or not source["scene_state"]:
            return False
        for index, (target, damage) in enumerate(targets):
            if (not damage or target is source or target["hp_current"] <= 0 or not target["scene_state"]
                    or not target["turn_resources"] or not target["turn_resources"].get("reaction_available", True)
                    or reactions_blocked(target)
                    or combat_conditions(target) & {"surprised", "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
                    or not clearly_sees_combatant(combat["scene_grid"], target, source)
                    or not (line := direct_line(combat["scene_grid"], target, source))):
                continue
            distance = line[0]
            rule = next((row for row in target["class_actions"] if row.get("effect") == "damage_reaction"
                         and reaction_mode(target,"class:"+row["id"]) != "off" and row["remaining"] > 0 and distance <= row["range_ft"] and normalize_damage_dice(row["damage_dice"])), None)
            if rule:
                combat["pending_defense"] = {"kind": "damage_reaction", "actor_id": source["entry_id"], "target_id": target["entry_id"],
                                             "rule_id": rule["id"], "name": rule["name"],
                                             "other_targets": [(row["entry_id"], amount) for row, amount in targets[index+1:]], **context}
                return True
        return False

    def resolve_damage_reaction(combat: dict, pending: dict, source: dict, target: dict, accepted: bool) -> None:
        if accepted:
            rule = next(row for row in target["class_actions"] if row["id"] == pending["rule_id"])
            rule["remaining"] -= 1
            target["turn_resources"]["reaction_available"] = False
            line = direct_line(combat["scene_grid"], target, source)
            if not line:
                raise HTTPException(status_code=422, detail="Цель за полным укрытием")
            save = roll_shared_save(source, rule["save_ability"], rule["save_dc"], line[1])
            damage = roll_attack_damage(normalize_damage_dice(rule["damage_dice"]), False)
            if save["saved"]:
                damage //= 2
            damage = apply_shared_damage(combat, source, damage, rule["damage_type"].lower())
            append_combat_log(combat, type="reaction", event_type="reaction", actor_name=target["name"],
                              entry_id=target["entry_id"], target_entry_id=source["entry_id"], visibility="gm_only",
                              roll_total=save["total"], damage=damage,
                              text=f"{target['name']}: {rule['name']} — урон {damage}, спасбросок {save['total']} / {save['dc']}")
        combat["pending_defense"] = None
        if "remaining" in pending:
            continue_attack_sequence(combat, source, pending["remaining"], pending["outcomes"])
        elif pending.get("opportunity"):
            advance_movement_reaction(combat, combat["movement_reaction"], target)
        else:
            others = [(find_combat_entry(combat, entry_id=entry_id), amount) for entry_id, amount in pending["other_targets"]]
            queue_damage_reactions(combat, source, others)

    def finish_weapon_with_reaction(combat: dict, actor: dict, item: dict, target: dict, roll: dict,
                                    remaining: list, outcomes: list, smite_dice: int = 0, damage_reduction: int = 0) -> None:
        outcome = record_weapon_hit(combat, actor, item, target, roll, smite_dice, damage_reduction)
        outcomes = [*outcomes, outcome]
        if not queue_damage_reactions(combat, actor, [(target, outcome["damage"])], remaining=remaining, outcomes=outcomes):
            continue_attack_sequence(combat, actor, remaining, outcomes)

    def projectile_return_targets(combat: dict, monk: dict, long_range: int) -> list[dict]:
        targets = []
        for candidate in combat["entries"]:
            try:
                _, distance, _ = shared_action_target(combat, monk, candidate["entry_id"], monk["entry_type"] == "enemy")
            except HTTPException as error:
                if error.status_code != 422:
                    raise
                continue
            if distance <= long_range:
                name = candidate["name"]
                if monk["entry_type"] != "enemy" and candidate["entry_type"] == "enemy" and not candidate["scene_state"].get("name_revealed"):
                    name = "Противник"
                targets.append({"id": candidate["entry_id"], "name": name, "distance": distance})
        return targets

    def resume_caught_projectile(combat: dict, pending: dict, actor: dict, target: dict) -> None:
        combat["pending_defense"] = None
        if not queue_damage_reactions(combat, actor, [(target, pending["outcomes"][-1]["damage"])],
                                      remaining=pending["remaining"], outcomes=pending["outcomes"]):
            continue_attack_sequence(combat, actor, pending["remaining"], pending["outcomes"])

    def finish_projectile_return(combat: dict, original: dict, monk: dict, target: dict, attack: dict, roll: dict) -> None:
        item = {"attack": attack, "cover": roll["cover_bonus"]}
        outcome = record_weapon_hit(combat, monk, item, target, roll)
        original["outcomes"][-1]["projectile_return"] = outcome
        actor = find_combat_entry(combat, entry_id=original["actor_id"])
        resume_caught_projectile(combat, original, actor, monk)

    def public_defense_choice(combat: dict, table: PartyTable, user_id: int, can_manage: bool) -> dict | None:
        pending = combat.get("pending_defense")
        if not pending:
            return None
        target = find_combat_entry(combat, entry_id=pending["target_id"])
        if not target or not (can_manage or user_controls_combatant(table, user_id, target)):
            return {"waiting": True}
        if pending.get("kind") == "maneuver_contest":
            return {"kind": "maneuver_contest", "name": MANEUVER_NAMES[pending["maneuver"]],
                    "target_name": target["name"]}
        if pending.get("kind") == "damage_reaction":
            return {"kind": "damage_reaction", "name": pending["name"], "target_name": target["name"]}
        if pending.get("kind") == "attack_reduction":
            return {"kind": "attack_reduction", "name": pending["rule"]["name"], "target_name": target["name"]}
        if pending.get("kind") == "projectile_return":
            return {"kind": "projectile_return", "name": pending["item"]["attack"]["name"],
                    "targets": projectile_return_targets(combat, target, pending["rule"]["return_long_range"])}
        spell = pending["spell"]
        slots = reaction_slots(target,CombatSimpleSpell.model_validate(spell),pending.get("reserve"))
        if pending.get("kind")=="counter":
            return {"kind":"counter","answering":bool(pending.get("parent")),"name":spell["name"],"target_name":target["name"],"slots":slots}
        return {"slots":slots,"name": spell["name"], "target_name": target["name"], "ac_bonus": spell["ac_bonus"], "level": spell["level"],
                "incoming_spell": pending["casting"]["name"] if "projectiles" in pending else None}

    def reaction_slots(entry, spell, reserve):
        slots = slot_options(entry, spell)
        if reserve and entry["entry_id"] == reserve["actor"]:
            for slot in slots:
                if slot["level"] == reserve["level"]:
                    slot["remaining"] -= 1
        return [slot for slot in slots if slot["remaining"] > 0]

    def spend_reaction_spell(combat,target,pending,level):
        spell = CombatSimpleSpell.model_validate(pending["spell"])
        slots = reaction_slots(target,spell,pending.get("reserve"))
        if level and not any(slot["level"] == level for slot in slots):
            raise HTTPException(status_code=422,detail="Ячейка занята или недоступна")
        if not slots or not target["turn_resources"]["reaction_available"] or reactions_blocked(target):
            raise HTTPException(status_code=422,detail="Реакция недоступна")
        spell,_ = cast_variant(target,(spell,None),level or slots[0]["level"])
        find_spell_slot(target,spell.level)["remaining"]-=1
        target["turn_resources"]["reaction_available"]=False
        return spell

    def magic_check(table,actor,spell,level):
        if level<=spell.level:
            return True,"автоматически"
        mode = "disadvantage" if "poisoned" in combat_conditions(actor) else "normal"
        natural,dice = roll_d20(actor,"check",mode)
        total = natural + check_modifier(table,actor,spell.casting_stat,None)
        return total>=10+level,f"{total} против Сл {10+level}{reroll_text(dice)}"

    def offer_counter(combat,actor,spell,payload,manage,decided,parent=None):
        reserve = parent["reserve"] if parent else dict(actor=actor["entry_id"],level=spell.level)
        grid = combat["scene_grid"]
        if not actor["scene_state"]:
            return False
        for reactor in combat["entries"]:
            if (reactor["entry_type"]==actor["entry_type"] or reactor["entry_id"] in decided
                    or not reactor["scene_state"] or reactor["hp_current"]<=0 or not reactor["turn_resources"]
                    or not reactor["turn_resources"]["reaction_available"] or reactions_blocked(reactor)
                    or combat_conditions(reactor) & {"surprised","incapacitated","unconscious","paralyzed","stunned","petrified","dead"}
                    or (reactor["entry_type"]=="member" and not actor["scene_state"].get("visible_to_players"))):
                continue
            for raw in reactor["spells"]:
                if raw.get("mode")!="counter":
                    continue
                selected = normalize_basic_spell(raw)
                if not selected or reaction_mode(reactor,reaction_spell_key(selected[0])) == "off" or not reaction_slots(reactor,selected[0],reserve):
                    continue
                line = direct_line(grid,reactor,actor)
                if not line or line[0]>min(60,selected[0].range_ft) or not clearly_sees_combatant(grid,reactor,actor):
                    continue
                combat["pending_defense"] = dict(kind="counter",actor_id=actor["entry_id"],target_id=reactor["entry_id"],
                    casting=spell.model_dump(),spell=selected[0].model_dump(),request=payload.model_dump(mode="json"),
                    parent=parent,reserve=reserve,manage=manage,decided=[*decided,reactor["entry_id"]])
                return True
        return False

    def dispel_target(table,combat,actor,spell,target):
        previous = active_hp_max_bonus(target)
        results = {}
        for bucket in ("buffs","debuffs"):
            keep = []
            for effect in target[bucket]:
                if not isinstance(effect,dict) or "magic_level" not in effect or not effect.get("cast_id"):
                    keep.append(effect)
                    continue
                key = effect["cast_id"]
                if key not in results:
                    success,detail = magic_check(table,actor,spell,effect["magic_level"])
                    results[key] = success
                    map_action_event(combat,actor,f"{spell.name} · {detail} · " + ("снято" if success else "сохранилось"))
                if not results[key]:
                    keep.append(effect)
            target[bucket] = keep
        reconcile_hp_max_bonus(combat,target,previous)
        clear_finished_concentration(combat)
        spend_shared_spell(actor,spell)
        combat["last_shared_attack"] = dict(actor_id=actor["entry_id"],attack_name=spell.name,dispelled=sum(results.values()))

    def resolve_counter_chain(table, combat, frame, target, decision):
        request = CombatCastRequest.model_validate(frame["request"])
        if decision.use_reaction:
            counter = spend_reaction_spell(combat,target,frame,decision.slot_level)
            frame["accepted"] = counter.model_dump()
            frame.setdefault("reserve",dict(actor=frame["actor_id"],level=frame["casting"]["level"]))
            if offer_counter(combat,target,counter,request,frame["manage"],[],frame):
                return

        # Resolve newest reaction first. A cancelled reaction stays paid.
        cancelled = False
        while True:
            actor = find_combat_entry(combat,entry_id=frame["actor_id"])
            casting = CombatSimpleSpell.model_validate(frame["casting"])
            stopped = False
            if frame.get("accepted") and not cancelled:
                reactor = find_combat_entry(combat,entry_id=frame["target_id"])
                counter = CombatSimpleSpell.model_validate(frame["accepted"])
                stopped, detail = magic_check(table,reactor,counter,casting.level)
                map_action_event(combat,reactor,f"{counter.name} · {detail} · " + ("прервано" if stopped else "не удалось"))
            parent = frame.get("parent")
            if not parent:
                if stopped:
                    spend_shared_spell(actor,casting)
                    combat["last_shared_attack"] = dict(actor_id=actor["entry_id"],attack_name=casting.name,countered=True)
                else:
                    resolve_cast(table,combat,actor,request,frame["manage"],frame["decided"])
                return
            if not stopped and offer_counter(combat,actor,casting,request,frame["manage"],frame["decided"],parent):
                return
            frame, cancelled = parent, stopped

    @router.post("/gm/tables/{table_id}/combat/defense")
    def resolve_defense(
        table_id: int, payload: CombatDefenseDecision,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision,
                                        allow_pending_defense=True, allow_pending_reaction=True, preserve_flurry=True)
        pending = combat["pending_defense"]
        if not pending:
            raise HTTPException(status_code=409, detail="Защитная реакция уже закрыта")
        actor = find_combat_entry(combat, entry_id=pending["actor_id"])
        target = find_combat_entry(combat, entry_id=pending["target_id"])
        if not (can_manage or user_controls_combatant(table, current_user.id, target)):
            raise HTTPException(status_code=403, detail="Этим участником управляет другой пользователь")
        apply_defense_decision(table,combat,pending,actor,target,payload)
        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=can_manage)

    def settle_reactions(table, combat):
        # A counterspell or a second attack can immediately offer another reaction.
        while pending := combat.get("pending_defense"):
            kind = pending.get("kind")
            if kind in ("maneuver_contest", "projectile_return"):
                return
            target = find_combat_entry(combat,entry_id=pending["target_id"])
            actor = find_combat_entry(combat,entry_id=pending["actor_id"])
            level = None
            if kind in ("attack_reduction","damage_reaction"):
                key = "class:" + (pending["rule"]["id"] if kind == "attack_reduction" else pending["rule_id"])
            elif "spell" in pending:
                spell = CombatSimpleSpell.model_validate(pending["spell"])
                key = reaction_spell_key(spell)
                slots = reaction_slots(target,spell,pending.get("reserve"))
                if not slots:
                    return
                level = min(slot["level"] for slot in slots)
            else:
                return
            if reaction_mode(target,key) != "auto":
                return
            decision = CombatDefenseDecision(expected_revision=combat["revision"], use_reaction=True, slot_level=level)
            apply_defense_decision(table,combat,pending,actor,target,decision)
            if combat.get("pending_defense") is pending:
                raise HTTPException(status_code=409,detail="Реакция не завершена")

    def apply_defense_decision(table,combat,pending,actor,target,payload):
        if pending.get("kind")=="counter":
            combat["pending_defense"]=None
            resolve_counter_chain(table,combat,pending,target,payload)
            flag_modified(table,"settings")
            return
        if pending.get("kind") == "maneuver_contest":
            if not payload.contest_skill or payload.target_entry_id:
                raise HTTPException(status_code=422, detail="Выбери Атлетику или Акробатику")
            outcome = resolve_maneuver(combat, actor, target, pending["maneuver"], payload.contest_skill)
            combat["pending_defense"] = None
            continue_attack_sequence(combat, actor, pending["remaining"], [*pending["outcomes"], outcome])
            return
        if payload.contest_skill:
            raise HTTPException(status_code=422, detail="Для этой реакции навык не выбирается")
        if pending.get("kind") == "damage_reaction":
            resolve_damage_reaction(combat, pending, actor, target, payload.use_reaction)
            return
        if pending.get("kind") != "projectile_return" and payload.target_entry_id is not None:
            raise HTTPException(status_code=422, detail="Эта реакция не принимает цель")
        if pending.get("kind") == "projectile_return":
            if payload.use_reaction != bool(payload.target_entry_id):
                raise HTTPException(status_code=422, detail="Выбери цель броска или пропусти его")
            if payload.use_reaction:
                rule = pending["rule"]
                recipient, distance, cover = shared_action_target(combat, target, payload.target_entry_id, target["entry_type"] == "enemy")
                if distance > rule["return_long_range"]:
                    raise HTTPException(status_code=422, detail="Цель за пределами дальности")
                pool = class_action_pool(target["class_actions"], {"resource_id": rule["return_resource_id"]})
                if pool.get("remaining", 0) <= 0:
                    raise HTTPException(status_code=409, detail="Недостаточно Ки")
                pool["remaining"] -= 1
                modifier = rule["return_modifier"]
                attack = {**pending["item"]["attack"], "name": "Ответный бросок", "on_hit_save": None,
                          "bonus": modifier + target["proficiency_bonus"],
                          "dice": (1, rule["return_damage_sides"], modifier),
                          "normal_range": rule["return_normal_range"], "long_range": rule["return_long_range"]}
                disadvantage = ("дальняя дистанция" if distance > attack["normal_range"] else
                                "противник в 5 фт." if any(ranged_threatens_attacker(combat["scene_grid"], enemy, target)
                                                         for enemy in combat["entries"]) else "")
                roll = roll_attack_hit(combat, target, attack, recipient, cover, disadvantage)
                if not queue_defense(combat, target, recipient, roll, return_attack=attack, original_attack=pending):
                    finish_projectile_return(combat, pending, target, recipient, attack, roll)
            else:
                resume_caught_projectile(combat, pending, actor, target)
            return
        if pending.get("kind") == "attack_reduction":
            rule = pending["rule"]
            reduction = 0
            can_catch = False
            if payload.use_reaction:
                target["turn_resources"]["reaction_available"] = False
                reduction = roll_attack_damage(rule["reduction_dice"], False)
                can_catch = rule.get("catch_projectile") and pending["item"]["attack"].get("catchable_projectile")
                append_combat_log(combat, type="reaction", event_type="reaction", actor_name=target["name"],
                                  entry_id=target["entry_id"], target_entry_id=actor["entry_id"], visibility="gm_only",
                                  text=f"{target['name']}: {rule['name']} — снижение до {reduction}")
            outcome = record_weapon_hit(combat, actor, pending["item"], target, pending["roll"], damage_reduction=reduction)
            pending["outcomes"].append(outcome)
            pool = class_action_pool(target["class_actions"], {"resource_id": rule.get("return_resource_id")})
            if can_catch and outcome.get("attack_damage_negated"):
                outcome["projectile_caught"] = True
                if can_act(target) and pool.get("remaining", 0) > 0 and projectile_return_targets(combat, target, rule["return_long_range"]):
                    combat["pending_defense"] = {**pending, "kind": "projectile_return"}
                else:
                    resume_caught_projectile(combat, pending, actor, target)
            else:
                resume_caught_projectile(combat, pending, actor, target)
            return
        roll = dict(pending["roll"]) if pending["roll"] is not None else None
        if payload.use_reaction:
            spell = spend_reaction_spell(combat,target,pending,payload.slot_level)
            index = combat["entries"].index(target)
            expires = [combat["round"] + int(index <= combat["turn_index"]), index]
            apply_shared_effect(combat, target, target, spell, expires_at=expires)
            if roll is not None:
                natural = min(roll["rolls"]) if roll["roll_mode"] == "disadvantage" else max(roll["rolls"])
                roll["hit"] = attack_hits(target, roll["total"], natural, roll["cover_bonus"])
                roll["critical"] = roll["hit"] and roll["critical"]
            append_combat_log(combat, type="reaction", event_type="reaction", actor_name=target["name"],
                              entry_id=target["entry_id"], visibility="gm_only", text=f"{target['name']}: {spell.name}")
        combat["pending_defense"] = None
        if "return_attack" in pending:
            finish_projectile_return(combat, pending["original_attack"], actor, target, pending["return_attack"], roll)
        elif "projectiles" in pending:
            casting = CombatSimpleSpell.model_validate(pending["casting"])
            continue_projectiles(combat, actor, casting, pending["projectiles"], pending["decided"])
        elif "casting" in pending:
            casting = CombatSimpleSpell.model_validate(pending["casting"])
            outcome = apply_basic_attack(combat, actor, pending["attack"], target, weapon_attack=False, roll=roll)
            finish_shared_cast(combat, actor, casting, [(target, 0, 0)], target, outcome)
        elif "opportunity" in pending:
            if not finish_opportunity_attack(combat, actor, target, pending["attack"], roll):
                advance_movement_reaction(combat, combat["movement_reaction"], target)
        else:
            item, remaining, outcomes = pending["item"], pending["remaining"], pending["outcomes"]
            if (not queue_attack_reduction(combat, actor, target, roll, item, remaining, outcomes)
                    and not offer_smite(combat, actor, item, roll, remaining, outcomes)):
                finish_weapon_with_reaction(combat, actor, item, target, roll, remaining, outcomes)

    def public_smite_choice(combat: dict, viewer: dict | None, can_manage: bool) -> dict | None:
        pending = combat.get("pending_smite")
        if not pending:
            return None
        if not can_manage and (not viewer or viewer["entry_id"] != pending["actor_id"]):
            return {"waiting": True}
        actor = find_combat_entry(combat, entry_id=pending["actor_id"])
        return {"name": pending["roll"]["attack_name"], "total": pending["roll"]["total"],
                "critical": pending["roll"]["critical"], "slots": [
                    {"level": slot["level"], "remaining": slot["remaining"]}
                    for slot in actor["spell_slots"] if slot["remaining"] > 0
                ]}

    @router.post("/gm/tables/{table_id}/combat/smite")
    def resolve_divine_smite(
        table_id: int, payload: CombatSmiteRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, allow_pending_smite=True, preserve_flurry=True)
        pending = combat["pending_smite"]
        if not pending:
            raise HTTPException(status_code=422, detail="Нет попадания для разрешения кары")
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        if actor["entry_id"] != pending["actor_id"]:
            raise HTTPException(status_code=409, detail="Ход участника изменился")
        target = find_combat_entry(combat, entry_id=pending["item"]["target_id"])
        dice = 0
        if payload.slot_level is not None:
            slot = find_spell_slot(actor, payload.slot_level)
            if not slot or slot["remaining"] <= 0:
                raise HTTPException(status_code=422, detail="Нет ячеек нужного круга")
            slot["remaining"] -= 1
            dice = min(5, 1 + payload.slot_level) + (target["creature_type"] in {"undead", "fiend", "нежить", "исчадие"})
        combat["pending_smite"] = None
        finish_weapon_with_reaction(combat, actor, pending["item"], target, pending["roll"],
                                    pending["remaining"], pending["outcomes"], dice)
        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    # Определяем действующего участника и разрешение выполнить действие в общем бою, а не только выбранную карточку.
    def shared_action_actor(combat: dict, table: PartyTable, current_user: User, can_manage: bool, *,
                            cost: str | None = "action", allow_turned: bool = False) -> dict:
        grid = combat["scene_grid"] or {}
        entries, index = combat["entries"], combat["turn_index"]
        if not combat["active"] or not grid.get("opportunity_attacks") or index >= len(entries):
            raise HTTPException(status_code=422, detail="Нет активного общего боя")
        actor = entries[index]
        if not (can_manage or user_controls_combatant(table, current_user.id, actor)):
            raise HTTPException(status_code=403, detail="Сейчас ход другого участника")
        resources = actor["turn_resources"]
        if not allow_turned and any(isinstance(effect, dict) and effect.get("mechanic") == "turned" for effect in actor["debuffs"]):
            raise HTTPException(status_code=422, detail="Изгнанное существо может только пытаться уйти от источника")
        if "surprised" in actor["condition_keys"]:
            raise HTTPException(status_code=422, detail="Участник застигнут врасплох до конца первого хода")
        if actor["hp_current"] <= 0 or not resources or (cost and not resources.get(f"{cost}_available")) or combat_conditions(actor).intersection(
            {"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
        ):
            raise HTTPException(status_code=422, detail="Бонусное действие недоступно" if cost == "bonus_action" else "Основное действие недоступно")
        return actor

    def prepare_basic_strike(combat: dict, actor: dict, strike: CombatAttackStrike, can_manage: bool) -> tuple:
        target, distance, cover_bonus = shared_action_target(combat, actor, strike.target_entry_id, can_manage)
        attack = normalize_basic_attack(actor["attacks"][strike.attack_index]) if strike.attack_index < len(actor["attacks"]) else None
        if not attack:
            raise HTTPException(status_code=422, detail="Эта атака пока недоступна в общем бою")
        if attack["normal_range"]:
            if distance > attack["long_range"]:
                raise HTTPException(status_code=422, detail="Цель за пределами дальности")
        elif distance > attack["reach"]:
            raise HTTPException(status_code=422, detail="Цель вне досягаемости")
        return attack, target, cover_bonus, bool(attack["normal_range"] and distance > attack["normal_range"])

    # Проверка доступной цели в серверном состоянии. Показ цели в UI не является разрешением на действие.
    def shared_action_target(combat: dict, actor: dict, target_id: str, can_manage: bool, *, allow_self: bool = False, healing: bool = False) -> tuple:
        grid = combat["scene_grid"]
        target = find_combat_entry(combat, entry_id=target_id)
        origin, point = actor["scene_state"], target["scene_state"] if target else None
        if allow_self and target is actor and origin:
            return actor, 0, 0
        if not origin or not point or target is actor or (target["hp_current"] <= 0 and not healing and not is_downed_member(target)) or point.get("hidden") or "invisible" in target["condition_keys"] or (
            not can_manage and not point.get("visible_to_players")
        ) or not clearly_sees_combatant(grid, actor, target):
            raise HTTPException(status_code=422, detail="Цель недоступна")
        line = direct_line(grid, actor, target)
        if not line:
            raise HTTPException(status_code=422, detail="Цель за полным укрытием")
        return target, *line

    @router.post("/gm/tables/{table_id}/combat/cast")
    def cast_shared_spell(
        table_id: int, payload: CombatCastRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        resolve_cast(table,combat,actor,payload,can_manage,[])
        flag_modified(table,"settings")
        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=can_manage)

    def resolve_cast(table,combat,actor,payload,can_manage,decided):
        selected = normalize_basic_spell(actor["spells"][payload.spell_index]) if payload.spell_index < len(actor["spells"]) else None
        if not selected:
            raise HTTPException(status_code=422, detail="Это заклинание пока недоступно в общем бою")
        spell, dice = cast_variant(actor,selected,payload.slot_level)
        if not spell_action_available(actor["turn_resources"], spell):
            raise HTTPException(status_code=422, detail="Проверь действие и ограничение на бонусное заклинание в этом ходу")
        if spell.area:
            if payload.target_entry_id or payload.target_entry_ids or payload.ground_cell is not None:
                raise HTTPException(status_code=422,detail="Выбери область на карте")
            feature = area_spell_feature(actor,spell)
            damage_area_targets(combat,actor,feature,payload.area_aim)
            if offer_counter(combat,actor,spell,payload,can_manage,decided):
                return
            apply_area_damage(combat,actor,feature,payload.area_aim)
            spend_shared_spell(actor,spell)
            return
        if payload.area_aim is not None:
            raise HTTPException(status_code=422,detail="Это заклинание не использует направление")
        if spell.ground_square_ft:
            if payload.target_entry_id or payload.target_entry_ids:
                raise HTTPException(status_code=422, detail="Выбери клетку области")
            ground_area_targets(combat,actor,spell,payload.ground_cell)
            if offer_counter(combat,actor,spell,payload,can_manage,decided):
                return
            cast_ground_condition(combat, actor, spell, payload.ground_cell)
            return
        if payload.ground_cell is not None:
            raise HTTPException(status_code=422, detail="Это заклинание требует цель")
        if payload.target_entry_id and payload.target_entry_ids:
            raise HTTPException(status_code=422, detail="Выбери цели одним способом")
        ids = payload.target_entry_ids or ([payload.target_entry_id] if payload.target_entry_id else [])
        multi_save = spell.mode=="save" and spell.save_condition and not dice and spell.target_limit>1
        limit = spell.target_limit if spell.mode == "roll_buff" or spell.hp_max_bonus or multi_save else 1
        if spell.mode == "projectiles":
            if len(ids) != spell.target_limit:
                raise HTTPException(status_code=422, detail=f"Назначь цель каждому из {spell.target_limit} снарядов")
        elif not ids or len(ids) > limit or len(ids) != len(set(ids)):
            raise HTTPException(status_code=422, detail=f"Выбери от 1 до {limit} разных целей")
        healing = spell.mode == "heal"
        candidates = [
            (*shared_healing_target(combat, actor, target_id, can_manage), 0) if healing else
            shared_action_target(combat, actor, target_id, can_manage, allow_self=spell.mode in {"effect", "roll_buff", "projectiles","dispel"},
                                 healing=bool(spell.hp_max_bonus))
            for target_id in ids
        ]
        if spell.target_creature_types and any(not creature_type_matches(recipient, spell.target_creature_types)
                                                for recipient, _, _ in candidates):
            raise HTTPException(status_code=422, detail="Это заклинание не действует на тип выбранного существа")
        if spell.hp_max_bonus and any(is_dead_for_healing(recipient) for recipient, _, _ in candidates):
            raise HTTPException(status_code=422, detail="Эффект недоступен для погибшей цели")
        if any(distance > spell.range_ft for _, distance, _ in candidates):
            raise HTTPException(status_code=422, detail="Цель за пределами дальности заклинания")
        if spell.target_spacing_ft and any(
                combatant_distance(a,b,combat["scene_grid"]["grid_size_ft"])>spell.target_spacing_ft
                for i,(a,_,_) in enumerate(candidates) for b,_,_ in candidates[i+1:]):
            raise HTTPException(status_code=422,detail=f"Между целями должно быть не больше {spell.target_spacing_ft} фт.")
        target, _, cover_bonus = candidates[0]
        if spell.melee_hit_rider and target is not actor:
            raise HTTPException(status_code=422, detail="Эта способность применяется на себя")
        if spell.mode == "effect" and spell.effect_allies_only and target["entry_type"] != actor["entry_type"]:
            raise HTTPException(status_code=422, detail="Эффект можно применить только на себя или союзника")
        slot = find_spell_slot(actor, spell.level)
        if spell.level and (not slot or slot["remaining"] <= 0):
            raise HTTPException(status_code=422, detail="Нет ячеек нужного круга")
        if offer_counter(combat,actor,spell,payload,can_manage,decided):
            return
        if spell.mode=="dispel":
            dispel_target(table,combat,actor,spell,target)
            return
        if spell.concentration:
            end_shared_concentration(combat, actor)
        if spell.mode == "projectiles":
            spend_shared_spell(actor, spell)
            continue_projectiles(combat, actor, spell, ids, [])
            return
        if multi_save:
            saves = [(row,roll_shared_save(row,spell.save_ability,spell.save_dc,cover)) for row,_,cover in candidates]
            candidates = [(row,0,0) for row,result in saves if not result["saved"]]
            outcome = {"attack_name":spell.name,"total":0,"damage":0,"saved":not candidates,
                       "affected_count":len(candidates),"target_saves":[{"target_id":row["entry_id"],**r} for row,r in saves]}
        elif healing:
            count, sides, modifier = dice
            bonus = 2 + spell.level if actor["life_domain"] and spell.level else 0
            rolled = max(0, sum(random.randint(1, sides) for _ in range(count)) + modifier + bonus)
            healed, raised = heal_shared_target(target, rolled)
            outcome = {"attack_name": spell.name, "total": rolled, "damage": 0, "healing": healed, "raised": raised}
        elif spell.mode in {"effect", "mark", "roll_buff"}:
            outcome = {"attack_name": spell.name, "total": 0, "damage": 0}
            if spell.mode == "roll_buff" and spell.save_ability:
                saves = [(recipient, roll_shared_save(recipient, spell.save_ability, spell.save_dc))
                         for recipient, _, _ in candidates]
                outcome["target_saves"] = [{"target_id": recipient["entry_id"], **result} for recipient, result in saves]
                candidates = [(recipient, 0, 0) for recipient, result in saves if not result["saved"]]
            if spell.mode == "roll_buff":
                outcome["affected_count"] = len(candidates)
        elif spell.mode == "attack":
            grid = combat["scene_grid"]
            close = spell.attack_kind == "ranged" and any(ranged_threatens_attacker(grid, enemy, actor) for enemy in combat["entries"])
            attack = {"name": spell.name, "bonus": spell.attack_bonus, "dice": dice, "damage_type": spell.damage_type.lower()}
            roll = roll_attack_hit(combat, actor, attack, target, cover_bonus, "противник в 5 фт." if close else "")
            if queue_defense(combat, actor, target, roll, casting=spell.model_dump(), attack=attack):
                return
            outcome = apply_basic_attack(combat, actor, attack, target, weapon_attack=False, roll=roll)
        else:
            save_result = roll_shared_save(target, spell.save_ability, spell.save_dc, cover_bonus)
            saved = save_result["saved"]
            damage = 0
            if dice and (not saved or spell.half_on_save):
                count, sides, bonus = dice
                damage = max(0, sum(random.randint(1, sides) for _ in range(count)) + bonus)
                if saved:
                    damage //= 2
            outcome = {"attack_name": spell.name, **save_result,
                       "damage": apply_shared_damage(combat, target, damage, spell.damage_type.lower())}
        finish_shared_cast(combat, actor, spell, candidates, target, outcome)
        return

    def terrain_cells(combat: dict, elevation: float) -> set[tuple]:
        return {tuple(cell) for entry in combat["entries"] for effect in entry["buffs"]
                if isinstance(effect, dict) and effect.get("mechanic") == "difficult_ground"
                and effect["z"] == elevation for cell in effect["cells"]}

    def visible_spell_terrain(combat: dict, viewer: dict | None, can_manage: bool) -> list:
        grid = combat.get("scene_grid")
        active = combat["entries"][min(max(0, coerce_int(combat.get("turn_index"), 0)), len(combat["entries"]) - 1)] if combat["entries"] else None
        observer = viewer or (active if can_manage else None)
        point = observer["scene_state"] if observer else None
        if not grid or not point:
            return []
        step = grid["grid_size_ft"]
        return sorted(cell for cell in terrain_cells(combat, point["z"]) if can_manage or
                      point_is_visible(grid, observer, {**point, "x": cell[0] * step, "y": cell[1] * step}))

    def difficult_grid_cell(combat: dict, cell: tuple, elevation: float) -> bool:
        return cell in terrain_cells(combat, elevation) or any(
            tuple(item) == cell for item in combat["scene_grid"].get("difficult_cells", []))

    def ground_area_targets(combat: dict, actor: dict, spell: CombatSimpleSpell, cell: tuple | None) -> tuple:
        grid, origin = combat["scene_grid"], actor["scene_state"]
        slot = find_spell_slot(actor, spell.level)
        if spell.level and (not slot or not slot["remaining"]):
            raise HTTPException(status_code=422, detail="Нет ячеек нужного круга")
        if not cell or not origin:
            raise HTTPException(status_code=422, detail="Выбери клетку области на карте")
        step = grid["grid_size_ft"]
        x, y = (index * step for index in cell)
        anchor = {**origin, "x": x, "y": y}
        walls = effective_walls(grid)
        if (x + spell.ground_square_ft > grid["width"] + step or y + spell.ground_square_ft > grid["height"] + step
                or combat_distance(origin, anchor) > spell.range_ft
                or any(wall_crosses_sight(wall, origin, anchor, flag="blocks_movement") for wall in walls)):
            raise HTTPException(status_code=422, detail="Область вне карты, дальности или за стеной")
        cells = set()
        side = math.ceil(spell.ground_square_ft / step)
        for ix in range(cell[0], cell[0] + side):
            for iy in range(cell[1], cell[1] + side):
                point = {**anchor, "x": ix * step, "y": iy * step}
                if not any(wall_crosses_sight(wall, anchor, point, flag="blocks_movement") for wall in walls):
                    cells.add((ix, iy))
        targets = [row for row in combat["entries"] if row["scene_state"] and row["hp_current"] > 0
                   and row["scene_state"]["z"] == origin["z"] and any(
                       (round(point["x"] / step), round(point["y"] / step)) in cells
                       for point in occupied_points(grid, row))]
        return cells, targets

    def cast_ground_condition(combat: dict, actor: dict, spell: CombatSimpleSpell, cell: tuple | None) -> None:
        cells, targets = ground_area_targets(combat, actor, spell, cell)
        origin = actor["scene_state"]
        end_shared_concentration(combat, actor)
        cast_id = uuid4().hex
        actor["concentration"] = {"cast_id": cast_id, "name": spell.name}
        actor["buffs"].append({
            "id": uuid4().hex, "cast_id": cast_id, "mechanic": "difficult_ground", "name": spell.name,
            "z": origin["z"], "cells": sorted(cells), "expires_at": [combat["round"] + spell.duration_rounds, combat["turn_index"]],
            "duration_value": spell.duration_rounds, "remaining_rounds": spell.duration_rounds, "visibility": "gm_only",
        })
        affected = 0
        for target in targets:
            result = roll_shared_save(target, spell.save_ability, spell.save_dc)
            if not result["saved"]:
                apply_shared_effect(combat, actor, target, spell, cast_id=cast_id)
                affected += 1
            append_combat_log(combat, type="save", event_type="save", actor_name=target["name"],
                              entry_id=target["entry_id"], roll_total=result["total"], visibility="gm_only",
                              text=f"{target['name']}: {spell.name}, {result['total']} / {result['dc']}")
        finish_shared_cast(combat, actor, spell, [], actor, {
            "attack_name": spell.name, "ground_control": True, "affected_count": affected, "total": 0, "damage": 0,
        })

    def projectile_blocked(target: dict, tag: str) -> bool:
        return bool(tag and any(isinstance(effect, dict) and effect.get("blocks_projectile_tag") == tag
                                for effect in target["buffs"]))

    def continue_projectiles(combat: dict, actor: dict, spell: CombatSimpleSpell, ids: list[str], decided: list[str]) -> None:
        targets = {entry_id: find_combat_entry(combat, entry_id=entry_id) for entry_id in ids}
        for entry_id, target in targets.items():
            if not spell.projectile_tag or entry_id in decided or projectile_blocked(target, spell.projectile_tag):
                continue
            if queue_defense(combat, actor, target, None, projectile_tag=spell.projectile_tag, casting=spell.model_dump(),
                             projectiles=ids, decided=[*decided, entry_id]):
                return
        damage_per_projectile = roll_attack_damage(normalize_damage_dice(spell.damage_dice), False)
        result = []
        for entry_id, target in targets.items():
            count = ids.count(entry_id)
            blocked = projectile_blocked(target, spell.projectile_tag)
            damage = 0 if blocked else apply_shared_damage(combat, target, count * damage_per_projectile, spell.damage_type.lower())
            result.append({"name": target["name"], "count": count, "damage": damage, "blocked": blocked})
        finish_shared_cast(combat, actor, spell, [], next(iter(targets.values())), {
            "attack_name": spell.name, "total": 0, "damage": sum(row["damage"] for row in result), "projectiles": result,
        }, already_spent=True)
        queue_damage_reactions(combat, actor, [(target, row["damage"]) for target, row in zip(targets.values(), result)])

    def spend_shared_spell(actor: dict, spell: CombatSimpleSpell) -> None:
        turn = actor["turn_resources"]
        turn[f"{spell.cost}_available"] = False
        if spell.cost == "bonus_action":
            turn["bonus_spell_cast"] = True
        elif spell.level:
            turn["leveled_action_spell_cast"] = True
        if spell.level:
            find_spell_slot(actor, spell.level)["remaining"] -= 1

    def finish_shared_cast(combat: dict, actor: dict, spell: CombatSimpleSpell, candidates: list, target: dict, outcome: dict,
                           *, already_spent: bool = False) -> None:
        if candidates and spell.duration_rounds and (spell.mode in {"effect", "mark", "roll_buff"} or outcome.get("hit") or outcome.get("saved") is False):
            cast_id = uuid4().hex
            for recipient, _, _ in candidates:
                apply_shared_effect(combat, actor, recipient, spell, cast_id=cast_id)
            outcome["effect_applied"] = spell.duration_rounds
            if spell.next_attack_advantage:
                outcome["grants_next_attack_advantage"] = True
            if spell.hp_max_bonus:
                outcome.update(hp_max_bonus=spell.hp_max_bonus, affected_count=len(candidates))
            if spell.save_condition:
                outcome["condition_applied"] = spell.save_condition
        if not already_spent:
            spend_shared_spell(actor, spell)
        if spell.level:
            outcome["slot_remaining"] = find_spell_slot(actor, spell.level)["remaining"]
        combat["last_shared_attack"] = {**outcome, "actor_id": actor["entry_id"]}
        append_combat_log(
            combat, type="spell", event_type="spell", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=outcome["total"], damage=outcome["damage"],
            text=f"{actor['name']}: {spell.name}, восстановлено {outcome['healing']} ХП" if spell.mode == "heal" else f"{actor['name']}: {spell.name}, урон {outcome['damage']}{reroll_text(outcome)}",
        )
        if spell.mode in {"attack", "save"}:
            queue_damage_reactions(combat, actor, [(target, outcome["damage"])])

    @router.post("/gm/tables/{table_id}/combat/move-mark")
    def move_shared_mark(
        table_id: int, payload: CombatApproachRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost="bonus_action")
        pending = mark_to_transfer(combat, actor)
        if not pending:
            raise HTTPException(status_code=422, detail="Перенос доступен в одном из следующих ходов после падения цели")
        old, effect = pending
        target, distance, _ = shared_action_target(combat, actor, payload.target_entry_id, can_manage)
        if target is old or target["hp_current"] <= 0 or distance > effect["range_ft"]:
            raise HTTPException(status_code=422, detail="Выбери новую видимую цель в пределах дальности метки")
        old["debuffs"].remove(effect)
        effect.pop("retarget_after")
        effect["target_entry_id"] = target["entry_id"]
        target["debuffs"].append(effect)
        actor["turn_resources"]["bonus_action_available"] = False
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "attack_name": effect["name"], "moved_mark": True}
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def can_receive_healing(target: dict) -> bool:
        return not is_dead_for_healing(target) and target["creature_type"] not in {"undead", "construct", "нежить", "конструкт"}

    def shared_healing_target(combat: dict, actor: dict, entry_id: str, can_manage: bool) -> tuple:
        target, distance, _ = shared_action_target(combat, actor, entry_id, can_manage, allow_self=True, healing=True)
        if not can_receive_healing(target):
            raise HTTPException(status_code=422, detail="Эту цель нельзя восстановить лечением")
        return target, distance

    def roll_attack_save_modifier(entry: dict) -> int:
        by_spell = {}
        for effect in entry["buffs"] + entry["debuffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "attack_save_bonus":
                key = (effect["name"].casefold(), effect.get("sign", 1))
                by_spell[key] = max(by_spell.get(key, 0), effect["die"])
        return sum(sign * random.randint(1, sides) for (_, sign), sides in by_spell.items())

    def apply_shared_dodge(combat: dict, actor: dict, name: str) -> None:
        if not dodge_available(actor):
            raise HTTPException(status_code=422, detail="Уклонение недоступно при текущей скорости или состоянии")
        actor["buffs"].append({
            "id": uuid4().hex, "name": "Уклонение", "mechanic": "dodge", "visibility": "public",
            "expires_at": [combat["round"] + 1, combat["turn_index"]],
        })
        append_combat_log(combat, type="effect", event_type="effect", entry_id=actor["entry_id"],
                          actor_name=actor["name"], visibility="gm_only", text=f"{actor['name']}: {name}")

    def dodge_available(entry: dict) -> bool:
        return (entry["hp_current"] > 0 and bool(entry["turn_resources"]) and effective_speed(entry) > 0
                and not combat_conditions(entry) & {
                    "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead", "grappled", "restrained",
                })

    def clear_invalid_dodge(entry: dict) -> None:
        if not dodge_available(entry):
            entry["buffs"] = [effect for effect in entry["buffs"]
                              if not isinstance(effect, dict) or effect.get("mechanic") != "dodge"]

    def has_dodge(entry: dict) -> bool:
        clear_invalid_dodge(entry)
        return any(isinstance(effect, dict) and effect.get("mechanic") == "dodge" for effect in entry["buffs"])

    def roll_shared_save(target: dict, ability: str, dc: int, cover_bonus: int = 0, *, extra_disadvantage=False) -> dict:
        save_cover = cover_bonus if ability == "dex" else 0
        advantage = ability == "dex" and has_dodge(target)
        disadvantage = extra_disadvantage or (ability == "dex" and "restrained" in combat_conditions(target))
        mode = "advantage" if advantage and not disadvantage else "disadvantage" if disadvantage and not advantage else "normal"
        natural, dice = roll_d20(target, "save", mode)
        bonus = roll_attack_save_modifier(target)
        total = natural + shared_save_modifier(target, ability) + save_cover + bonus
        automatic_failure = ability in {"str", "dex"} and (
            is_downed_member(target) or combat_conditions(target).intersection(
                {"unconscious", "paralyzed", "stunned", "petrified"}
            )
        )
        return {"total": total, "dc": dc, "saved": total >= dc and not automatic_failure, "cover_bonus": save_cover,
                "roll_bonus": bonus, **(dice if mode != "normal" or dice.get("reroll") else {})}

    def shared_save_modifier(target: dict, ability: str) -> int:
        explicit = target["saving_throws"].get(ability)
        if explicit is not None:
            return coerce_int(unwrap_lss_value(explicit), 0)
        ability_value = target["abilities"].get(ability, 10)
        if isinstance(ability_value, dict) and ability_value.get("modifier") is not None:
            return coerce_int(unwrap_lss_value(ability_value["modifier"]), 0)
        return (coerce_int(unwrap_lss_value(ability_value), 10) - 10) // 2

    def supports_class_action(row: dict) -> bool:
        return row.get("id") in {"second_wind", "lay_on_hands", "vow_of_enmity", "flurry_of_blows"} or row.get("effect") in {
            "dodge", "dash", "disengage", "turn_creatures", "allocate_healing", "area_damage",
        }

    def class_action_cost(action: dict) -> int:
        return max(1, coerce_int(action.get("resource_cost"), 1))

    targeted_ranges = {"lay_on_hands": 5, "vow_of_enmity": 10, "flurry_of_blows": 5}

    def shared_class_action_options(combat: dict, entry: dict, roster: list[dict], visible_hp_ids: set, can_manage: bool) -> list[dict]:
        turn = entry["turn_resources"] or {}
        actions = entry["class_actions"]
        return [
            {"cost": row["cost"], "id": row["id"], "name": row["name"], "remaining": pool["remaining"], "total": pool["total"],
             "targeted": row["id"] in targeted_ranges, "range_ft": targeted_ranges.get(row["id"]),
             "reset_on": pool["reset_on"], "open_hand": row.get("open_hand", False),
             **({"allocation": healing_allocation_options(combat, entry, row, roster, visible_hp_ids, can_manage)}
                if row.get("effect") == "allocate_healing" else {}),
             **({"area": {key: row[key] for key in ("shape", "length_ft", "width_ft")}}
                if row.get("effect") == "area_damage" else {}),
             "available": pool["remaining"] >= class_action_cost(row) and bool(turn.get(f'{row["cost"]}_available')) and entry["hp_current"] > 0
             and (row["id"] != "flurry_of_blows" or bool(turn.get("flurry_ready")))
             and (row.get("effect") != "dodge" or dodge_available(entry))
             and (row.get("effect") != "dash" or bool(dash_speed(entry)))
             and (row.get("effect") != "disengage" or "disengaged" not in entry["condition_keys"])}
            for row in actions if supports_class_action(row) and (pool := class_action_pool(actions, row))
        ]

    @router.post("/gm/tables/{table_id}/combat/class-action")
    def use_shared_class_action(
        table_id: int, payload: CombatClassActionRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision,
                                         preserve_flurry=payload.feature_id == "flurry_of_blows")
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        actions = actor["class_actions"]
        feature = next((row for row in actions if row.get("id") == payload.feature_id and supports_class_action(row)), None)
        pool = class_action_pool(actions, feature) if feature else {}
        if not feature or pool.get("remaining", 0) < class_action_cost(feature):
            raise HTTPException(status_code=422, detail="Нет доступного использования способности")
        cost = feature["cost"]
        if not actor["turn_resources"].get(f"{cost}_available"):
            raise HTTPException(status_code=422, detail="Действие уже потрачено")
        effect = feature.get("effect")
        if effect in {"turn_creatures", "allocate_healing", "area_damage"}:
            if effect == "turn_creatures":
                turn_nearby_creatures(combat, actor, feature)
            elif effect == "allocate_healing":
                apply_healing_allocations(combat, actor, feature, payload.healing_allocations, can_manage)
            else:
                apply_area_damage(combat, actor, feature, payload.area_aim)
            pool["remaining"] -= class_action_cost(feature)
            actor["turn_resources"][f"{cost}_available"] = False
            settle_reactions(table,combat)
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if effect in {"dodge", "dash", "disengage"}:
            if effect == "dash":
                apply_shared_dash(combat, actor, feature["name"])
            elif effect == "disengage":
                apply_shared_disengage(combat, actor, feature["name"])
            else:
                apply_shared_dodge(combat, actor, feature["name"])
            pool["remaining"] -= class_action_cost(feature)
            actor["turn_resources"][f"{cost}_available"] = False
            if feature.get("jump_multiplier") == 2:
                actor["turn_resources"]["jump_multiplier"] = 2
            settle_reactions(table,combat)
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if payload.feature_id == "flurry_of_blows":
            if not actor["turn_resources"].get("flurry_ready") or not payload.strike_target_ids:
                raise HTTPException(status_code=422, detail="Шквал ударов доступен сразу после действия «Атака»")
            modifier = actor["martial_arts_modifier"]
            attack = {"name": "Шквал ударов", "unarmed": True, "bonus": modifier + actor["proficiency_bonus"],
                      "dice": (1, feature["damage_sides"], modifier), "damage_type": "bludgeoning", "normal_range": 0}
            sequence = []
            choices = payload.open_hand_choices or [None, None]
            if any(choices) and not feature.get("open_hand"):
                raise HTTPException(status_code=422, detail="Персонаж не владеет Техникой открытой ладони")
            for target_id, choice in zip(payload.strike_target_ids, choices):
                target, distance, cover = shared_action_target(combat, actor, target_id, can_manage)
                if distance > targeted_ranges[payload.feature_id]:
                    raise HTTPException(status_code=422, detail="Цель Шквала ударов вне досягаемости")
                sequence.append({"attack": attack, "target_id": target["entry_id"], "cover": cover, "long_range": False,
                                 "flurry": True, "open_hand": choice.model_dump() if choice else None})
            actor["turn_resources"].update(bonus_action_available=False, flurry_ready=False)
            pool["remaining"] -= class_action_cost(feature)
            continue_attack_sequence(combat, actor, sequence, [])
            settle_reactions(table,combat)
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if payload.feature_id == "vow_of_enmity":
            if not payload.target_entry_id:
                raise HTTPException(status_code=422, detail="Выбери цель Обета вражды")
            target, distance, _ = shared_action_target(combat, actor, payload.target_entry_id, can_manage)
            if distance > targeted_ranges[payload.feature_id] or target["hp_current"] <= 0 or "unconscious" in target["condition_keys"]:
                raise HTTPException(status_code=422, detail="Цель должна быть в сознании в пределах 10 фт.")
            actor["buffs"].append({
                "id": uuid4().hex, "name": feature["name"], "mechanic": "attack_advantage_against",
                "target_entry_id": target["entry_id"], "remaining_rounds": 10,
                "expires_at": [combat["round"] + 10, combat["turn_index"]], "visibility": "public",
            })
            actor["turn_resources"]["bonus_action_available"] = False
            pool["remaining"] -= class_action_cost(feature)
            combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "attack_name": feature["name"], "marked": True}
            append_combat_log(
                combat, type="effect", event_type="effect", entry_id=actor["entry_id"], actor_name=actor["name"],
                target_entry_id=target["entry_id"], visibility="gm_only", text=f"{actor['name']}: {feature['name']}",
            )
            settle_reactions(table,combat)
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if payload.feature_id == "lay_on_hands":
            if not payload.target_entry_id or not payload.healing_points or payload.healing_points > pool["remaining"]:
                raise HTTPException(status_code=422, detail="Выбери цель и количество ХП из запаса")
            target, distance = shared_healing_target(combat, actor, payload.target_entry_id, can_manage)
            if distance > targeted_ranges[payload.feature_id]:
                raise HTTPException(status_code=422, detail="До цели нельзя дотянуться")
            rolled = payload.healing_points
            spent = rolled
        else:
            dice = normalize_damage_dice(feature.get("heal_dice"))
            if not dice:
                raise HTTPException(status_code=422, detail="Не задан бросок лечения")
            count, sides, modifier = dice
            target = actor
            rolled = max(0, sum(random.randint(1, sides) for _ in range(count)) + modifier)
            spent = class_action_cost(feature)
        healed, raised = heal_shared_target(target, rolled)
        actor["turn_resources"][f"{cost}_available"] = False
        pool["remaining"] -= spent
        combat["last_shared_attack"] = {
            "attack_name": feature["name"], "actor_id": actor["entry_id"], "healing": healed, "raised": raised,
            "total": rolled, "uses_remaining": pool["remaining"],
        }
        append_combat_log(
            combat, type="heal", event_type="heal", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=rolled,
            text=f"{actor['name']}: {feature['name']}, восстановлено {healed} ХП",
        )
        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def area_spell_feature(actor,spell):
        slot = find_spell_slot(actor,spell.level)
        if spell.level and (not slot or not slot["remaining"]):
            raise HTTPException(status_code=422,detail="Нет ячеек нужного круга")
        return {**spell.model_dump(),**spell.area.model_dump()}

    def damage_area_targets(combat,actor,feature,aim,*,preview=False):
        grid, origin = combat["scene_grid"],actor["scene_state"]
        if not aim or not origin or aim.x>grid["width"] or aim.y>grid["height"]:
            raise HTTPException(status_code=422,detail="Выбери точку на карте")
        shape,length = feature["shape"],feature["length_ft"]
        step = grid["grid_size_ft"]
        circle = shape=="circle"
        center = origin
        walls = effective_walls(grid)
        def blocked(a,b):
            return any(wall_crosses_sight(w,a,b,flag="blocks_movement") for w in walls)
        dx,dy = aim.x-origin["x"],aim.y-origin["y"]
        distance = math.hypot(dx,dy)
        if circle:
            center = {**origin,"x":aim.x,"y":aim.y}
            if (distance>feature.get("range_ft",0)+1e-8 or blocked(origin,center)
                    or ground_level(grid,aim.x,aim.y)!=origin["z"]):
                raise HTTPException(status_code=422,detail="Центр вне дальности, за стеной или на другой высоте")
        elif distance<=1e-8:
            raise HTTPException(status_code=422,detail="Выбери направление от персонажа")
        ux,uy = dx/(distance or 1),dy/(distance or 1)
        dice = normalize_damage_dice(feature["damage_dice"])
        if not dice:
            raise HTTPException(status_code=422,detail="Нет формулы урона")
        def inside(cell):
            x,y = cell["x"]-center["x"],cell["y"]-center["y"]
            if circle:
                return math.hypot(x,y)<=length+1e-8
            f,r = x*ux+y*uy,y*ux-x*uy
            if not 1e-8<f<=length+1e-8:
                return False
            if shape=="cube":
                return -length/2-1e-8<=r<length/2-1e-8
            width = f if shape=="cone" else feature["width_ft"]
            return abs(r)<=width/2+1e-8

        targets = []
        for target in combat["entries"]:
            point = target["scene_state"]
            if (target is actor and not circle) or not point or point["z"]!=origin["z"] or is_dead_for_healing(target):
                continue
            if target["hp_current"]<=0 and not is_downed_member(target):
                continue
            if feature.get("target_creature_types") and not creature_type_matches(target,feature["target_creature_types"]):
                continue
            result = physical_cover(grid,center,target,list(occupied_points(grid,target)))
            if result and any(inside(cell) for cell in result[1]):
                targets.append((target,result[0]))
        cells = set()
        if preview:
            extent = length if circle else math.hypot(length,(feature["width_ft"] if shape=="line" else length)/2)
            bounds = [range(max(0,math.ceil((center[k]-extent)/step-1e-8)),
                            1+math.floor(min(grid[limit],center[k]+extent)/step+1e-8))
                      for k,limit in (("x","width"),("y","height"))]
            if len(bounds[0])*len(bounds[1])<=16000:
                for i in bounds[0]:
                    for j in bounds[1]:
                        point = {"x":i*step,"y":j*step,"z":origin["z"]}
                        if inside(point) and ground_level(grid,i*step,j*step)==origin["z"] and not blocked(center,point):
                            cells.add((i,j))
        return dice,targets,cells

    def preview_snapshot(table, revision):
        raw = (table.settings or {}).get("combat") or {}
        if raw.get("revision", 0) != revision or any(
                raw.get(key) for key in ("movement_reaction", "pending_smite", "pending_defense")):
            raise HTTPException(status_code=409, detail="Состояние боя изменилось")
        entries = [normalize_combat_entry(row, i) for i, row in enumerate(raw.get("entries") or [])]
        return {**raw, "entries": entries, "turn_index": raw.get("turn_index", 0), "scene_grid": raw.get("scene_grid") or {}}

    @router.post("/gm/tables/{table_id}/combat/stealth-preview")
    def preview_stealth(table_id: int, payload: AdvanceSharedTurnRequest,
                        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        combat = preview_snapshot(table, payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage_combat(table, current_user), cost=None)
        grid, position = combat["scene_grid"], actor["scene_state"]
        if not position:
            raise HTTPException(status_code=422, detail="Персонажа нет на карте")
        # Use the acting creature's sight even for a GM. Anonymous markers are not observers.
        observers = [other for other in opposing_observers(combat, actor)
                     if other["scene_state"].get("visible_to_players") and clearly_sees_combatant(grid, actor, other)]
        step = grid["grid_size_ft"]
        carriers = {row["entry_id"]: row["scene_state"] for row in combat["entries"]}
        carrying = any(src.get("carrier_id") == actor["entry_id"] for src in grid.get("lights", []))
        radius = min(20, math.ceil((grid.get("vision_radius_ft") or 30) / step) + combat_footprint(actor))
        cx, cy = round(position["x"] / step), round(position["y"] / step)
        cells = []
        for ix in range(max(0, cx-radius), cx+radius+1):
            for iy in range(max(0, cy-radius), cy+radius+1):
                x, y = ix * step, iy * step
                if not footprint_fits_map(grid, actor, x, y):
                    continue
                candidate = {**actor, "scene_state": {**position, "x": x, "y": y, "z": position["z"] + level_change(grid, actor, x, y)}}
                if not all(point_is_visible(grid, actor, point) for point in occupied_points(grid, candidate)):
                    continue
                risk = 0
                future = positioned_lights(grid, {**carriers, actor["entry_id"]: candidate["scene_state"]}) if carrying else grid
                for other in observers:
                    if clearly_sees_combatant(future, other, candidate):
                        risk = 2
                        break
                    if stealth_observer_in_range(grid, other, candidate):
                        risk = 1
                cells.append([ix, iy, risk])
        return {"cells": cells}

    @router.post("/gm/tables/{table_id}/combat/area-preview")
    def preview_shared_area(table_id: int, payload: CombatAreaPreview,
                            current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        combat = preview_snapshot(table, payload.expected_revision)
        entries = combat["entries"]
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        if not actor["scene_state"] or (payload.spell_index is None) == (payload.feature_id is None):
            raise HTTPException(status_code=422, detail="Выбери одно действие с областью")
        if payload.spell_index is not None:
            index = payload.spell_index
            selected = normalize_basic_spell(actor["spells"][index]) if index < len(actor["spells"]) else None
            if not selected or not (selected[0].ground_square_ft or selected[0].area) or not spell_action_available(actor["turn_resources"], selected[0]):
                raise HTTPException(status_code=422, detail="Заклинание недоступно")
            selected = cast_variant(actor,selected,payload.slot_level)
            if selected[0].area:
                feature = area_spell_feature(actor,selected[0])
                _,hits,cells = damage_area_targets(combat,actor,feature,payload.area_aim,preview=True)
                targets = [row for row,_ in hits]
            else:
                cells, targets = ground_area_targets(combat, actor, selected[0], payload.ground_cell)
        else:
            actions = actor["class_actions"]
            feature = next((row for row in actions if row["id"] == payload.feature_id
                            and row.get("effect") == "area_damage" and supports_class_action(row)), None)
            pool = class_action_pool(actions, feature) if feature else None
            if not pool or pool["remaining"] < class_action_cost(feature) or not actor["turn_resources"].get(feature["cost"] + "_available"):
                raise HTTPException(status_code=422, detail="Способность недоступна")
            _, hits, cells = damage_area_targets(combat, actor, feature, payload.area_aim,preview=True)
            targets = [row for row, _ in hits]
        if not can_manage:
            visible = project_shared_vision(combat["scene_grid"], actor, entries)["visible_ids"]
            targets = [row for row in targets if row["entry_id"] in visible]
            grid = combat["scene_grid"]
            step = grid["grid_size_ft"]
            cells = [(x,y) for x,y in cells if point_is_visible(grid,actor,{"x":x*step,"y":y*step})]
        return {"target_ids": [row["entry_id"] for row in targets],"cells":sorted(cells)}

    def apply_area_damage(combat: dict, actor: dict, feature: dict, aim: CombatAreaAim | None) -> None:
        dice, targets, _ = damage_area_targets(combat, actor, feature, aim)
        base_damage = roll_attack_damage(dice, False) if targets else 0
        outcomes = []
        for target, cover in targets:
            save = roll_shared_save(target, feature["save_ability"], feature["save_dc"], cover,
                                    extra_disadvantage=feature.get("disadvantage_inorganic") and target.get("inorganic"))
            damage = base_damage
            if save["saved"]:
                damage = base_damage // 2 if feature["half_on_save"] else 0
            damage = apply_shared_damage(combat, target, damage, feature["damage_type"].lower())
            outcomes.append({"target_id": target["entry_id"], "name": target["name"], "damage": damage, **save})
        push = feature.get("push_on_failed_save_ft",0)
        if push:
            # Resolve the front of a group first so nearer targets can enter vacated cells.
            ordered = sorted(zip(targets,outcomes),key=lambda pair: combat_distance(
                actor["scene_state"],pair[0][0]["scene_state"]),reverse=True)
            for (target,_),outcome in ordered:
                if not outcome["saved"] and target is not actor:
                    outcome["moved_ft"] = push_combatant_away(combat,actor,target,push)
            prune_grapples(combat["entries"],combat["scene_grid"])
        combat["last_shared_attack"] = {"attack_name": feature["name"], "actor_id": actor["entry_id"], "area_damage": True,
                                        "affected_count": len(outcomes), "damage": sum(row["damage"] for row in outcomes),
                                        "area_outcomes": outcomes}
        append_combat_log(combat, type="effect", event_type="effect", entry_id=actor["entry_id"], actor_name=actor["name"],
                          visibility="gm_only", text=f"{actor['name']}: {feature['name']}, целей {len(outcomes)}")
        queue_damage_reactions(combat, actor, [(target, row["damage"]) for (target, _), row in zip(targets, outcomes)])

    def healing_capacity(target: dict, feature: dict) -> int:
        return max(0, target["hp_max"] * feature["healing_cap_percent"] // 100 - target["hp_current"])

    def find_healing_allocation_target(combat: dict, actor: dict, feature: dict, target_id: str, can_manage: bool) -> dict:
        target, distance = shared_healing_target(combat, actor, target_id, can_manage)
        if distance > feature["radius_ft"]:
            raise HTTPException(status_code=422, detail="Цель за пределами дальности лечения")
        return target

    def healing_allocation_options(combat: dict, actor: dict, feature: dict, roster: list[dict], visible_hp_ids: set,
                                   can_manage: bool) -> dict:
        options = []
        for row in roster:
            target_id = row["entry_id"]
            try:
                target = find_healing_allocation_target(combat, actor, feature, target_id, can_manage)
            except HTTPException:
                continue
            capacity = healing_capacity(target, feature)
            if capacity:
                options.append({"id": target_id, "name": row["name"],
                                "max_amount": min(capacity, feature["healing_budget"])
                                if can_manage or target_id in visible_hp_ids else None})
        return {"budget": feature["healing_budget"], "targets": options}

    def apply_healing_allocations(combat: dict, actor: dict, feature: dict, allocations: list[CombatHealingAllocation] | None,
                                  can_manage: bool) -> None:
        if not allocations or len({allocation.target_entry_id for allocation in allocations}) != len(allocations):
            raise HTTPException(status_code=422, detail="Назначь лечение хотя бы одной цели, без повторов")
        total = sum(allocation.amount for allocation in allocations)
        if total > feature["healing_budget"]:
            raise HTTPException(status_code=422, detail="Распределено больше лечения, чем доступно")
        recipients = []
        for allocation in allocations:
            target = find_healing_allocation_target(combat, actor, feature, allocation.target_entry_id, can_manage)
            if allocation.amount > healing_capacity(target, feature):
                raise HTTPException(status_code=422, detail="Лечение одной из целей превышает допустимый предел")
            recipients.append((target, allocation.amount))

        details = []
        for target, amount in recipients:
            healed, raised = heal_shared_target(target, amount)
            details.append({"target_id": target["entry_id"], "name": target["name"], "healing": healed, "raised": raised})
            append_combat_log(combat, type="heal", event_type="heal", actor_name=actor["name"], entry_id=actor["entry_id"],
                              target_entry_id=target["entry_id"], visibility="gm_only", roll_total=healed,
                              text=f"{actor['name']}: {feature['name']}, {target['name']} +{healed} ХП")
        combat["last_shared_attack"] = {"attack_name": feature["name"], "actor_id": actor["entry_id"],
                                        "healing": total, "total": total, "healing_allocations": details,
                                        "raised": any(row["raised"] for row in details)}

    def turn_nearby_creatures(combat: dict, actor: dict, feature: dict) -> None:
        origin = actor["scene_state"]
        if not origin:
            raise HTTPException(status_code=422, detail="Для изгнания нужна позиция на карте")
        saves = []
        for target in combat["entries"]:
            point = target["scene_state"]
            if (target is actor or target["hp_current"] <= 0 or target["creature_type"] not in feature["creature_types"]
                    or not point or combat_distance(origin, point) > feature["radius_ft"]):
                continue
            can_hear = "deafened" not in target["condition_keys"] and "silenced" not in actor["condition_keys"]
            can_see = "blinded" not in target["condition_keys"] and clearly_sees_combatant(combat["scene_grid"], target, actor)
            if not (can_hear or can_see):
                continue
            save = roll_shared_save(target, feature["save_ability"], feature["save_dc"])
            saves.append({"target_id": target["entry_id"], "name": target["name"], **save})
            if not save["saved"]:
                target["debuffs"] = [effect for effect in target["debuffs"] if not isinstance(effect, dict)
                                     or effect.get("mechanic") != "turned" or effect.get("source_entry_id") != actor["entry_id"]]
                target["debuffs"].append({
                    "id": uuid4().hex, "name": feature["name"], "mechanic": "turned",
                    "source_entry_id": actor["entry_id"], "visibility": "public",
                    "duration_value": feature["duration_rounds"], "remaining_rounds": feature["duration_rounds"],
                    "expires_at": [combat["round"] + feature["duration_rounds"], combat["turn_index"]],
                })
        affected = sum(not save["saved"] for save in saves)
        combat["last_shared_attack"] = {"attack_name": feature["name"], "actor_id": actor["entry_id"],
                                        "turned_creatures": True, "affected_count": affected, "target_saves": saves}
        append_combat_log(combat, type="effect", event_type="effect", entry_id=actor["entry_id"],
                          actor_name=actor["name"], visibility="gm_only", text=f"{actor['name']}: {feature['name']}, изгнано {affected}")

    @router.post("/gm/tables/{table_id}/combat/class-rest")
    def restore_shared_class_uses(
        table_id: int, payload: CombatClassRestRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        if combat["active"] or not (combat["scene_grid"] or {}).get("opportunity_attacks"):
            raise HTTPException(status_code=422, detail="Классовые заряды отдыха восстанавливаются между боями")
        for entry in combat["entries"]:
            for feature in entry["class_actions"]:
                if isinstance(feature, dict) and (feature.get("reset_on") == "short_rest" or (payload.rest == "long" and feature.get("reset_on") == "long_rest")):
                    feature["remaining"] = feature["total"]
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=True)

    @router.post("/gm/tables/{table_id}/combat/reaction")
    def decide_movement_reaction(
        table_id: int, payload: CombatReactionDecision,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, allow_pending_reaction=True)
        pending = combat["movement_reaction"]
        if not pending or pending["id"] != payload.reaction_id:
            raise HTTPException(status_code=409, detail="Эта реакция уже закрыта")
        candidate = pending["candidates"][0]
        owner = find_combat_entry(combat, entry_id=candidate["entry_id"])
        mover = find_combat_entry(combat, entry_id=pending["mover_entry_id"])
        if not owner or not mover:
            raise HTTPException(status_code=409, detail="Состав боя изменился")
        actor = mover if payload.choice == "cancel" else owner
        if not (can_manage or user_controls_combatant(table, current_user.id, actor)):
            raise HTTPException(status_code=403, detail="Этим участником управляет другой пользователь")

        if payload.choice == "cancel":
            combat["movement_reaction"] = None
        else:
            pending["candidates"] = pending["candidates"][1:]
            if payload.choice != "attack" or not resolve_opportunity(combat, owner, mover, candidate["attack"]):
                advance_movement_reaction(combat, pending, mover)

        settle_reactions(table,combat)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def resolve_opportunity(combat: dict, owner: dict, mover: dict, attack: dict) -> bool:
        """Spend the reaction before rolling. Return True only when a defense is pending."""
        line = direct_line(combat["scene_grid"], owner, mover)
        if not line or line[0] > attack["reach"]:
            return False
        owner["turn_resources"]["reaction_available"] = False
        roll = roll_attack_hit(combat, owner, attack, mover, line[1], "")
        if queue_defense(combat, owner, mover, roll, opportunity=True, attack=attack):
            return True
        return finish_opportunity_attack(combat, owner, mover, attack, roll)

    def finish_opportunity_attack(combat: dict, owner: dict, mover: dict, attack: dict, roll: dict) -> bool:
        outcome = apply_basic_attack(combat, owner, attack, mover, roll=roll)
        hit, damage = outcome["hit"], outcome["damage"]
        append_combat_log(
            combat, type="reaction", event_type="reaction", actor_name=owner["name"],
            visibility="gm_only", text=f"{owner['name']}: атака по возможности, {'попадание' if hit else 'промах'}, урон {damage}",
            damage=damage,
        )
        return queue_damage_reactions(combat, owner, [(mover, damage)], opportunity=True)

    def advance_movement_reaction(combat: dict, pending: dict, mover: dict) -> None:
        while True:
            prune_grapples(combat["entries"], combat["scene_grid"])
            jump = pending.get("jump", False)
            blocked_jump = jump and (movement_left(mover) < pending["cost"] or combat_conditions(mover) & {
                "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "grappled", "restrained",
            })
            swimming = bool((pending.get("water") or {}).get("native"))
            if (not can_act(mover) or "prone" in mover["condition_keys"] or blocked_jump
                    or effective_speed(mover, swimming) <= 0
                    or (not pending.get("bonus_approach") and movement_left(mover, swimming) < pending["cost"])):
                combat["movement_reaction"] = None
                return
            if not pending["candidates"]:
                commit_basic_step(combat, mover, pending["x"], pending["y"], pending["cost"],
                                  bonus_approach=pending.get("bonus_approach", False), jump=jump,
                                  landing_check=pending.get("landing_check"), climb=pending.get("climb"), water=pending.get("water"))
                combat["movement_reaction"] = None
                return
            candidate = pending["candidates"][0]
            owner = find_combat_entry(combat, entry_id=candidate["entry_id"])
            if owner and reaction_mode(owner, "opportunity") == "ask":
                pending["id"] = uuid4().hex
                return
            pending["candidates"].pop(0)
            if owner and can_act(owner) and owner["turn_resources"].get("reaction_available", True):
                if resolve_opportunity(combat, owner, mover, candidate["attack"]):
                    return

    @router.post("/gm/tables/{table_id}/combat/stabilize")
    def stabilize_shared_combatant(
        table_id: int, payload: CombatStabilizeRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage)
        target, distance, _ = shared_action_target(combat, actor, payload.target_entry_id, can_manage, healing=True)
        if distance > 5 or not needs_death_save(target) or actor["entry_type"] != target["entry_type"]:
            raise HTTPException(status_code=422, detail="Первая помощь доступна умирающему союзнику в пределах 5 фт.")
        natural, dice = roll_d20(actor, "check")
        total = natural + actor["medicine_modifier"]
        success = total >= 10
        actor["turn_resources"]["action_available"] = False
        if success:
            set_zero_hp_status(target, "stable")
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "first_aid": True, "total": total, "saved": success, **dice}
        append_combat_log(
            combat, type="check", event_type="check", entry_id=actor["entry_id"], actor_name=actor["name"],
            target_entry_id=target["entry_id"], roll_total=total, visibility="gm_only",
            text=f"{actor['name']}: первая помощь — {total} против Сл 10{reroll_text(dice)}",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/escape")
    def escape_ground_condition(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage)
        effect = next((row for row in actor["debuffs"] if isinstance(row, dict) and row.get("escape_check")), None)
        if not effect:
            raise HTTPException(status_code=422, detail="Нет удерживающего эффекта для проверки")
        membership = next((row for row in table.memberships if row.id == actor["membership_id"]), None)
        strength, _ = jump_stats(actor, membership)
        natural, dice = roll_d20(actor, "check")
        total = natural + (strength - 10) // 2
        success = total >= effect["save_dc"]
        actor["turn_resources"]["action_available"] = False
        if success:
            actor["debuffs"].remove(effect)
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "attack_name": "Освободиться",
                                        "ground_escape": True, "total": total, "dc": effect["save_dc"], "saved": success, **dice}
        append_combat_log(combat, type="check", event_type="check", actor_name=actor["name"], entry_id=actor["entry_id"],
                          visibility="gm_only", roll_total=total, text=f"{actor['name']}: попытка освободиться, {total} / {effect['save_dc']}")
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/grapple-escape")
    def escape_grapple(
        table_id: int, payload: CombatGrappleChoice,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage)
        holder = find_combat_entry(combat, entry_id=payload.target_entry_id)
        effect = grapple_from(actor, payload.target_entry_id)
        if not payload.skill or not holder or not effect:
            raise HTTPException(status_code=422, detail="Выбери захват и навык для освобождения")
        total = contest_skill_total(actor, payload.skill)
        defense = contest_skill_total(holder, "athletics")
        success = total > defense
        actor["turn_resources"]["action_available"] = False
        if success:
            actor["debuffs"].remove(effect)
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "attack_name": "Вырваться из захвата",
                                        "maneuver": "escape", "success": success, "total": total, "defense_total": defense}
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/grapple-mode")
    def toggle_grapple_mode(
        table_id: int, payload: CombatGrappleChoice,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        return update_grapple(table_id, payload, current_user, db, release=False)

    @router.post("/gm/tables/{table_id}/combat/grapple-release")
    def release_grapple(
        table_id: int, payload: CombatGrappleChoice,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        return update_grapple(table_id, payload, current_user, db, release=True)

    def update_grapple(table_id, payload, current_user, db, *, release):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        target = find_combat_entry(combat, entry_id=payload.target_entry_id)
        holder = next((row for row in combat["entries"] if target and grapple_from(target, row["entry_id"])
                       and (payload.holder_entry_id is None or row["entry_id"] == payload.holder_entry_id)
                       and (can_manage or user_controls_combatant(table, current_user.id, row))), None)
        if not holder:
            raise HTTPException(status_code=403, detail="Этим захватом управляет другой участник")
        effect = grapple_from(target, holder["entry_id"])
        if release:
            target["debuffs"].remove(effect)
        else:
            if not combat["active"] or combat["entries"][combat["turn_index"]] is not holder:
                raise HTTPException(status_code=422, detail="Сменить режим можно в свой ход")
            effect["drag"] = not effect.get("drag", True)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def clear_disengage(entry: dict) -> None:
        entry["condition_keys"] = [condition for condition in entry["condition_keys"] if condition != "disengaged"]

    @router.post("/gm/tables/{table_id}/combat/disengage")
    def disengage_shared_combatant(
        table_id: int, payload: SharedActionCostRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=payload.cost)
        if payload.cost == "bonus_action" and not actor["bonus_disengage"]:
            raise HTTPException(status_code=422, detail="Персонаж может совершить Отход только за основное действие")
        apply_shared_disengage(combat, actor, "Отход")
        actor["turn_resources"][f"{payload.cost}_available"] = False
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def apply_shared_disengage(combat: dict, actor: dict, name: str) -> None:
        if "disengaged" in actor["condition_keys"]:
            raise HTTPException(status_code=422, detail="Отход уже действует до конца хода")
        actor["condition_keys"].append("disengaged")
        append_combat_log(
            combat, type="move", event_type="move", entry_id=actor["entry_id"], actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: {name} до конца хода",
        )

    def public_ability_check(check, viewer, can_manage):
        if not check or can_manage:
            return check
        if viewer and viewer["entry_id"] in check["results"]:
            key = viewer["entry_id"]
            return {**check, "results": {key: check["results"][key]}}
        return None

    def check_modifier(table, actor, ability, skill):
        if actor["entry_type"] == "member":
            member = next((m for m in table.memberships if m.id == actor["membership_id"]), None)
            character = member.selected_character if member else None
            if not character or character.id != actor["selected_character_id"]:
                raise HTTPException(status_code=409, detail="Лист участника изменился")
            root = get_character_lss_root(character)
            if skill:
                info = root.get("info") or {}
                level = max(1, coerce_int(unwrap_lss_value(info.get("level")) or root.get("level") or character.level, 1))
                return character_skill_modifier(root, character, level, skill, ability)
            return character_ability_modifier(root, character, ability)
        def modifier(key):
            stat = actor["abilities"].get(key, 10)
            if isinstance(stat, dict):
                if stat.get("modifier") is not None:
                    return coerce_int(unwrap_lss_value(stat["modifier"]), 0)
                stat = stat.get("score", stat)
            return (coerce_int(unwrap_lss_value(stat), 10) - 10) // 2
        bonus = modifier(ability)
        if skill:
            standard = modifier(CHECK_SKILLS[skill][1])
            trained = actor.get(skill + "_modifier")
            if skill == "perception":
                trained = actor["passive_perception"] - 10
            if trained is not None:
                bonus += trained - standard
        return bonus

    @router.post("/gm/tables/{table_id}/combat/check-request")
    def request_ability_check(table_id: int, payload: RequestAbilityCheck,
                              current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, preserve_flurry=True)
        old = combat.get("ability_check")
        if old and None in old["results"].values():
            raise HTTPException(status_code=409, detail="Сначала заверши предыдущую проверку")
        if (not combat["active"] or payload.ability not in CHECK_STATS
                or (payload.skill is not None and payload.skill not in CHECK_SKILLS)
                or len(set(payload.targets)) != len(payload.targets)):
            raise HTTPException(status_code=422, detail="Проверь параметры броска")
        for key in payload.targets:
            actor = find_combat_entry(combat, entry_id=key)
            if not actor or not can_act(actor):
                raise HTTPException(status_code=422, detail="Участник не может пройти проверку")
        label = CHECK_STATS[payload.ability]
        if payload.skill:
            label += " · " + CHECK_SKILLS[payload.skill][0]
        combat["ability_check"] = {"id": uuid4().hex, "label": label, "ability": payload.ability, "skill": payload.skill,
            "dc": payload.dc, "mode": payload.mode, "results": dict.fromkeys(payload.targets)}
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=True)

    @router.post("/gm/tables/{table_id}/combat/check-roll")
    def answer_ability_check(table_id: int, payload: AnswerAbilityCheck,
                             current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        manage = can_manage_combat(table, current_user)
        # Lock and check the request ID under the lock. Other participants may have rolled since the last poll.
        _, combat = mutate_combat_state(db, table, expected_revision=None, preserve_flurry=True)
        check = combat.get("ability_check")
        if not combat["active"] or not check or check["id"] != payload.request_id:
            raise HTTPException(status_code=409, detail="Запрос уже закрыт")
        key = payload.entry_id
        if key is None:
            if not manage:
                raise HTTPException(status_code=403, detail="Закрыть проверку может только мастер")
            combat["ability_check"] = None
        else:
            actor = find_combat_entry(combat, entry_id=key)
            if not actor or key not in check["results"] or not (manage or user_controls_combatant(table,current_user.id,actor)):
                raise HTTPException(status_code=403, detail="Это чужая проверка")
            if check["results"][key] is not None or not can_act(actor):
                raise HTTPException(status_code=409, detail="Бросок недоступен")
            bonus = check_modifier(table, actor, check["ability"], check["skill"])
            mode = check["mode"]
            if "poisoned" in combat_conditions(actor):
                mode = "normal" if mode == "advantage" else "disadvantage"
            natural, dice = roll_d20(actor, "check", mode)
            total = natural + bonus
            check["results"][key] = {**dice, "natural": natural, "modifier": bonus, "total": total, "success": total >= check["dc"]}
            append_combat_log(combat, type="check", event_type="check", actor_name=actor["name"], entry_id=key,
                roll_total=total, visibility="gm_only",
                text=f"{actor['name']} · {check['label']} · {natural} {bonus:+d} = {total} против Сл {check['dc']}{reroll_text(dice)}")
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=manage)

    def use_lock(table,combat,grid,actor,door,method,*,chest=False):
        resources = actor["turn_resources"]
        locked = door["state"] == "locked"
        if method != "default" and method not in lock_access(table, actor, door):
            raise HTTPException(status_code=422, detail="Нет подходящего предмета у действующего персонажа")
        check = locked and method != "key"
        cost = "action_available" if check or not resources["object_interaction_available"] else "object_interaction_available"
        if not resources[cost]:
            raise HTTPException(status_code=422, detail="Требуется действие")
        if not chest and door["state"] == "open" and any(touches_door(grid, row, door, both=True) for row in combat["entries"]):
            raise HTTPException(status_code=422, detail="Проход занят")
        resources[cost] = False
        if check:
            mode = "disadvantage" if "poisoned" in combat_conditions(actor) else "normal"
            roll, dice = roll_d20(actor, "check", mode)
            tools = method == "tools"
            bonus = lock_access(table, actor, door)["tools"] if tools else 0
            label = f"Ловкость · инструменты +{bonus}" if tools else "Сила"
            total = roll + check_modifier(table, actor, "dex" if tools else "str", None) + bonus
            if total >= door["dc"]:
                door["state"] = "open"
            result = "дверь открыта" if door["state"] == "open" else "дверь заперта"
            if chest:
                result = "сундук открыт" if door["state"] == "open" else "сундук заперт"
            map_action_event(combat, actor, f"{label} {total} против {door['dc']} · {result}{reroll_text(dice)}")
        else:
            door["state"] = "closed" if door["state"] == "open" else "open"

    def attempt_disarm(table,combat,actor,trap):
        actor["turn_resources"]["action_available"] = False
        mode = "disadvantage" if "poisoned" in combat_conditions(actor) else "normal"
        natural, dice = roll_d20(actor, "check", mode)
        total = natural + check_modifier(table, actor, "dex", "sleight of hand")
        dc = trap["disarm_dc"]
        result = "руна снята" if total >= dc else "руна сработала"
        map_action_event(combat, actor, f"Ловкость рук {total} против {dc} · {result}{reroll_text(dice)}")
        if total < dc:
            resolve_rune(combat,actor,trap)

    def chest_traps(raw,grid):
        return {**grid,"traps":{k:c["trap"] for k,c in raw.get("chests",{}).items() if c.get("trap")}}

    def chest_near(grid,actor,cell):
        if not actor or not actor["scene_state"]:
            return False
        x,y = (n*grid["grid_size_ft"] for n in cell)
        point = {"x":x,"y":y,"z":ground_level(grid,x,y)}
        return any(combat_distance(pos,point)<=5 and visible_from(grid,actor,pos,point)
            and not any(wall_crosses_sight(w,pos,point,flag="blocks_movement") for w in effective_walls(grid))
            for pos in occupied_points(grid,actor))

    def pile_summary(piles):
        return [{"id":p["id"], "name":str(p["item"].get("name") or "Предмет"),
                 "quantity":p["item"].get("quantity",1)} for p in piles]

    def loot_near(grid,actor,target):
        if not target or target["entry_type"]!="enemy" or target["hp_current"]!=0 or not actor["scene_state"]:
            return False
        flags = set(target["condition_keys"]) | {target["status"].lower()}
        if flags & {"stable","unconscious"} or not flags & {"dead","defeated","down","killed"}:
            return False
        point = target["scene_state"]
        if not point or not point.get("visible_to_players") or not clearly_sees_combatant(grid,actor,target):
            return False
        return any(combat_distance(a,b)<=5 and visible_from(grid,actor,a,b)
                   and not any(wall_crosses_sight(w,a,b,flag="blocks_movement") for w in effective_walls(grid))
                   for a in occupied_points(grid,actor) for b in occupied_points(grid,target))

    def loot_view(raw,grid,entries,actor,manage):
        options = []
        for target in entries:
            if not loot_near(grid,actor,target):
                continue
            key = target["entry_id"]
            data = raw.get("enemy_loot",{}).get(key,{})
            point = target["scene_state"]
            label = target["name"] if manage or point.get("name_revealed") else "Противник"
            row = {"id":key,"name":label,"cell":[round(point[k]/grid["grid_size_ft"]) for k in ("x","y")]}
            if actor["entry_id"] in data.get("seen",[]):
                row["items"] = pile_summary(data["items"])
            options.append(row)
        return options

    @router.post("/gm/tables/{table_id}/combat/loot")
    def enemy_loot(table_id:int,payload:LootRequest,current_user:User=Depends(get_current_active_user),
                   db:Session=Depends(get_db)):
        table = require_table_membership_access(db,table_id,current_user)
        manage = can_manage_combat(table,current_user)
        assign = payload.method=="assign"
        if assign and not manage:
            raise HTTPException(status_code=403,detail="Добычу назначает мастер")
        _,combat = mutate_combat_state(db,table,expected_revision=payload.expected_revision,preserve_flurry=True)
        target = next((r for r in combat["entries"] if r["entry_id"]==payload.enemy_id and r["entry_type"]=="enemy"),None)
        if not target:
            raise HTTPException(status_code=422,detail="Противник недоступен")
        data = combat["enemy_loot"].setdefault(payload.enemy_id,{"items":[],"seen":[]})
        if assign:
            if not payload.name.strip() or len(data["items"])>=100:
                raise HTTPException(status_code=422,detail="Проверь название и количество стопок")
            item = new_pack_item(payload)
            data["items"].append({"id":uuid4().hex,"item":item})
            data["seen"]=[]
        else:
            actor = shared_action_actor(combat,table,current_user,manage,cost=None)
            if not pack_character(table,actor) or not loot_near(combat["scene_grid"],actor,target):
                raise HTTPException(status_code=422,detail="Нет доступной цели для осмотра")
            if actor["entry_id"] not in data["seen"]:
                spend_interaction(actor)
                data["seen"].append(actor["entry_id"])
        flag_modified(table,"settings")
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=manage)

    def spend_interaction(actor):
        resources = actor["turn_resources"]
        cost = "object_interaction_available" if resources["object_interaction_available"] else "action_available"
        if not resources[cost]:
            raise HTTPException(status_code=422,detail="Нет действия")
        resources[cost] = False

    def chest_view(table,raw,grid,viewer,manage,active):
        if not grid or not raw.get("chests"):
            return []
        actor = active if manage or active is viewer else None
        known = known_traps(chest_traps(raw,grid),actor or viewer)
        result = []
        for key,c in raw["chests"].items():
            x,y = (n*grid["grid_size_ft"] for n in c["cell"])
            if not manage and not (viewer and viewer["scene_state"] and point_is_visible(grid,viewer,{"x":x,"y":y})):
                continue
            row = {"cell":c["cell"],"state":c["state"]}
            if manage or key in known:
                row["rune"] = (c.get("trap") or {}).get("kind")
            if chest_near(grid,actor,c["cell"]):
                row.update(near=True,disarm=key in known,**lock_access(table,actor,c))
            if manage or (c["state"]=="open" and chest_near(grid,viewer,c["cell"])):
                row["items"] = [{"id":p["id"],"name":str(p["item"].get("name") or "Предмет"),
                                 "quantity":p["item"].get("quantity",1)} for p in c["items"]]
            result.append(row)
        return result

    @router.post("/gm/tables/{table_id}/combat/chest")
    def interact_chest(table_id:int,payload:ChestRequest,current_user:User=Depends(get_current_active_user),
                       db:Session=Depends(get_db)):
        table = require_table_membership_access(db,table_id,current_user)
        manage = can_manage_combat(table,current_user)
        edit = payload.method in ("place","remove")
        if edit and not manage:
            raise HTTPException(status_code=403,detail="Только мастер размещает сундуки")
        _,combat = mutate_combat_state(db,table,expected_revision=payload.expected_revision,preserve_flurry=edit)
        grid = combat["scene_grid"] or {}
        key = ",".join(map(str,payload.cell))
        chests = combat["chests"]
        c = chests.get(key)
        if not grid.get("opportunity_attacks"):
            raise HTTPException(status_code=422,detail="Нужна карта боя")
        if payload.method=="place":
            x,y = (n*grid["grid_size_ft"] for n in payload.cell)
            if c or scene_objects.obstructed(grid,[payload.cell]) or min(payload.cell)<0 or x>grid["width"] or y>grid["height"] or len(chests)>=200:
                raise HTTPException(status_code=422,detail="Выбери свободную клетку на карте")
            items = []
            if payload.name.strip():
                item = new_pack_item(payload)
                items.append({"id":uuid4().hex,"item":item})
            chests[key] = dict(cell=payload.cell,items=items,state="locked" if payload.locked else "closed",
                               dc=15,key_id=payload.key_id,trap=RuneTrap(kind=payload.rune).model_dump() if payload.rune else None)
        elif payload.method=="remove":
            if not c or c["items"]:
                raise HTTPException(status_code=422,detail="Удалить можно только пустой сундук")
            del chests[key]
        else:
            actor = shared_action_actor(combat,table,current_user,manage,cost="action" if payload.method=="disarm" else None)
            if not c or not chest_near(grid,actor,payload.cell):
                raise HTTPException(status_code=422,detail="Нет доступного сундука")
            if payload.method=="disarm":
                if key not in known_traps(chest_traps(combat,grid),actor,adjacent=True):
                    raise HTTPException(status_code=422,detail="Нет обнаруженной руны")
                attempt_disarm(table,combat,actor,c.pop("trap"))
            else:
                use_lock(table,combat,grid,actor,c,payload.method,chest=True)
                if c["state"]=="open" and c.get("trap"):
                    resolve_rune(combat,actor,c.pop("trap"))
        flag_modified(table,"settings")
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=manage)

    def apply_item_use(combat,actor,target,key,use):
        mechanic = use["effect"]
        if mechanic == "heal":
            count,sides,bonus = normalize_damage_dice(use["dice"])
            amount = sum(random.randint(1,sides) for _ in range(count))+bonus
            healed,raised = heal_shared_target(target,amount)
            return f"+{healed} ОЗ" + (" · в сознании, лежит" if raised else "")
        if mechanic == "periodic":
            set_periodic(target,use["rule"],"start",use["rounds"],None)
            return use["label"]
        if mechanic == "temp_hp":
            target["temp_hp"] = max(target["temp_hp"],use["amount"])
        elif mechanic == "cleanse":
            condition = use["condition"]
            target["condition_keys"] = [c for c in target["condition_keys"] if c!=condition]
            target["debuffs"] = [d for d in target["debuffs"] if not (
                isinstance(d,dict) and d.get("mechanic") in {"timed_condition","periodic"} and d.get("condition")==condition)]
            clear_finished_concentration(combat)
        elif mechanic in {"ac_bonus","speed_delta","resistance"}:
            turns = use["rounds"]
            target["buffs"] = [b for b in target["buffs"] if not isinstance(b,dict) or b.get("item_use")!=key]
            target["buffs"].append({
                "id":uuid4().hex,"cast_id":uuid4().hex,"item_use":key,"name":use["label"],
                "source_entry_id":actor["entry_id"],"target_entry_id":target["entry_id"],
                "mechanic":mechanic,"visibility":"public","remaining_rounds":turns,"duration_value":turns,
                "expires_at":[combat["round"]+turns,combat["turn_index"]],
                **{k:use[k] for k in ("amount","damage_type") if k in use},
            })
            if mechanic=="speed_delta" and target["turn_resources"]:
                target["turn_resources"]["movement_remaining"]=movement_left(target)
            return f"{use['label']} · {turns} р."
        else:
            raise HTTPException(status_code=422,detail="Эффект пока не поддерживается")
        return use["label"]

    @router.post("/gm/tables/{table_id}/combat/use-item")
    def use_pack_item(table_id:int,payload:ItemUseRequest,current_user:User=Depends(get_current_active_user),
                      db:Session=Depends(get_db)):
        table = require_table_membership_access(db,table_id,current_user)
        manage = can_manage_combat(table,current_user)
        _,combat = mutate_combat_state(db,table,expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat,table,current_user,manage,cost=None)
        char = pack_character(table,actor)
        if not char:
            raise HTTPException(status_code=422,detail="Нет активного листа")
        db.refresh(char,attribute_names=["data"],with_for_update=True)
        root = get_character_lss_root(char)
        matches = [i for i in carried_items(root) if i.get("instance_id")==payload.instance_id]
        if len(matches)!=1 or not transferable(matches[0]):
            raise HTTPException(status_code=422,detail="Предмет недоступен")
        item = matches[0]
        use = ITEM_USES.get(str(item.get("use_id")))
        target = next((r for r in combat["entries"] if r["entry_id"]==payload.target_entry_id),None)
        if not use or not item_target(combat["scene_grid"],actor,target,use):
            raise HTTPException(status_code=422,detail="Предмет или цель недоступны")
        resource = use["cost"]+"_available"
        if not actor["turn_resources"].get(resource):
            raise HTTPException(status_code=422,detail="Нет действия")
        outcome = apply_item_use(combat,actor,target,item["use_id"],use)
        actor["turn_resources"][resource]=False
        remaining = coerce_int(item.get("quantity",1),1)-1
        bag = [i for i in root["inventory"] if not isinstance(i,dict) or i.get("instance_id")!=payload.instance_id]
        if remaining:
            bag.append({**item,"quantity":remaining})
        write_pack(char,bag)
        map_action_event(combat,actor,f"{item.get('name')} · {target['name']} · {outcome} · осталось {remaining}")
        flag_modified(table,"settings")
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=manage)

    # Операции с боевыми предметами: передача, выбрасывание или подбор в общем состоянии стола.
    @router.post("/gm/tables/{table_id}/combat/pack")
    def move_pack_item(table_id: int, payload: PackRequest,
                       current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        manage = can_manage_combat(table, current_user)
        pickup = payload.operation == "pickup"
        drop = payload.operation == "drop"
        if payload.enemy_id and (not pickup or payload.chest is not None):
            raise HTTPException(status_code=422,detail="Неверный источник предмета")
        grant = payload.operation == "give" and payload.instance_id is None
        if grant and not manage:
            raise HTTPException(status_code=403, detail="Выдаёт только мастер")
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, preserve_flurry=True)
        rows, grid = combat["entries"], combat["scene_grid"] or {}
        piles = combat["ground_items"]
        target = next((r for r in rows if r["entry_id"] == payload.target_entry_id), None)
        source = None
        if not grant:
            actor = shared_action_actor(combat,table,current_user,manage,cost=None)
            source = pack_character(table,actor)
            if not source or not actor["scene_state"] or not payload.instance_id:
                raise HTTPException(status_code=422,detail="Нужен персонаж на карте и предмет")
            if payload.enemy_id:
                enemy = next((r for r in rows if r["entry_id"]==payload.enemy_id),None)
                data = combat["enemy_loot"].get(payload.enemy_id,{})
                if not loot_near(grid,actor,enemy) or actor["entry_id"] not in data.get("seen",[]):
                    raise HTTPException(status_code=422,detail="Сначала осмотри противника рядом")
                piles = data["items"]
            if payload.chest is not None:
                chest = combat["chests"].get(",".join(map(str,payload.chest)))
                if not (pickup or drop) or not chest or chest["state"]!="open" or not chest_near(grid,actor,payload.chest):
                    raise HTTPException(status_code=422,detail="Сундук недоступен")
                piles = chest["items"]
            if pickup or drop:
                target = actor
            else:
                options = pack_options(table,grid,rows,actor,actor,manage)
                if not any(t["id"] == payload.target_entry_id for t in options.get("targets", [])):
                    raise HTTPException(status_code=422, detail="Нужен видимый союзник в пределах 5 фт.")
            spend_interaction(actor)
        dest = pack_character(table,target)
        if not dest or not combat["active"] or not grid.get("opportunity_attacks"):
            raise HTTPException(status_code=422, detail="Нет получателя в бою")
        chars = {dest.id:dest}
        if source:
            chars[source.id] = source
        for key in sorted(chars):
            db.refresh(chars[key], attribute_names=["data"], with_for_update=True)
        bag = get_character_lss_root(dest).get("inventory", [])
        if not isinstance(bag,list):
            raise HTTPException(status_code=409, detail="Проверь инвентарь получателя")
        if grant:
            name = (payload.name or "").strip()
            if not name:
                raise HTTPException(status_code=422, detail="Укажи название")
            item = new_pack_item(payload)
        elif pickup:
            allowed = piles if payload.chest is not None or payload.enemy_id else ground_view(piles,grid,actor,False,True)
            if not any(p["id"] == payload.instance_id for p in allowed):
                raise HTTPException(status_code=422,detail="Нет доступного предмета в пределах 5 фт.")
            pile = next(p for p in piles if p["id"]==payload.instance_id)
            item, rest = split_stack(pile["item"],payload.quantity)
            piles.remove(pile)
            if rest:
                piles.append({**pile,"item":rest})
        else:
            root = get_character_lss_root(source)
            matches = [i for i in carried_items(root) if i.get("instance_id")==payload.instance_id]
            if len(matches)!=1 or not transferable(matches[0]):
                raise HTTPException(status_code=409,detail="Предмет недоступен")
            original=matches[0]
            item, rest = split_stack(original,payload.quantity)
            remaining = [i for i in root["inventory"] if not isinstance(i,dict) or i.get("instance_id")!=payload.instance_id]
            if rest:
                remaining.append(rest)
            write_pack(source,remaining)
        if drop:
            position = actor["scene_state"]
            point = {k:position[k] for k in ("x","y","z")}
            piles.append({"id":uuid4().hex,"item":item,"point":point})
        else:
            if any(isinstance(i,dict) and i.get("instance_id")==item["instance_id"] for i in bag):
                raise HTTPException(status_code=409,detail="Предмет уже в рюкзаке")
            write_pack(dest,[*bag,item])
        label = ("В сундуке" if payload.chest is not None else "На земле") if drop else "Получено"
        map_action_event(combat,target,f"{label} · {item.get('name') or 'Предмет'} ×{item.get('quantity',1)}")
        flag_modified(table, "settings")
        db.commit()
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=manage)

    @router.post("/gm/tables/{table_id}/combat/door")
    def interact_door(table_id: int, payload: DoorRequest,
                      current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        grid = combat["scene_grid"]
        def matches(d):
            return {tuple(d["a"]), tuple(d["b"])} == {payload.a, payload.b}
        if not any(matches(d) and touches_door(grid, actor, d) for d in visible_doors(grid, actor)):
            raise HTTPException(status_code=422, detail="Встань рядом с доступной дверью")
        door = next(d for d in grid["doors"] if matches(d))
        use_lock(table,combat,grid,actor,door,payload.method)
        for row in combat["entries"]:
            update_stealth_detection(combat, row)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/disarm")
    def disarm_rune(table_id: int, payload: DisarmRequest,
                    current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost="action")
        grid = combat["scene_grid"]
        key = ",".join(map(str, payload.cell))
        if key not in known_traps(grid, actor, adjacent=True):
            raise HTTPException(status_code=422, detail="Нет доступной руны в пределах 5 фт.")
        attempt_disarm(table,combat,actor,grid["traps"].pop(key))
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/search")
    def search_shared_combat(
        table_id: int, payload: SharedActionCostRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost="action")
        if payload.cost != "action" or not actor["scene_state"]:
            raise HTTPException(status_code=422, detail="Поиск на карте требует основного действия")
        actor["turn_resources"]["action_available"] = False
        natural, dice = roll_d20(actor, "check")
        # Existing sheets and imported stat blocks store 10 + Perception.
        total = natural + actor["passive_perception"] - 10
        found = bool(known_traps(combat["scene_grid"], actor, search=total))
        found |= bool(known_traps(chest_traps(combat,combat["scene_grid"]),actor,search=total))
        for target in combat["entries"]:
            point = target["scene_state"]
            if (not point or target["entry_type"] == actor["entry_type"] or target["stealth_total"] is None
                    or target["hp_current"] <= 0 or actor["entry_id"] in target["stealth_spotted_by"]
                    or (actor["entry_type"] == "member" and not point.get("visible_to_players"))
                    or not stealth_observer_in_range(combat["scene_grid"], actor, target)
                    or total <= target["stealth_total"]):
                continue
            target["stealth_spotted_by"].append(actor["entry_id"])
            update_stealth_detection(combat, target)
            found = True
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "search_check": True,
                                        "total": total, "found": found, **dice}
        append_combat_log(combat, type="check", event_type="check", entry_id=actor["entry_id"],
                          actor_name=actor["name"], roll_total=total, visibility="gm_only",
                          text=f"{actor['name']}: Поиск, Внимательность {total}{reroll_text(dice)}")
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/hide")
    def hide_shared_combatant(
        table_id: int, payload: SharedActionCostRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=payload.cost)
        if payload.cost == "bonus_action" and not actor["bonus_hide"]:
            raise HTTPException(status_code=422, detail="Персонаж может совершить Засаду только за основное действие")
        grid = combat["scene_grid"]
        observers = opposing_observers(combat, actor)
        if not actor["scene_state"] or (observers and all(clearly_sees_combatant(grid, viewer, actor) for viewer in observers)):
            raise HTTPException(status_code=422, detail="Противники ясно видят персонажа. Нужно выйти из поля зрения.")
        actor["turn_resources"][f"{payload.cost}_available"] = False
        natural, dice = roll_d20(actor, "check")
        total = natural + actor["stealth_modifier"]
        actor["stealth_total"] = total
        actor["stealth_spotted_by"] = []
        actor["scene_state"]["detected_by"] = []
        update_stealth_detection(combat, actor)
        combat["last_shared_attack"] = {
            "actor_id": actor["entry_id"], "hide_check": True, "total": total, **dice,
            "hidden": actor["stealth_total"] is not None,
        }
        append_combat_log(
            combat, type="check", event_type="check", entry_id=actor["entry_id"], actor_name=actor["name"],
            roll_total=total, visibility="gm_only", text=f"{actor['name']}: Засада, Скрытность {total}{reroll_text(dice)}",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/stand")
    def stand_shared_combatant(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None, allow_turned=True)
        conditions = combat_conditions(actor)
        if "prone" not in conditions:
            raise HTTPException(status_code=422, detail="Персонаж уже стоит")
        resources = actor["turn_resources"]
        speed = effective_speed(actor)
        if speed <= 0 or conditions.intersection({"grappled", "restrained"}):
            raise HTTPException(status_code=422, detail="При нулевой скорости встать нельзя")
        if conditions.intersection({"slowed", "hasted"}) or any(
            effect.get("mechanic") not in {"ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta", "dodge", "turned", "next_attack_advantage", "melee_hit_rider", "hp_max_bonus", "difficult_ground", "resistance", "periodic", "timed_condition"} for effect in actor["buffs"] + actor["debuffs"]
        ):
            raise HTTPException(status_code=422, detail="Требуется расчёт текущей скорости с учётом эффектов")
        cost = speed / 2
        if movement_left(actor) < cost:
            raise HTTPException(status_code=422, detail="Для подъёма не хватает движения")
        actor["condition_keys"].remove("prone")
        resources["run_up_ft"] = 0
        resources["movement_used"] = round(resources["movement_used"] + cost, 8)
        resources["movement_remaining"] = movement_left(actor)
        append_combat_log(
            combat, type="move", event_type="move", actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: встаёт, расход {cost:g} фт. движения",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def clear_bonus_approach(entry: dict) -> None:
        if entry["turn_resources"]:
            entry["turn_resources"].update(approach_target_id=None, approach_remaining=0)

    def approach_target(combat: dict, actor: dict, target_id: str | None, can_manage: bool) -> dict:
        target = find_combat_entry(combat, entry_id=target_id) if target_id else None
        if not target or target["entry_type"] == actor["entry_type"] or target["hp_current"] <= 0 or not target["scene_state"]:
            raise HTTPException(status_code=422, detail="Выбери живого противника")
        if (not can_manage and not target["scene_state"].get("visible_to_players")) or not clearly_sees_combatant(combat["scene_grid"], actor, target):
            raise HTTPException(status_code=422, detail="Орк должен видеть цель сближения")
        return target

    def end_surprise(entry: dict) -> None:
        if "surprised" in entry["condition_keys"]:
            entry["condition_keys"].remove("surprised")

    @router.post("/gm/tables/{table_id}/combat/dodge")
    def dodge_shared_combatant(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, allow_turned=True)
        if turning_sources(combat, actor) and opening_to_flee(combat, actor):
            raise HTTPException(status_code=422, detail="Изгнанное существо должно попытаться уйти, пока путь открыт")
        apply_shared_dodge(combat, actor, "Уклонение")
        actor["turn_resources"]["action_available"] = False
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def opening_to_flee(combat: dict, actor: dict) -> bool:
        grid, origin = combat["scene_grid"], actor["scene_state"]
        if not origin or grid.get("movement_rules") != "basic_grid":
            return False
        step = grid["grid_size_ft"]
        budget = movement_left(actor) + dash_speed(actor)
        sources = turning_sources(combat, actor)
        start = (round(origin["x"] / step), round(origin["y"] / step))
        for dx, dy in ((0, -1), (0, 1), (-1, 0), (1, 0)):
            destination = (start[0] + dx, start[1] + dy)
            x, y = round(destination[0] * step, 8), round(destination[1] * step, 8)
            cost = step * (2 if footprint_on_difficult_ground(combat, actor, destination, origin["z"]) else 1)
            if (cost <= budget and footprint_fits_map(grid, actor, x, y)
                    and can_move_while_turned(origin, {**origin, "x": x, "y": y}, sources)
                    and not footprint_path_blocked(grid, actor, origin, x, y, [start, destination])
                    and not occupied_grid_landing(combat["entries"], actor, x, y, step)):
                return True
        return False

    def clear_turn_movement_bonuses(entry: dict) -> None:
        resources = entry["turn_resources"]
        if resources:
            resources.update(dash_ft=0, dash_count=0, run_up_ft=0, jump_multiplier=1)
            resources["movement_remaining"] = movement_left(entry)

    @router.post("/gm/tables/{table_id}/combat/dash")
    def dash_shared_combatant(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, allow_turned=True)
        apply_shared_dash(combat, actor, "Рывок")
        actor["turn_resources"]["action_available"] = False
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def dash_speed(actor: dict) -> float:
        if not actor["turn_resources"] or combat_conditions(actor) & {"grappled", "restrained", "slowed", "hasted"} or any(
            not isinstance(effect, dict) or effect.get("mechanic") not in {
                "ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta", "dodge", "turned", "next_attack_advantage", "melee_hit_rider", "hp_max_bonus", "difficult_ground", "resistance", "periodic", "timed_condition",
            } for effect in actor["buffs"] + actor["debuffs"]
        ):
            return 0
        return effective_speed(actor)

    def apply_shared_dash(combat: dict, actor: dict, name: str) -> None:
        speed = dash_speed(actor)
        if speed <= 0:
            raise HTTPException(status_code=422, detail="Рывок недоступен при текущей скорости или эффектах движения")
        resources = actor["turn_resources"]
        resources["dash_count"] = resources.get("dash_count", 0) + 1
        resources["movement_remaining"] = movement_left(actor)
        append_combat_log(
            combat, type="move", event_type="move", entry_id=actor["entry_id"], actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: {name}, +{speed:g} фт. движения до конца хода",
        )

    @router.post("/gm/tables/{table_id}/combat/approach")
    def start_bonus_approach(
        table_id: int, payload: CombatApproachRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost="bonus_action")
        resources = actor["turn_resources"]
        if not actor["bonus_approach"] or not actor["scene_state"] or effective_speed(actor) <= 0 or combat_conditions(actor).intersection(
            {"grappled", "restrained", "prone", "slowed", "hasted"}
        ):
            raise HTTPException(status_code=422, detail="Бонусное сближение недоступно")
        approach_target(combat, actor, payload.target_entry_id, can_manage)
        resources.update(bonus_action_available=False, approach_target_id=payload.target_entry_id,
                         approach_remaining=effective_speed(actor))
        append_combat_log(
            combat, type="move", event_type="move", entry_id=actor["entry_id"], actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: бонусное сближение с противником",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    @router.post("/gm/tables/{table_id}/combat/step")
    def step_combat_token(
        table_id: int,
        payload: CombatStepRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        grid = combat["scene_grid"]
        if not grid or grid.get("movement_rules") != "basic_grid":
            raise HTTPException(status_code=422, detail="Для сцены не включено движение по простой сетке")

        entries = combat["entries"]
        index = combat["turn_index"]
        if not combat["active"] or index >= len(entries) or entries[index]["entry_id"] != payload.entry_id:
            raise HTTPException(status_code=422, detail="Сейчас не ход этого участника")
        entry = entries[index]
        if not can_manage and (not grid.get("opportunity_attacks") or not user_controls_combatant(table, current_user.id, entry)):
            raise HTTPException(status_code=403, detail="Игрок может двигать только своего персонажа")
        position = entry["scene_state"]
        resources = entry["turn_resources"]
        if position is None or resources is None:
            raise HTTPException(status_code=422, detail="У участника нет сохранённой позиции или ресурсов")

        conditions = combat_conditions(entry)
        if entry["hp_current"] <= 0 or conditions.intersection(
            {"dead", "unconscious", "paralyzed", "stunned", "grappled", "restrained", "surprised"}
        ):
            raise HTTPException(status_code=422, detail="Состояние блокирует движение")
        unknown_effect = any(not isinstance(effect, dict) or effect.get("mechanic") not in {"ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta", "dodge", "turned", "next_attack_advantage", "melee_hit_rider", "hp_max_bonus", "difficult_ground", "resistance", "periodic", "timed_condition"}
                             for effect in entry["buffs"] + entry["debuffs"])
        if conditions.intersection({"slowed", "hasted", "prone", "difficult_terrain"}) or unknown_effect:
            raise HTTPException(status_code=422, detail="Для участника требуется расчёт эффектов движения")

        step = grid["grid_size_ft"]
        dx, dy = {"n": (0, -1), "s": (0, 1), "e": (1, 0), "w": (-1, 0)}[payload.direction]
        jump = payload.jump_cells > 0
        cells = payload.jump_cells or 1
        distance = cells * step
        membership = next((row for row in table.memberships if row.id == entry["membership_id"]), None) if jump else None
        if jump:
            if payload.bonus_approach or conditions & {"incapacitated", "petrified"}:
                raise HTTPException(status_code=422, detail="Прыжок недоступен при текущем состоянии или виде движения")
            if distance > jump_range(entry, membership):
                raise HTTPException(status_code=422, detail="Клетка вне дальности прыжка")
        x, y = round(position["x"] + dx * distance, 8), round(position["y"] + dy * distance, 8)
        if not footprint_fits_map(grid, entry, x, y):
            raise HTTPException(status_code=422, detail="Клетка находится за пределами карты")
        sources = turning_sources(combat, entry)
        if sources and (payload.bonus_approach or not can_move_while_turned(position, {**position, "x": x, "y": y}, sources)):
            raise HTTPException(status_code=422, detail="Изгнанное существо должно двигаться от источника")
        origin = (round(position["x"] / step), round(position["y"] / step))
        if abs(position["x"] - origin[0] * step) > 1e-7 or abs(position["y"] - origin[1] * step) > 1e-7:
            raise HTTPException(status_code=422, detail="Токен находится вне узлов сетки")
        destination = (origin[0] + dx * cells, origin[1] + dy * cells)
        path_nodes = [(origin[0] + dx * i, origin[1] + dy * i) for i in range(cells + 1)]
        solid = {tuple(c["cell"]) for c in (combat.get("chests") or {}).values()}
        def chest_at(body, px, py):
            side = combat_footprint(body)
            return any((round(px/step)+i,round(py/step)+j) in solid for i in range(side) for j in range(side))
        if chest_at(entry,x,y):
            raise HTTPException(status_code=422, detail="Клетка занята сундуком")
        if footprint_path_blocked(grid, entry, position, x, y, path_nodes):
            raise HTTPException(status_code=422, detail="Путь перекрыт препятствием")
        rise = level_change(grid, entry, x, y)
        if payload.climb and (jump or payload.bonus_approach or not rise or payload.confirm_fall):
            raise HTTPException(status_code=422, detail="Для лазания нужен отдельный шаг с перепадом высоты")
        plan = climb_plan(combat, entry, origin, destination, rise) if rise and not jump else None
        climb = plan if payload.climb else None
        if plan and plan["dc"] and not climb and rise > -10:
            raise HTTPException(status_code=422, detail="Выбери лазание с проверкой Атлетики")
        if (rise > 5 and not climb) or (jump and any(level_change(grid, entry, ix*step, iy*step) > 0 for ix, iy in path_nodes)):
            raise HTTPException(status_code=422, detail="Слишком высокий уступ")
        dragged = held_by(combat, entry)
        if dragged and rise:
            raise HTTPException(status_code=422, detail="Перед сменой высоты отпустите цель")
        obstacles = entries
        if dragged and jump:
            raise HTTPException(status_code=422, detail="Перед прыжком отпустите цель")
        if dragged and not grapple_from(dragged, entry["entry_id"]).get("drag", True):
            if combatant_distance(entry, dragged, step, origin={**position, "x": x, "y": y}) > 5:
                raise HTTPException(status_code=422, detail="Цель окажется вне досягаемости. Включите перетаскивание или отпустите её")
        elif dragged:
            obstacles = [row for row in entries if row is not entry and row is not dragged]
            point = dragged["scene_state"]
            end = drag_destination(dragged, position, x, y)
            tx, ty = round(point["x"] / step), round(point["y"] / step)
            if (chest_at(dragged,end["x"],end["y"]) or level_change(grid, dragged, end["x"], end["y"]) or not footprint_fits_map(grid, dragged, end["x"], end["y"])
                    or footprint_path_blocked(grid, dragged, point, end["x"], end["y"], [(tx, ty), (tx+dx, ty+dy)])
                    or occupied_grid_landing(obstacles, dragged, end["x"], end["y"], step)):
                raise HTTPException(status_code=422, detail="Путь захваченной цели перекрыт")
        if occupied_grid_landing(obstacles, entry, x, y, step, rise):
            raise HTTPException(status_code=422, detail="Клетка занята")

        difficult = footprint_on_difficult_ground(combat, entry, destination, position["z"] + rise)
        cost = climb["cost"] if climb else distance * (2 if difficult and not jump else 1) + max(0, rise)
        water = None
        surfaces = footprint_surfaces(grid, entry, destination)
        if not jump and not climb and surfaces & {"water", "rapids"}:
            native = not payload.bonus_approach and bool(entry.get("swim_ft")) and movement_left(entry, True) >= cost
            if not native:
                cost += distance
            water = {"native": native, "dc": 15 if "rapids" in surfaces else None}
        landing_check = jump_stats(entry, membership)[1] if jump and difficult else None
        if payload.bonus_approach:
            remaining = resources.get("approach_remaining", 0)
            if not entry["bonus_approach"] or remaining <= 0:
                raise HTTPException(status_code=422, detail="Запас бонусного сближения недоступен")
            point = approach_target(combat, entry, resources.get("approach_target_id"), can_manage)["scene_state"]
            if math.hypot(x - point["x"], y - point["y"]) >= math.hypot(position["x"] - point["x"], position["y"] - point["y"]):
                raise HTTPException(status_code=422, detail="Бонусный шаг должен приближать к выбранному противнику")
        else:
            remaining = movement_left(entry, bool(water and water["native"]))
        if remaining < cost:
            raise HTTPException(status_code=422, detail="Не хватает движения")
        if rise <= -10 and not climb and not payload.confirm_fall:
            raise HTTPException(status_code=409, detail={"fall_ft": -rise})
        candidates = simple_opportunity_attacks(combat, entry, x, y)
        if candidates:
            combat["movement_reaction"] = {
                "id": uuid4().hex, "mover_entry_id": entry["entry_id"],
                "x": x, "y": y, "cost": cost, "candidates": candidates, "bonus_approach": payload.bonus_approach,
                "jump": jump, "landing_check": landing_check, "climb": climb, "water": water,
            }
            advance_movement_reaction(combat, combat["movement_reaction"], entry)
        else:
            commit_basic_step(combat, entry, x, y, cost, bonus_approach=payload.bonus_approach, jump=jump, landing_check=landing_check, climb=climb, water=water)
        settle_reactions(table,combat)
        db.commit()
        return {
            "status": "waiting" if combat.get("pending_defense") or combat.get("movement_reaction") else "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=can_manage),
        }

    @router.get("/gm/tables/{table_id}/map-image")
    def get_scene_image(table_id:int, version:str, current_user:User=Depends(get_current_active_user),
                        db:Session=Depends(get_db)):
        table = require_table_membership_access(db,table_id,current_user)
        combat = (table.settings or {}).get("combat") or {}
        if (not re.fullmatch("[a-f0-9]{32}",version) or version != combat.get("map_image")
                or not combat.get("active") and not can_manage_combat(table,current_user)):
            raise HTTPException(404,"Фон недоступен")
        path = image_path(table_id,version)
        if not path.is_file():
            raise HTTPException(404,"Фон не найден")
        return FileResponse(path,media_type="image/png",headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"})

    @router.put("/gm/tables/{table_id}/map-image")
    async def put_scene_image(table_id:int, request:Request, expected_revision:int, remove:bool=False,
                              columns:int|None=Query(default=None,ge=4,le=100),
                              current_user:User=Depends(get_current_active_user), db:Session=Depends(get_db)):
        table = require_table_gm_access(db,table_id,current_user)
        data, width, height = (None,0,0) if remove else await read_png(request)
        _, combat = mutate_combat_state(db,table,expected_revision=expected_revision,preserve_flurry=True)
        grid = dict(combat.get("scene_grid") or {})
        if combat["active"] or not grid.get("opportunity_attacks"):
            raise HTTPException(409,"Менять фон можно до начала общего боя")
        if columns is not None and not remove:
            if (grid.get("backdrop") or combat.get("chests") or combat.get("ground_items") or combat.get("zones")
                or any(grid.get(k) for k in ("doors","traps","surfaces","elevations","climbs","walls",
                    "blocked_edges","difficult_cells","lights","light_zones","objects","merchants","starts"))):
                raise HTTPException(409,"На карте есть объекты. Сохраните текущий размер поля.")
            rows = round(columns * height / width)
            if not 4 <= rows <= 100:
                raise HTTPException(422,"Выберите масштаб от 4 до 100 клеток по каждой стороне")
            grid.update(width=columns*grid["grid_size_ft"],height=rows*grid["grid_size_ft"])
            combat["scene_grid"] = grid
        flag_modified(table,"settings")
        save_image(db,table_id,combat,data)
        return serialize_combat(table,viewer_user_id=current_user.id,can_manage=True)

    # Изменение общей сцены через проверяемый серверный запрос; не заменять весь снимок без учёта версии и прав.
    @router.patch("/gm/tables/{table_id}/combat")
    def update_combat_state(
        table_id: int,
        payload: UpdateCombatStateRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        if payload.scene_preset and (payload.expected_revision is None or payload.model_fields_set - {"scene_preset","expected_revision"}):
            raise HTTPException(status_code=422,detail="Выберите карту отдельным запросом с версией сцены")
        if (payload.scene_grid is not None or payload.entry_runtime is not None) and payload.expected_revision is None:
            raise HTTPException(status_code=422, detail="Для сохранения сцены нужна версия боя")
        # Editing the map is not an intervening action by the active combatant.
        map_only = (payload.scene_grid is not None and not payload.entry_runtime
                    and payload.active is None and payload.round is None and payload.turn_index is None)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision, preserve_flurry=map_only)
        entries = combat.get("entries", [])
        if payload.scene_preset:
            prepare_fort(combat)

        if payload.scene_grid is not None:
            if any(
                wall.x1 > payload.scene_grid.width or wall.x2 > payload.scene_grid.width
                or wall.y1 > payload.scene_grid.height or wall.y2 > payload.scene_grid.height
                or (wall.x1 == wall.x2) == (wall.y1 == wall.y2)
                for wall in payload.scene_grid.walls or []
            ):
                raise HTTPException(status_code=422, detail="Стена должна быть прямой и находиться внутри карты")
            grid = payload.scene_grid
            occupied = set()
            solid = set()
            for item in grid.objects:
                footprint = set(scene_objects.cells(item.model_dump()))
                if (occupied & footprint or any(x*grid.grid_size_ft > grid.width or y*grid.grid_size_ft > grid.height
                                               for x,y in footprint)):
                    raise HTTPException(422,"Объекты пересекаются или выходят за границу карты")
                occupied.update(footprint)
                if item.blocks_movement:
                    solid.update(footprint)
            if solid:
                taken = set(grid.starts.values())
                taken.update(tuple(c["cell"]) for c in combat["chests"].values())
                taken.update(tuple(map(int,key.split(","))) for key in grid.merchants if re.fullmatch(r"[0-9]{1,7},[0-9]{1,7}",key))
                if combat["active"]:
                    for row in entries:
                        if row.get("scene_state"):
                            taken.update((round(pt["x"]/grid.grid_size_ft),round(pt["y"]/grid.grid_size_ft))
                                         for pt in occupied_points(grid.model_dump(),row))
                if taken & solid:
                    raise HTTPException(422,"Клетка занята участником, торговцем или сундуком")
            if grid.merchants:
                ids = set(grid.merchants.values())
                if (len(ids) != len(grid.merchants) or db.query(Trader).filter(Trader.id.in_(ids)).count() != len(ids)):
                    raise HTTPException(422, "Проверьте выбранного торговца")
                for key, tid in grid.merchants.items():
                    if not re.fullmatch(r"(0|[1-9][0-9]{0,6}),(0|[1-9][0-9]{0,6})",key):
                        raise HTTPException(422,"Некорректная клетка")
                    x,y = map(int,key.split(","))
                    if x*grid.grid_size_ft > grid.width or y*grid.grid_size_ft > grid.height:
                        raise HTTPException(422,"Торговец за пределами карты")
                    if not merchant_allowed(table,tid) and (combat["scene_grid"].get("merchants") or {}).get(key)!=tid:
                        raise HTTPException(403,"Торговец закрыт для стола")
            if grid.starts:
                allowed = {e["entry_id"] for e in entries if e["entry_type"]=="enemy"}
                allowed.update(f"member:{m.id}" for m in table.memberships if m.status=="active" and m.role_in_table!="gm")
                if combat["active"] or not grid.opportunity_attacks or grid.starts.keys() - allowed:
                    raise HTTPException(status_code=422, detail="Проверьте участников расстановки")
                if len(set(grid.starts.values())) != len(grid.starts) or any(
                    min(x,y)<0 or x*grid.grid_size_ft>grid.width or y*grid.grid_size_ft>grid.height
                    for x,y in grid.starts.values()
                ):
                    raise HTTPException(status_code=422, detail="Выберите свободную клетку карты")
            seen_edges = set()
            for edge in [*grid.climbs, *grid.doors]:
                key = frozenset((edge.a, edge.b))
                if (key in seen_edges or sum(abs(a-b) for a,b in zip(edge.a, edge.b)) != 1
                        or any(x*grid.grid_size_ft > grid.width or y*grid.grid_size_ft > grid.height for x,y in key)):
                    raise HTTPException(status_code=422, detail="Выбери две соседние клетки карты")
                seen_edges.add(key)
            for key in grid.elevations.keys() | grid.surfaces.keys() | grid.traps.keys():
                z = grid.elevations.get(key, 0)
                if not re.fullmatch(r"(0|[1-9][0-9]{0,6}),(0|[1-9][0-9]{0,6})", key) or abs(z) > 300 or z % 5:
                    raise HTTPException(status_code=422, detail="Неверная клетка или высота")
                x, y = (int(n) * grid.grid_size_ft for n in key.split(","))
                if x > grid.width or y > grid.height:
                    raise HTTPException(status_code=422, detail="Рельеф за пределами карты")
            old = combat["scene_grid"] or {}
            if any(c["cell"][0]*grid.grid_size_ft>grid.width or c["cell"][1]*grid.grid_size_ft>grid.height
                   for c in combat["chests"].values()):
                raise HTTPException(status_code=422,detail="Сундук окажется за пределами карты")
            new = grid.model_dump(exclude_none=True)
            for row in entries:
                point = row.get("scene_state")
                if point:
                    args = (point["x"], point["y"], combat_footprint(row))
                    point["z"] += ground_level(new, *args) - ground_level(old, *args)
            if any(src.x > grid.width or src.y > grid.height or src.bright_ft > src.dim_ft for src in grid.lights):
                raise HTTPException(status_code=422, detail="Проверь положение и радиусы источника света")
            combat["scene_grid"] = grid.model_dump(exclude_none=True)

        if payload.entry_runtime is not None:
            entries_by_id = {entry["entry_id"]: entry for entry in entries}
            updated_ids = set()
            grid = combat["scene_grid"]
            for update in payload.entry_runtime:
                if update.entry_id not in entries_by_id or update.entry_id in updated_ids:
                    raise HTTPException(status_code=422, detail="Некорректный участник обновления боя")
                if grid and (update.scene_state.x > grid["width"] or update.scene_state.y > grid["height"]):
                    raise HTTPException(status_code=422, detail="Токен находится за пределами карты")
                effects = (update.timed_buffs or []) + (update.timed_debuffs or [])
                if update.health is not None and update.health.hp_current > update.health.hp_max:
                    raise HTTPException(status_code=422, detail="Текущие HP превышают максимум")
                if len({effect.id for effect in effects}) != len(effects) or any(
                    effect.target_entry_id != update.entry_id or effect.remaining_rounds > effect.duration_value
                    for effect in effects
                ):
                    raise HTTPException(status_code=422, detail="Некорректный временный эффект")
                updated_ids.add(update.entry_id)
            for update in payload.entry_runtime:
                entry = entries_by_id[update.entry_id]
                resources = update.turn_resources.model_dump()
                previous_position = entry["scene_state"] or {}
                entry["scene_state"] = update.scene_state.model_dump()
                if any(previous_position.get(axis) != entry["scene_state"][axis] for axis in ("x", "y", "z")):
                    resources["run_up_ft"] = 0
                entry["turn_resources"] = resources
                if update.condition_keys is not None:
                    entry["condition_keys"] = list(dict.fromkeys(update.condition_keys))
                if update.timed_buffs is not None:
                    hp_buffs = [effect for effect in entry["buffs"] if isinstance(effect, dict) and (effect.get("mechanic") in {"hp_max_bonus","periodic"} or effect.get("item_use"))]
                    hp_buff_ids = {row["id"] for row in hp_buffs}
                    entry["buffs"] = hp_buffs + [effect.model_dump() for effect in update.timed_buffs if effect.id not in hp_buff_ids]
                if update.timed_debuffs is not None:
                    periodic = [d for d in entry["debuffs"] if isinstance(d,dict) and d.get("mechanic")=="periodic"]
                    entry["debuffs"] = periodic + [effect.model_dump() for effect in update.timed_debuffs
                                                   if not any(d["id"]==effect.id for d in periodic)]
                resources["movement_remaining"] = movement_left(entry)
                if update.health is not None:
                    was_down = entry["hp_current"] == 0
                    entry.update(update.health.model_dump())
                    if not was_down and entry["hp_current"] == 0:
                        flag_marked_target_dropped(combat, entry)
                    if entry["hp_current"] > 0:
                        reset_death_saves(entry)
                        if was_down:
                            entry["condition_keys"] = sorted(set(entry["condition_keys"]) - {"unconscious", "dying", "down", "stable", "dead"})
                if entry["hp_current"] <= 0 or "unconscious" in entry["condition_keys"]:
                    clear_attack_marks(combat, entry)
                if entry["hp_current"] <= 0 or combat_conditions(entry).intersection(
                    {"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
                ):
                    end_shared_concentration(combat, entry)
                clear_invalid_dodge(entry)
                if update.attacks_per_action is not None:
                    entry["attacks_per_action"] = update.attacks_per_action
                if update.spells is not None:
                    entry["spells"] = [spell.model_dump() for spell in update.spells]
                if update.spell_slots is not None:
                    slots = update.spell_slots
                    if len({slot.level for slot in slots}) != len(slots) or any(slot.remaining > slot.total for slot in slots):
                        raise HTTPException(status_code=422, detail="Некорректный пул ячеек")
                    entry["spell_slots"] = [slot.model_dump() for slot in slots]

        if payload.active is not None:
            combat["active"] = bool(payload.active)
        if payload.round is not None:
            combat["round"] = max(1, int(payload.round))
            append_combat_log(
                combat,
                type="round",
                event_type="round",
                actor_name="Система",
                visibility="public",
                round=combat["round"],
                text=f"Раунд {combat['round']}",
            )
        if payload.turn_index is not None:
            previous_turn = coerce_int(combat.get("turn_index"), 0)
            combat["turn_index"] = min(max(0, int(payload.turn_index)), max(len(entries) - 1, 0))
            if combat["turn_index"] != previous_turn or payload.round is not None:
                if entries and (combat.get("scene_grid") or {}).get("opportunity_attacks"):
                    if previous_turn < len(entries):
                        clear_disengage(entries[previous_turn])
                        clear_bonus_approach(entries[previous_turn])
                        clear_turn_movement_bonuses(entries[previous_turn])
                        end_surprise(entries[previous_turn])
                    incoming = entries[combat["turn_index"]]
                    if incoming["turn_resources"] is not None:
                        incoming["turn_resources"]["reaction_available"] = True
                build_turn_log_entry(combat)

        sync_carried_lights(combat, strict=payload.scene_grid is not None)
        if (payload.scene_grid is not None or payload.entry_runtime) and (combat["scene_grid"] or {}).get("opportunity_attacks"):
            for row in entries:
                if row["scene_state"]:
                    update_stealth_detection(combat, row)

        flag_modified(table, "settings")
        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.patch("/gm/tables/{table_id}/combat/members/{membership_id}")
    def update_combatant(
        table_id: int,
        membership_id: int,
        payload: UpdateCombatantRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        membership = next((row for row in table.memberships if row.id == membership_id), None)
        if not membership:
            raise HTTPException(status_code=404, detail="Участник стола не найден")

        _, combat = mutate_combat_state(db, table)
        entry = next((row for row in combat.get("entries", []) if int(row.get("membership_id") or 0) == membership_id), None)
        if not entry:
            character = None
            if membership.selected_character_id:
                character = (
                    db.query(Character)
                    .filter(
                        Character.id == membership.selected_character_id,
                        Character.user_id == membership.user_id,
                    )
                    .first()
                )
            snapshot = extract_character_combat_snapshot(character, membership)
            entry = normalize_combat_entry(
                {
                    "membership_id": membership.id,
                    "entry_id": f"member:{membership.id}",
                    "entry_type": "member",
                    "user_id": membership.user_id,
                    "selected_character_id": membership.selected_character_id or 0,
                    "name": snapshot["name"],
                    "role_in_table": membership.role_in_table,
                    "hp_current": snapshot["hp_current"],
                    "hp_max": snapshot["hp_max"],
                    "ac": snapshot["ac"],
                    "initiative": snapshot["initiative"],
                    "status": "ready",
                    "notes": "",
                    "source": "table",
                }
            )
            combat["entries"] = [*combat.get("entries", []), entry]

        if payload.name is not None:
            entry["name"] = str(payload.name or "").strip() or entry["name"]
        if payload.hp_current is not None:
            entry["hp_current"] = max(0, int(payload.hp_current))
        if payload.hp_max is not None:
            entry["hp_max"] = max(0, int(payload.hp_max))
            if entry["hp_current"] > entry["hp_max"] and entry["hp_max"] > 0:
                entry["hp_current"] = entry["hp_max"]
        if payload.ac is not None:
            entry["ac"] = max(0, int(payload.ac))
        if payload.initiative is not None:
            entry["initiative"] = int(payload.initiative)
        if payload.status is not None:
            entry["status"] = str(payload.status or "").strip() or entry["status"]
        if payload.notes is not None:
            entry["notes"] = str(payload.notes or "").strip()

        combat["entries"] = sorted(
            [normalize_combat_entry(row, index) for index, row in enumerate(combat.get("entries", []))],
            key=lambda row: (-coerce_int(row.get("initiative"), 0), row.get("name", "")),
        )
        combat["turn_index"] = min(max(0, coerce_int(combat.get("turn_index"), 0)), max(len(combat["entries"]) - 1, 0))

        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.post("/gm/tables/{table_id}/combat/enemies")
    def add_combat_enemy(
        table_id: int,
        payload: AddCombatEnemyRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table)

        if (combat["scene_grid"] or {}).get("opportunity_attacks") and combat["active"]:
            raise HTTPException(status_code=409, detail="Добавляйте противников до начала общего боя")
        entry_id = f"enemy:{int(datetime.utcnow().timestamp() * 1000)}:{random.randint(100, 999)}"
        hp_max = max(1, int(payload.hp_max if payload.hp_max is not None else payload.hp_current if payload.hp_current is not None else 10))
        hp_current = max(0, int(payload.hp_current if payload.hp_current is not None else hp_max))
        enemy_entry = normalize_combat_entry(
            {
                "entry_id": entry_id,
                "entry_type": "enemy",
                "membership_id": 0,
                "user_id": 0,
                "selected_character_id": 0,
                "name": str(payload.name or "").strip(),
                "role_in_table": "player",
                "hp_current": hp_current,
                "hp_max": hp_max,
                "ac": max(0, int(payload.ac or 10)),
                "initiative": int(payload.initiative or 0),
                "status": str(payload.status or "hostile").strip(),
                "notes": str(payload.notes or "").strip(),
                "source": str(payload.source or "manual").strip(),
                "enemy_ref": str(payload.enemy_ref or "").strip(),
                "speed_ft": payload.speed_ft, "swim_ft": payload.swim_ft,
                "darkvision_ft": payload.darkvision_ft,
                "attacks_per_action": payload.attacks_per_action,
                "multiattack_same_kind": payload.multiattack_same_kind,
                "bonus_disengage": payload.bonus_disengage,
                "bonus_hide": payload.bonus_hide,
                "bonus_approach": payload.bonus_approach,
                "stealth_modifier": payload.stealth_modifier,
                "passive_perception": payload.passive_perception,
                "attack_advantage_ally_radius_ft": payload.attack_advantage_ally_radius_ft,
                "ally_hit_damage": payload.ally_hit_damage.model_dump() if payload.ally_hit_damage else None,
                "surprise_damage_dice": payload.surprise_damage_dice,
                "inorganic": payload.inorganic,
                "creature_type": payload.creature_type,
                "size": payload.size,
                "free_hand": payload.free_hand,
                "athletics_modifier": payload.athletics_modifier,
                "acrobatics_modifier": payload.acrobatics_modifier,
                "d20_rerolls": [rule.model_dump() for rule in payload.d20_rerolls],
                "race": "",
                "class_actions": ([zero_hp_guard_pool(guard) for guard in payload.zero_hp_guards]
                                  + [area_damage_action(action) for action in payload.area_damage_actions]
                                  + [damage_reaction_pool(rule) for rule in payload.damage_reactions]),
                "attacks": payload.attacks or [],
                "abilities": payload.abilities or {},
                "spells": payload.spells or [],
                "spell_slots": [slot.model_dump() for slot in payload.spell_slots],
            }
        )
        combat["entries"] = sorted(
            [*combat.get("entries", []), enemy_entry],
            key=lambda row: (-coerce_int(row.get("initiative"), 0), row.get("name", "")),
        )
        append_combat_log(
            combat,
            type="system",
            event_type="spawn",
            actor_name="Система",
            entry_id=enemy_entry["entry_id"],
            visibility="public",
            round=max(1, coerce_int(combat.get("round"), 1)),
            text=f"Добавлен противник: {enemy_entry['name']}",
        )

        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
            "entry": enemy_entry,
        }

    @router.patch("/gm/tables/{table_id}/combat/entries/{entry_id}")
    def update_combat_entry(
        table_id: int,
        entry_id: str,
        payload: UpdateCombatantRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table)
        entry = find_combat_entry(combat, entry_id=entry_id)
        if not entry:
            raise HTTPException(status_code=404, detail="Боевая позиция не найдена")

        if payload.name is not None:
            entry["name"] = str(payload.name or "").strip() or entry["name"]
        if payload.hp_current is not None:
            entry["hp_current"] = max(0, int(payload.hp_current))
        if payload.hp_max is not None:
            entry["hp_max"] = max(0, int(payload.hp_max))
            if entry["hp_current"] > entry["hp_max"] and entry["hp_max"] > 0:
                entry["hp_current"] = entry["hp_max"]
        if payload.ac is not None:
            entry["ac"] = max(0, int(payload.ac))
        if payload.initiative is not None:
            entry["initiative"] = int(payload.initiative)
        if payload.status is not None:
            entry["status"] = str(payload.status or "").strip() or entry["status"]
        if payload.notes is not None:
            entry["notes"] = str(payload.notes or "").strip()

        combat["entries"] = sorted(
            [normalize_combat_entry(row, index) for index, row in enumerate(combat.get("entries", []))],
            key=lambda row: (-coerce_int(row.get("initiative"), 0), row.get("name", "")),
        )
        combat["turn_index"] = min(max(0, coerce_int(combat.get("turn_index"), 0)), max(len(combat["entries"]) - 1, 0))

        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    @router.delete("/gm/tables/{table_id}/combat/entries/{entry_id}")
    def delete_combat_entry(
        table_id: int,
        entry_id: str,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        _, combat = mutate_combat_state(db, table)
        before = list(combat.get("entries", []))
        combat["entries"] = [
            row for row in before
            if str(row.get("entry_id") or "").strip() != str(entry_id).strip()
        ]
        if len(before) == len(combat["entries"]):
            raise HTTPException(status_code=404, detail="Боевая позиция не найдена")
        combat["turn_index"] = min(max(0, coerce_int(combat.get("turn_index"), 0)), max(len(combat["entries"]) - 1, 0))

        sync_carried_lights(combat)
        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

    # Запись броска в общий бой; видимость и передача результата зависят от серверного контекста.
    @router.post("/gm/tables/{table_id}/combat/roll")
    def create_combat_roll(
        table_id: int,
        payload: CombatRollRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = bool(table.owner_user_id == current_user.id or get_table_gm_membership(table, current_user.id))
        current_membership = get_membership_for_user(table, current_user.id)
        _, combat = mutate_combat_state(db, table)

        dice_raw = str(payload.dice or "d20").strip().lower()
        match = re.fullmatch(r"(\d*)d(\d+)", dice_raw)
        if not match:
            raise HTTPException(status_code=400, detail="Формат куба должен быть вида d20 или 2d6")

        count = max(1, min(10, coerce_int(match.group(1) or 1, 1)))
        sides = max(2, min(1000, coerce_int(match.group(2), 20)))
        modifier = int(payload.modifier or 0)
        roll_total = sum(random.randint(1, sides) for _ in range(count)) + modifier

        actor_name = str(payload.actor_name or "").strip() or (current_user.display_name or current_user.nickname or "Неизвестный")
        target_name = ""
        if payload.entry_id:
            entry = find_combat_entry(combat, entry_id=payload.entry_id)
            if entry:
                actor_name = str(entry.get("name") or actor_name).strip() or actor_name
                if not can_manage and int(entry.get("membership_id") or 0) > 0 and current_membership and int(entry.get("membership_id") or 0) != current_membership.id:
                    raise HTTPException(status_code=403, detail="Игрок может бросать только от себя")
        if payload.membership_id is not None:
            membership = next((row for row in table.memberships if row.id == payload.membership_id), None)
            if not membership:
                raise HTTPException(status_code=404, detail="Участник стола не найден")
            if not can_manage and current_membership and membership.id != current_membership.id:
                raise HTTPException(status_code=403, detail="Игрок может бросать только от своего персонажа")
            actor_name = (
                resolve_character_name(membership.selected_character, membership)[0]
                or membership.user.display_name
                or membership.user.nickname
                or actor_name
            )
        if payload.target_entry_id:
            target_entry = find_combat_entry(combat, entry_id=payload.target_entry_id)
            if target_entry:
                target_name = str(target_entry.get("name") or "").strip()

        event_type = str(payload.event_type or "roll").strip().lower()
        visibility = normalize_visibility_scope(payload.visibility if can_manage else "public")
        reason = str(payload.reason or "").strip()
        outcome = str(payload.outcome or "").strip().lower()
        damage = int(payload.damage or 0)
        damage_type = str(payload.damage_type or "").strip()
        if not outcome:
            if event_type in {"attack", "save"}:
                outcome = "success" if roll_total >= 10 else "failure"
            elif event_type == "damage":
                outcome = "hit"
        if event_type == "damage" and damage <= 0:
            damage = max(0, roll_total)

        text = f"{actor_name} бросает {count}d{sides} {modifier:+d} = {roll_total}"
        if event_type == "attack" and target_name:
            text = f"{actor_name} атакует {target_name}: {roll_total}"
        elif event_type == "save":
            text = f"{actor_name} делает спасбросок{f' ({reason})' if reason else ''}: {roll_total}"
        elif event_type == "damage":
            damage_label = f"{damage} {damage_type} урона".strip()
            text = f"{actor_name} наносит {damage_label or f'{damage} урона'}"
            if target_name:
                text += f" → {target_name}"
        elif event_type == "heal":
            text = f"{actor_name} восстанавливает {damage or roll_total} HP"
            if target_name:
                text += f" → {target_name}"
        elif event_type == "effect":
            text = f"{actor_name} применяет эффект"
            if target_name:
                text += f" → {target_name}"
            if reason:
                text += f": {reason}"
        if outcome:
            suffix = {
                "success": "успех",
                "failure": "провал",
                "hit": "попадание",
                "miss": "промах",
                "critical": "крит",
            }.get(outcome, outcome)
            text = f"{text} — {suffix}"

        log_entry = append_combat_log(
            combat,
            type="roll" if event_type == "roll" else event_type,
            event_type=event_type,
            membership_id=payload.membership_id or current_membership.id if current_membership else 0,
            entry_id=str(payload.entry_id or "").strip(),
            target_entry_id=str(payload.target_entry_id or "").strip(),
            target_name=target_name,
            actor_name=actor_name,
            dice=f"{count}d{sides}" if count > 1 else f"d{sides}",
            modifier=modifier,
            roll_total=roll_total,
            damage=damage,
            damage_type=damage_type,
            reason=reason,
            outcome=outcome,
            visibility=visibility,
            round=max(1, coerce_int(combat.get("round"), 1)),
            text=text,
        )

        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=can_manage),
            "roll": log_entry,
        }

    return router
