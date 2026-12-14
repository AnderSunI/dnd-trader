from __future__ import annotations

import json
import math
import random
import re
from datetime import datetime
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, ValidationError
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


class JoinSharedTableRequest(BaseModel):
    token: str = Field(min_length=1, max_length=64)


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


class CombatGridState(BaseModel):
    width: float = Field(gt=0, le=100000)
    height: float = Field(gt=0, le=100000)
    grid_size_ft: float = Field(gt=0, le=10000)
    movement_rules: Literal["basic_grid"] | None = None
    opportunity_attacks: bool | None = None
    vision_radius_ft: float | None = Field(default=None, ge=5, le=300)
    ambient_light: Literal["bright", "dim", "darkness", "magical_darkness"] | None = None
    light_zones: list[CombatLightZone] | None = Field(default=None, max_length=50)
    blocked_edges: list[tuple[CombatCell, CombatCell]] | None = Field(default=None, max_length=2000)
    difficult_cells: list[CombatCell] | None = Field(default=None, max_length=2000)
    walls: list[CombatMapWall] | None = Field(default=None, max_length=200)


class SharedActionCostRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    cost: Literal["action", "bonus_action"] = "action"


class CombatStabilizeRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str = Field(min_length=1, max_length=160)


class CombatBootstrapRequest(BaseModel):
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


class CombatAttackStrike(BaseModel):
    target_entry_id: str = Field(min_length=1, max_length=160)
    attack_index: int = Field(ge=0, le=999)


class CombatAttackRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    attack_index: int | None = Field(default=None, ge=0, le=999)
    strikes: list[CombatAttackStrike] | None = Field(default=None, min_length=1, max_length=8)


class CombatDefenseDecision(BaseModel):
    expected_revision: int = Field(ge=0)
    use_reaction: bool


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


class CombatSimpleSpell(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    level: int = Field(ge=0, le=9)
    mode: Literal["attack", "save", "effect", "heal", "mark", "roll_buff"]
    cost: Literal["action", "bonus_action", "reaction"] = "action"
    range_ft: float = Field(gt=0, le=1000)
    damage_dice: str = Field(default="", max_length=16)
    damage_type: str = Field(default="", max_length=40)
    attack_bonus: int | None = Field(default=None, ge=-30, le=30)
    attack_kind: Literal["melee", "ranged"] = "ranged"
    save_ability: Literal["str", "dex", "con", "int", "wis", "cha"] | None = None
    save_dc: int | None = Field(default=None, ge=1, le=40)
    half_on_save: bool = False
    prepared: bool = True
    concentration: bool = False
    duration_rounds: int = Field(default=0, ge=0, le=14400)
    ac_bonus: int = Field(default=0, ge=0, le=10)
    speed_delta_ft: int = Field(default=0, ge=-300, le=300)
    effect_allies_only: bool = True
    roll_bonus_die: Literal[4, 6, 8, 10, 12] | None = None
    roll_modifier_sign: Literal[-1, 1] = 1
    target_limit: int = Field(default=1, ge=1, le=10)


class CombatSpellSlot(BaseModel):
    level: int = Field(ge=1, le=9)
    total: int = Field(ge=0, le=20)
    remaining: int = Field(ge=0, le=20)


class CombatCastRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    spell_index: int = Field(ge=0, le=999)
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    target_entry_ids: list[str] | None = Field(default=None, min_length=1, max_length=10)


class CombatOpenHandChoice(BaseModel):
    effect: Literal["prone", "push", "no_reactions"]
    push_ft: Literal[5, 10, 15] = 15


class CombatClassActionRequest(BaseModel):
    expected_revision: int = Field(ge=0)
    feature_id: str = Field(min_length=1, max_length=80)
    target_entry_id: str | None = Field(default=None, min_length=1, max_length=160)
    healing_points: int | None = Field(default=None, ge=1, le=100)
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
    creature_type: str = Field(default="", max_length=80)
    attacks: list[dict[str, Any]] | None = None
    abilities: dict[str, Any] | None = None
    spells: list[dict[str, Any]] | None = None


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
            "notes": entry.notes or "",
            "hidden_sections": entry.hidden_sections or {},
            "visibility_matrix": visibility_matrix,
            "character_sheet": visible_sheet,
            "status": entry.status,
            "joined_at": entry.joined_at.isoformat() if entry.joined_at else now_iso(),
            "nickname": user.nickname if user else "",
            "email": user.email if user else "",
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
            "stealth_modifier": character_skill_modifier(root, character, level, "stealth", "dex"),
            "passive_perception": max(0, 10 + character_skill_modifier(root, character, level, "perception", "wis")),
            "saving_throws": character_save_modifiers(root, character, level),
            "class_name": class_name,
            "race": race,
            "darkvision_ft": character_darkvision(root),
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
            "class_actions": character_class_actions(root, class_name, level, subclass),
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

    def character_class_actions(root: dict, class_name: str, level: int, subclass: str) -> list[dict]:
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
        if paladin_level >= 3 and subclass in {"vengeance", "oath of vengeance", "клятва мести", "клятва возмездия"}:
            actions.append({"id": "vow_of_enmity", "name": "Обет вражды", "cost": "bonus_action",
                            "total": 1, "remaining": 1, "reset_on": "short_rest"})
        monk_level = levels_in_class(root, class_name, level, {"monk", "монах"})
        if monk_level >= 2:
            sides = 4 if monk_level < 5 else 6 if monk_level < 11 else 8 if monk_level < 17 else 10
            actions.append({"id": "flurry_of_blows", "name": "Шквал ударов · ки", "cost": "bonus_action",
                            "damage_sides": sides, "total": monk_level, "remaining": monk_level, "reset_on": "short_rest",
                            "open_hand": monk_level >= 3 and subclass in {"путь открытой ладони", "way of the open hand", "open hand"}})
        return actions

    def character_ability_modifier(root: dict, character: Character | None, ability: str) -> int:
        stats = root.get("stats") or (character.stats if character else {}) or {}
        value = stats.get(ability, 10) if isinstance(stats, dict) else 10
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
        stats = root.get("stats") or (character.stats if character else {}) or {}
        stat = stats.get(ability, 10) if isinstance(stats, dict) else 10
        score = stat.get("score", 10) if isinstance(stat, dict) else stat
        skills = root.get("skills")
        proficiency = skills.get(skill) if isinstance(skills, dict) else None
        rank = coerce_int(unwrap_lss_value(proficiency.get("isProf"), 0), 0) if isinstance(proficiency, dict) else 0
        return (coerce_int(unwrap_lss_value(score, 10), 10) - 10) // 2 + max(0, min(2, rank)) * (2 + (min(20, level) - 1) // 4)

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
        shield_labels = {"щит", "shield", "spell-shield"}
        if ray_ability in {"int", "cha"} and class_key not in {"artificer", "изобретатель"} and has_spell_card(
            shield_labels, known=ray_ability == "cha",
        ):
            spells = [row for row in spells if row["name"].strip().lower() not in shield_labels]
            spells.append(CombatSimpleSpell(
                name="Щит", mode="effect", level=1, cost="reaction", range_ft=5, duration_rounds=1, ac_bonus=5,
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
        for labels, name, sides, cost, reach, automatic in (
            ({"лечащее слово", "healing word", "spell-healing-word"}, "Лечащее слово", 4, "bonus_action", 60, False),
            ({"лечение ран", "cure wounds", "spell-cure-wounds"}, "Лечение ран", 8, "action", 5, life_domain),
        ):
            if cost == "bonus_action" and ability != "wis":
                continue
            if automatic or has_spell_card(labels, known=class_key in {"bard", "бард"}):
                spells = [row for row in spells if row["name"].strip().lower() not in labels]
                spells.append(CombatSimpleSpell(
                    name=name, mode="heal", level=1, range_ft=reach, cost=cost,
                    damage_dice=f"1d{sides}{modifier:+d}",
                ).model_dump())
        if life_domain or has_spell_card(bless_labels):
            spells = [row for row in spells if row["name"].strip().lower() not in bless_labels]
            spells.append(CombatSimpleSpell(
                name="Благословение", mode="roll_buff", level=1, range_ft=30,
                concentration=True, duration_rounds=10, roll_bonus_die=4, target_limit=3,
            ).model_dump())
        if vengeance or (class_key in {"cleric", "жрец", "bard", "бард"} and
                         has_spell_card(bane_labels, known=class_key in {"bard", "бард"})):
            spells = [row for row in spells if row["name"].strip().lower() not in bane_labels]
            spells.append(CombatSimpleSpell(
                name="Порча", mode="roll_buff", level=1, range_ft=30, roll_modifier_sign=-1,
                concentration=True, duration_rounds=10, roll_bonus_die=4, target_limit=3,
                save_ability="cha", save_dc=max(1, min(40, 10 + (min(20, level) - 1) // 4 + modifier)),
            ).model_dump())
        return spells

    def carry_class_uses(actions: list[dict], existing: dict, character_id: int) -> list[dict]:
        previous = {row["id"]: row for row in existing.get("class_actions", [])
                    if isinstance(row, dict) and "id" in row} if existing.get("selected_character_id") == character_id else {}
        return [{**row, "remaining": max(0, min(row["total"], coerce_int(
            previous.get(row["id"], {}).get("remaining"), row["total"]
        )))} for row in actions]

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

    def character_darkvision(root: dict) -> int:
        senses = unwrap_lss_value(root.get("senses")) or {}
        if isinstance(senses, dict):
            value = unwrap_lss_value(senses.get("darkvision_ft") or senses.get("darkvision"))
        else:
            match = re.search(r"(?:darkvision|т[её]мное зрение)\s*[:—-]?\s*(\d+)", str(senses), re.I)
            value = match[1] if match else 0
        return min(300, max(0, coerce_int(value, 0)))

    def basic_attack_limit(entry: dict) -> int:
        return min(8, max(1, coerce_int(unwrap_lss_value(entry.get("attacks_per_action"), 1), 1)))

    def normalize_combat_entry(payload: Any, index: int = 0) -> dict[str, Any]:
        row = payload if isinstance(payload, dict) else {}
        membership_id = coerce_int(row.get("membership_id"), 0)
        entry_type = str(row.get("entry_type") or ("member" if membership_id > 0 else "enemy")).strip() or "enemy"
        entry_id = str(
            row.get("entry_id")
            or (f"member:{membership_id}" if membership_id > 0 else f"enemy:{index + 1}")
        ).strip()
        return {
            "entry_id": entry_id,
            "entry_type": entry_type,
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
            "speed_ft": walking_speed(row.get("speed_ft")),
            "darkvision_ft": min(300, max(0, coerce_int(row.get("darkvision_ft"), 0))),
            "abilities": row.get("abilities") if isinstance(row.get("abilities"), dict) else {},
            "saving_throws": row.get("saving_throws") if isinstance(row.get("saving_throws"), dict) else {},
            "spells": row.get("spells") if isinstance(row.get("spells"), list) else [],
            "spell_slots": safe_spell_slots(row.get("spell_slots")),
            "life_domain": row.get("life_domain") is True,
            "divine_smite": row.get("divine_smite") is True,
            "colossus_slayer": row.get("colossus_slayer") is True,
            "colossus_slayer_used_turn": str(row.get("colossus_slayer_used_turn") or ""),
            "medicine_modifier": coerce_int(row.get("medicine_modifier"), 0),
            "death_successes": max(0, min(3, coerce_int(row.get("death_successes"), 0))),
            "death_failures": max(0, min(3, coerce_int(row.get("death_failures"), 0))),
            "last_death_roll": row.get("last_death_roll") if isinstance(row.get("last_death_roll"), int) else None,
            "creature_type": str(row.get("creature_type") or "").strip().lower(),
            "class_actions": row.get("class_actions") if isinstance(row.get("class_actions"), list) else [],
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
        shared_player_view = bool(grid.get("opportunity_attacks")) and not can_manage
        viewer = next((row for row in entries if row["membership_id"] in membership_map and
                       membership_map[row["membership_id"]].user_id == viewer_user_id and row["scene_state"]), None)
        projected = project_shared_vision(grid, viewer, entries) if shared_player_view else None
        hydrated_entries: list[dict[str, Any]] = []
        active_index = min(max(0, coerce_int(raw.get("turn_index"), 0)), max(len(entries) - 1, 0))
        next_index = next((index for index in ((active_index + offset) % len(entries) for offset in range(1, len(entries)))
                           if entries[index]["hp_current"] > 0 or needs_death_save(entries[index])), None)
        projected_turn_index = -1
        for index, row in enumerate(entries):
            if projected is not None and row["entry_id"] not in projected["visible_ids"]:
                continue
            normalized = normalize_combat_entry(row, index)
            if normalized["turn_resources"]:
                normalized["turn_resources"].update(
                    effective_speed=effective_speed(normalized), movement_remaining=movement_left(normalized),
                )
            membership = membership_map.get(int(normalized.get("membership_id") or 0))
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
                if not can_view_scope(visibility_matrix.get("combat", "owner_only"), viewer_user_id=viewer_user_id, membership=membership, can_manage=can_manage):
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
            hydrated_entries.append(normalized)
        logs = [
            normalize_combat_log_entry(item, index)
            for index, item in enumerate(raw.get("log") if isinstance(raw.get("log"), list) else [])
            if can_manage
            or normalize_visibility_scope((item if isinstance(item, dict) else {}).get("visibility")) != "gm_only"
        ][-80:]
        return {
            "active": bool(raw.get("active", False)),
            "round": max(1, coerce_int(raw.get("round"), 1)),
            "turn_index": projected_turn_index if projected is not None else active_index,
            **({"vision": {key: value for key, value in projected.items() if key != "visible_ids"}} if projected is not None else {}),
            "entries": hydrated_entries,
            "scene_grid": raw.get("scene_grid") if can_manage or not raw.get("scene_grid") else {
                key: value for key, value in raw["scene_grid"].items()
                if key in {"width", "height", "grid_size_ft", "movement_rules", "opportunity_attacks", "vision_radius_ft", "ambient_light"}
            },
            "revision": max(0, coerce_int(raw.get("revision"), 0)),
            "movement_reaction": None if raw.get("pending_defense") else serialize_movement_reaction(raw, entry, viewer_user_id, can_manage),
            "last_shared_attack": public_shared_attack(raw, viewer, can_manage),
            "smite_choice": public_smite_choice(raw, viewer, can_manage),
            "defense_choice": public_defense_choice(raw, entry, viewer_user_id, can_manage),
            "can_move_mark": bool(raw.get("active") and entries and (can_manage or entries[active_index] is viewer)
                                  and (entries[active_index]["turn_resources"] or {}).get("bonus_action_available")
                                  and mark_to_transfer(raw, entries[active_index])),
            "class_action_options": shared_class_action_options(entries[active_index])
                if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "spell_options": shared_spell_options(entries[active_index]) if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else [],
            "attack_limit": basic_attack_limit(entries[active_index]) if entries and grid.get("opportunity_attacks") and (can_manage or entries[active_index] is viewer) else 1,
            "attack_options": [
                {"index": index, "name": attack["name"], "reach": attack["reach"],
                 "normal_range": attack["normal_range"], "long_range": attack["long_range"]}
                for index, item in enumerate(entries[active_index]["attacks"] if entries and (can_manage or entries[active_index] is viewer) else [])
                if (attack := normalize_basic_attack(item))
            ] if grid.get("opportunity_attacks") else [],
            "log": [] if shared_player_view else logs,
            "updated_at": str(raw.get("updated_at") or entry.updated_at.isoformat() if entry.updated_at else now_iso()),
            "members_count": members_count,
        }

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
        if not preserve_flurry and combat["turn_index"] < len(combat["entries"]):
            current = combat["entries"][combat["turn_index"]]
            if current["turn_resources"]:
                current["turn_resources"]["flurry_ready"] = False
        settings["combat"] = combat
        table.settings = settings
        return settings, combat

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
            settings={"combat": {"scene_grid": {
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
            membership.hidden_sections = sanitize_hidden_sections(
                payload.hidden_sections,
                membership.visibility_preset,
            )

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
                        "speed_ft": snapshot["speed_ft"],
                        "darkvision_ft": snapshot["darkvision_ft"],
                        "spells": snapshot["spells"] if shared else [],
                        "spell_slots": snapshot["spell_slots"] if shared else [],
                        "life_domain": snapshot["life_domain"] if shared else False,
                        "divine_smite": shared and snapshot["divine_smite"],
                        "colossus_slayer": shared and snapshot["colossus_slayer"],
                        "medicine_modifier": snapshot["medicine_modifier"],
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
            if surprised - {entry["entry_id"] for entry in prepared}:
                raise HTTPException(status_code=422, detail="Выбранный участник не входит в этот бой")
            grid = combat["scene_grid"]
            step = grid["grid_size_ft"]
            columns, rows = int(grid["width"] // step), int(grid["height"] // step)
            if len(prepared) > columns * rows:
                raise HTTPException(status_code=422, detail="На карте не хватает клеток для участников")
            for index, entry in enumerate(prepared):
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
                    x=(index // rows + 1) * step, y=(index % rows + 1) * step, visible_to_players=True,
                    darkvision_ft=entry["darkvision_ft"],
                ).model_dump()
                entry["initiative_roll"] = None
                if payload and payload.roll_initiative:
                    modifier = entry["initiative_modifier"]
                    if modifier is None:
                        modifier = (coerce_int(unwrap_lss_value(entry["abilities"].get("dex"), 10), 10) - 10) // 2
                    entry["initiative_roll"] = random.randint(1, 20)
                    entry["initiative"] = entry["initiative_roll"] + modifier
                speed = entry["speed_ft"]
                entry["turn_resources"] = {**CombatTurnResources(movement_total=speed, movement_used=0).model_dump(),
                                           "movement_remaining": speed}
            entries = prepared
            combat["round"] = 1
            combat["turn_index"] = 0

        entries.sort(key=lambda row: (-coerce_int(row.get("initiative"), 0), row.get("name", "")))
        combat["entries"] = entries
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

    def server_grid_wall_blocks(wall: dict, start: dict, x: float, y: float) -> bool:
        if not wall["blocks_movement"]:
            return False
        x1, x2, y1, y2 = wall["x1"], wall["x2"], wall["y1"], wall["y2"]
        if start["y"] == y and x1 == x2:
            return min(start["x"], x) < x1 < max(start["x"], x) and min(y1, y2) <= y <= max(y1, y2)
        if start["x"] == x and y1 == y2:
            return min(start["y"], y) < y1 < max(start["y"], y) and min(x1, x2) <= x <= max(x1, x2)
        return False

    def can_manage_combat(table: PartyTable, user: User) -> bool:
        return bool(user.role == "admin" or table.owner_user_id == user.id or get_table_gm_membership(table, user.id))

    def user_controls_combatant(table: PartyTable, user_id: int, entry: dict) -> bool:
        return any(
            row.id == entry["membership_id"] and row.user_id == user_id and row.status == "active"
            for row in table.memberships
        )

    def serialize_movement_reaction(combat: dict, table: PartyTable, user_id: int, can_manage: bool) -> dict | None:
        pending = combat.get("movement_reaction")
        if not pending:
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
        intersection = start[other] + (end[other] - start[other]) * distance
        bounds = sorted((wall[f"{other}1"], wall[f"{other}2"]))
        return 0 < distance < 1 and bounds[0] <= intersection <= bounds[1]

    def point_is_visible(grid: dict, viewer: dict, point: dict) -> bool:
        origin = viewer["scene_state"]
        if "blinded" in viewer["condition_keys"]:
            return False
        distance = math.hypot(point["x"] - origin["x"], point["y"] - origin["y"])
        if distance > (grid.get("vision_radius_ft") or 30):
            return False
        if any(wall_crosses_sight(wall, origin, point) for wall in grid.get("walls") or []):
            return False
        light = grid.get("ambient_light") or "bright"
        for zone in grid.get("light_zones") or []:
            if zone["x"] <= point["x"] <= zone["x"] + zone["width"] and zone["y"] <= point["y"] <= zone["y"] + zone["height"]:
                light = zone["light"]
                if light == "magical_darkness":
                    break
        return light in {"bright", "dim"} or (
            light == "darkness" and distance <= (origin.get("darkvision_ft") or 0)
        )

    def opposing_observers(combat: dict, actor: dict) -> list[dict]:
        return [viewer for viewer in combat["entries"]
                if viewer["entry_type"] != actor["entry_type"] and viewer["scene_state"] and can_act(viewer)]

    def clearly_sees_combatant(grid: dict, viewer: dict, target: dict) -> bool:
        point = target["scene_state"]
        return ("invisible" not in target["condition_keys"] and not point.get("hidden")
                and point_is_visible(grid, viewer, point))

    def stealth_observer_in_range(grid: dict, viewer: dict, actor: dict) -> bool:
        return combat_distance(viewer["scene_state"], actor["scene_state"]) <= (grid.get("vision_radius_ft") or 30)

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
        sample = max(1, radius / 20)
        cells = []
        for ix in range(max(0, math.floor((origin["x"] - radius) / sample)),
                        min(math.ceil(grid["width"] / sample), math.ceil((origin["x"] + radius) / sample))):
            for iy in range(max(0, math.floor((origin["y"] - radius) / sample)),
                            min(math.ceil(grid["height"] / sample), math.ceil((origin["y"] + radius) / sample))):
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
        if spell.prepared and spell.mode == "roll_buff":
            valid_save = (spell.save_ability is None) == (spell.save_dc is None)
            return (spell, None) if spell.duration_rounds and spell.roll_bonus_die and valid_save else None
        if spell.prepared and spell.mode == "mark":
            return (spell, None) if spell.concentration and spell.duration_rounds and normalize_damage_dice(spell.damage_dice) else None
        if not spell.prepared or bool(spell.duration_rounds) != bool(spell.ac_bonus or spell.speed_delta_ft):
            return None
        if spell.concentration and not spell.duration_rounds:
            return None
        if spell.mode == "effect":
            return (spell, None) if spell.duration_rounds and not spell.damage_dice else None
        if spell.mode == "attack" and spell.attack_bonus is None:
            return None
        if spell.mode == "save" and (not spell.save_ability or spell.save_dc is None):
            return None
        dice = normalize_damage_dice(spell.damage_dice)
        return (spell, dice) if dice else None

    def shared_spell_options(entry: dict) -> list[dict]:
        options = []
        for index, raw in enumerate(entry["spells"]):
            normalized = normalize_basic_spell(raw)
            if not normalized:
                continue
            spell, _ = normalized
            if spell.cost == "reaction":
                continue
            slot = find_spell_slot(entry, spell.level)
            options.append({"index": index, "name": spell.name, "level": spell.level, "range_ft": spell.range_ft,
                            "remaining": slot["remaining"] if slot else 0, "mode": spell.mode,
                            "cost": spell.cost, "target_limit": spell.target_limit, "effect_allies_only": spell.effect_allies_only, "available": spell_action_available(entry.get("turn_resources") or {}, spell)})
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

    def roll_death_save(combat: dict, entry: dict) -> None:
        roll = random.randint(1, 20)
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
            roll_total=roll, visibility="gm_only", text=f"{entry['name']}: спасбросок от смерти — {roll}",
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
            "name": str(attack.get("name") or ("Дальнобойная атака" if normal_range else "Рукопашная атака"))[:120],
            "bonus": coerce_int(attack.get("attack_bonus"), 0),
            "reach": reach,
            "normal_range": normal_range,
            "long_range": long_range,
            "dice": dice,
            "damage_type": str(attack.get("damage_type") or "").lower(),
        }

    def can_act(entry: dict) -> bool:
        return entry["hp_current"] > 0 and not set(entry["condition_keys"]).intersection(
            {"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
        )

    def combat_distance(origin: dict, point: dict) -> float:
        return max(abs(origin.get(axis, 0) - point.get(axis, 0)) for axis in ("x", "y", "z"))

    def has_ally_near_target(combat: dict, actor: dict, target: dict, radius: float) -> bool:
        point = target["scene_state"]
        return bool(radius > 0 and point and any(
            ally is not actor and ally is not target and ally["entry_type"] == actor["entry_type"]
            and ally["scene_state"] and can_act(ally)
            and combat_distance(ally["scene_state"], point) <= radius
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

    def roll_attack_hit(combat: dict, actor: dict, attack: dict, target: dict, cover_bonus: int, disadvantage: str) -> dict:
        unconscious = "unconscious" in target["condition_keys"] or target["hp_current"] == 0
        distance = combat_distance(actor["scene_state"], target["scene_state"])
        ally_advantage = has_ally_near_target(combat, actor, target, actor["attack_advantage_ally_radius_ft"])
        hidden_advantage = (actor["stealth_total"] is not None and
                            not clearly_sees_combatant(combat["scene_grid"], target, actor))
        clock = [combat["round"], combat["turn_index"]]
        marked_advantage = target["hp_current"] > 0 and not unconscious and any(
            effect.get("mechanic") == "attack_advantage_against" and effect.get("target_entry_id") == target["entry_id"]
            and clock < effect.get("expires_at", [])
            for effect in actor["buffs"] if isinstance(effect, dict)
        )
        advantage = (unconscious or ("prone" in target["condition_keys"] and distance <= 5)
                     or ally_advantage or hidden_advantage or marked_advantage)
        reveal_stealth(combat, actor)
        if "prone" in target["condition_keys"] and distance > 5:
            disadvantage = disadvantage or "цель лежит"
        roll_mode = "normal" if advantage == bool(disadvantage) else "advantage" if advantage else "disadvantage"
        rolls = [random.randint(1, 20) for _ in range(1 if roll_mode == "normal" else 2)]
        natural = min(rolls) if roll_mode == "disadvantage" else max(rolls)
        bonus_die = roll_attack_save_modifier(actor)
        total = natural + attack["bonus"] + bonus_die
        hit = attack_hits(target, total, natural, cover_bonus)
        critical = hit and (natural == 20 or (unconscious and distance <= 5))
        return {"attack_name": attack["name"], "total": total, "hit": hit, "critical": critical,
                "cover_bonus": cover_bonus, "rolls": rolls, "disadvantage": disadvantage, "roll_bonus": bonus_die,
                "roll_mode": roll_mode, "advantage_cancelled": advantage and bool(disadvantage),
                "ally_advantage": ally_advantage, "hidden_advantage": hidden_advantage,
                "marked_advantage": marked_advantage}

    def apply_basic_attack(combat: dict, actor: dict, attack: dict, target: dict, cover_bonus: int = 0,
                           disadvantage: str = "", *, weapon_attack: bool = True, roll: dict | None = None,
                           smite_dice: int = 0) -> dict:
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
        damage = apply_damage_total(combat, target, sum(adjust_damage(target, value, kind) for kind, value in parts.items()),
                                    critical=critical)
        outcome = {**roll, "damage": damage, "ally_hit_damage": extra_damage, "surprise_damage": surprise_damage,
                   "smite_damage": smite, "mark_damage": mark_damage, "colossus_damage": colossus_damage}
        effect = attack.get("on_hit_save")
        if hit and effect and target["hp_current"] > 0:
            result = roll_shared_save(target, effect["ability"], effect["dc"], cover_bonus)
            condition = effect["condition"]
            if not result["saved"] and condition not in target["condition_keys"]:
                target["condition_keys"].append(condition)
            outcome["on_hit_save"] = {**result, "condition": condition if not result["saved"] else None}
        return outcome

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

    def expire_shared_effects(combat: dict, outgoing: dict) -> None:
        clock = [combat["round"], combat["turn_index"]]
        for entry in combat["entries"]:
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
        if spell.mode == "roll_buff":
            mechanic = {"mechanic": "attack_save_bonus", "die": spell.roll_bonus_die, "sign": spell.roll_modifier_sign}
        elif spell.mode == "mark":
            mechanic = {"mechanic": "marked_weapon_damage", "damage_dice": spell.damage_dice, "range_ft": spell.range_ft}
        elif spell.speed_delta_ft:
            mechanic = {"mechanic": "speed_delta", "amount": spell.speed_delta_ft}
        else:
            mechanic = {"mechanic": "ac_bonus", "amount": spell.ac_bonus}
        harmful = spell.mode == "mark" or (spell.mode == "roll_buff" and spell.roll_modifier_sign < 0) or spell.speed_delta_ft < 0
        effect_bucket = "debuffs" if harmful else "buffs"
        if mechanic["mechanic"] in {"ac_bonus", "speed_delta"}:
            target[effect_bucket] = [
                effect for effect in target[effect_bucket] if not isinstance(effect, dict)
                or effect.get("source_entry_id") != actor["entry_id"] or effect.get("name") != spell.name
                or effect.get("mechanic") != mechanic["mechanic"]
            ]
        target[effect_bucket].append({
            "id": uuid4().hex, "cast_id": cast_id, "name": spell.name,
            "source_entry_id": actor["entry_id"], "target_entry_id": target["entry_id"],
            **mechanic,
            "duration_value": spell.duration_rounds, "remaining_rounds": spell.duration_rounds,
            "expires_at": expires_at or [combat["round"] + spell.duration_rounds, combat["turn_index"]],
            "visibility": "public",
        })
        if spell.concentration:
            actor["concentration"] = {"cast_id": cast_id, "name": spell.name}

    def apply_shared_damage(combat: dict, target: dict, damage: int, kind: str, *, critical: bool = False) -> int:
        return apply_damage_total(combat, target, adjust_damage(target, damage, kind), critical=critical)

    def adjust_damage(target: dict, damage: int, kind: str) -> int:
        if kind and kind in target["immunities"]:
            damage = 0
        elif kind:
            resistant, vulnerable = kind in target["resistances"], kind in target["vulnerabilities"]
            if resistant and not vulnerable:
                damage //= 2
            elif vulnerable and not resistant:
                damage *= 2
        return damage

    def apply_damage_total(combat: dict, target: dict, damage: int, *, critical: bool) -> int:
        absorbed = min(target["temp_hp"], damage)
        target["temp_hp"] -= absorbed
        previous_hp = target["hp_current"]
        remaining_damage = damage - absorbed
        target["hp_current"] = max(0, previous_hp - remaining_damage)
        if target["hp_current"] == 0 and damage:
            if previous_hp > 0:
                flag_marked_target_dropped(combat, target)
            clear_attack_marks(combat, target)
        if target["hp_current"] == 0 and damage and not is_dead_for_healing(target):
            if target["entry_type"] != "member":
                target["status"] = "down"
            elif remaining_damage - previous_hp >= target["hp_max"]:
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
                text=f"{target['name']}: концентрация, {total} против Сл {dc}",
            )
        return damage

    def public_shared_attack(combat: dict, viewer: dict | None, can_manage: bool) -> dict | None:
        last = combat.get("last_shared_attack")
        if not last or not (can_manage or (viewer and viewer["entry_id"] == last["actor_id"])):
            return None
        return {key: value for key, value in last.items() if key != "actor_id"}

    def simple_opportunity_attacks(combat: dict, mover: dict, x: float, y: float) -> list[dict]:
        grid = combat["scene_grid"]
        origin = mover["scene_state"]
        if not grid.get("opportunity_attacks") or set(mover["condition_keys"]).intersection({"disengaged", "invisible"}) or origin.get("cover") == "full":
            return []
        candidates = []
        for owner in combat["entries"]:
            position = owner["scene_state"]
            resources = owner["turn_resources"]
            if (owner["entry_type"] == mover["entry_type"] or owner["hp_current"] <= 0
                or not position or position["z"] != origin["z"] or not resources
                or not resources.get("reaction_available", True)
                or "surprised" in owner["condition_keys"]
                or any(effect.get("mechanic") == "no_reactions" for effect in owner["debuffs"] if isinstance(effect, dict))
                or set(owner["condition_keys"]).intersection({"blinded", "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"})):
                continue
            if not point_is_visible(grid, owner, origin):
                continue
            before = max(abs(position["x"] - origin["x"]), abs(position["y"] - origin["y"]))
            after = max(abs(position["x"] - x), abs(position["y"] - y))
            for raw in owner["attacks"]:
                attack = normalize_basic_attack(raw)
                if attack and not attack["normal_range"] and before <= attack["reach"] < after:
                    candidates.append({"entry_id": owner["entry_id"], "attack": attack})
                    break
        return candidates

    def effective_speed(entry: dict) -> float:
        modifiers = {}
        for effect in entry["buffs"] + entry["debuffs"]:
            if not isinstance(effect, dict) or effect.get("mechanic") != "speed_delta":
                continue
            key = str(effect.get("name", "")).strip().casefold()
            amount = coerce_int(effect.get("amount"), 0)
            if abs(amount) > abs(modifiers.get(key, 0)):
                modifiers[key] = amount
        return max(0, entry["turn_resources"]["movement_total"] + sum(modifiers.values()))

    def movement_left(entry: dict) -> float:
        resources = entry["turn_resources"]
        speed = effective_speed(entry)
        # dash_ft holds the flat bonus from saves made before Dash was counted.
        allowance = speed * (1 + resources.get("dash_count", 0)) + resources.get("dash_ft", 0)
        return max(0, round(allowance - resources["movement_used"], 8))

    def commit_basic_step(combat: dict, entry: dict, x: float, y: float, cost: float, *, bonus_approach: bool = False) -> None:
        position, resources = entry["scene_state"], entry["turn_resources"]
        used = round(resources["movement_used"] + cost, 8)
        entry["scene_state"] = {**position, "x": x, "y": y, "detected_by": []}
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
            visibility="gm_only", text=f"{entry['name']}: расход {cost:g} фт., осталось {remaining:g} фт.",
        )

    @router.get("/gm/tables/{table_id}/combat")
    def get_shared_combat(table_id: int, current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db)):
        table = require_table_membership_access(db, table_id, current_user)
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage_combat(table, current_user))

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
        next_index = next((index + offset for offset in range(1, len(entries) + 1)
                           if (entries[(index + offset) % len(entries)]["hp_current"] > 0
                               or needs_death_save(entries[(index + offset) % len(entries)]))), None)
        if next_index is None:
            raise HTTPException(status_code=422, detail="Нет участников, способных продолжать бой")
        combat["round"] += next_index // len(entries)
        combat["turn_index"] = next_index % len(entries)
        expire_shared_effects(combat, entries[index])
        clear_disengage(entries[index])
        clear_bonus_approach(entries[index])
        clear_dash(entries[index])
        end_surprise(entries[index])
        upcoming = entries[combat["turn_index"]]
        if upcoming["turn_resources"]:
            total = upcoming["turn_resources"]["movement_total"]
            upcoming["turn_resources"] = {
                **CombatTurnResources(movement_total=total, movement_used=0).model_dump(),
                "movement_remaining": total,
            }
        build_turn_log_entry(combat)
        if needs_death_save(upcoming):
            roll_death_save(combat, upcoming)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def ranged_threatens_attacker(grid: dict, enemy: dict, actor: dict) -> bool:
        origin, point = enemy["scene_state"], actor["scene_state"]
        return bool(
            enemy["entry_type"] != actor["entry_type"] and enemy["hp_current"] > 0 and origin
            and not set(enemy["condition_keys"]).intersection({"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"})
            and "invisible" not in actor["condition_keys"]
            and max(abs(origin.get(axis, 0) - point.get(axis, 0)) for axis in ("x", "y", "z")) <= 5
            and point_is_visible(grid, enemy, point)
        )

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

        prepared = [prepare_basic_strike(combat, actor, strike, can_manage) for strike in strikes]
        if actor["multiattack_same_kind"] and len({bool(attack["normal_range"]) for attack, *_ in prepared}) > 1:
            raise HTTPException(status_code=422, detail="Выбери только рукопашные или только дальнобойные атаки")
        resources.update(action_available=False, flurry_ready=True)
        sequence = [{"attack": attack, "target_id": target["entry_id"], "cover": cover, "long_range": long_range}
                    for attack, target, cover, long_range in prepared]
        continue_attack_sequence(combat, actor, sequence, [])
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def record_weapon_hit(combat: dict, actor: dict, item: dict, target: dict, roll: dict, smite_dice: int = 0) -> dict:
        outcome = apply_basic_attack(combat, actor, item["attack"], target, item["cover"], roll=roll, smite_dice=smite_dice)
        if item.get("open_hand") and outcome["hit"] and target["hp_current"] > 0:
            outcome["open_hand"] = apply_open_hand(combat, actor, target, item["open_hand"])
        append_combat_log(
            combat, type="attack", event_type="attack", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=outcome["total"], damage=outcome["damage"],
            text=f"{actor['name']}: {outcome['attack_name']} — {'попадание' if outcome['hit'] else 'промах'}",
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
            if not (0 <= x <= grid["width"] and 0 <= y <= grid["height"]):
                break
            if any({tuple(edge[0]), tuple(edge[1])} == {start, end} for edge in grid.get("blocked_edges", [])) or any(
                server_grid_wall_blocks(wall, position, x, y) for wall in grid.get("walls", [])
            ):
                break
            if any(row is not target and (point := row["scene_state"]) and
                   combat_distance(point, {**position, "x": x, "y": y}) < step for row in combat["entries"]):
                break
            position = {**position, "x": x, "y": y, "detected_by": []}
            moved += step
        if moved:
            target["scene_state"] = position
            for combatant in combat["entries"]:
                update_stealth_detection(combat, combatant)
        return moved

    def continue_attack_sequence(combat: dict, actor: dict, sequence: list[dict], outcomes: list[dict]) -> None:
        for index, item in enumerate(sequence):
            attack = item["attack"]
            target = find_combat_entry(combat, entry_id=item["target_id"])
            if item.get("flurry") and combat_distance(actor["scene_state"], target["scene_state"]) > 5:
                outcomes.append({"attack_name": attack["name"], "skipped": True, "out_of_reach": True})
                continue
            if target["hp_current"] <= 0 and not is_downed_member(target):
                outcomes.append({"attack_name": attack["name"], "skipped": True})
                continue
            disadvantage = ""
            if item["long_range"]:
                disadvantage = "дальняя дистанция"
            elif attack["normal_range"] and any(ranged_threatens_attacker(combat["scene_grid"], enemy, actor) for enemy in combat["entries"]):
                disadvantage = "противник в 5 фт."
            roll = roll_attack_hit(combat, actor, attack, target, item["cover"], disadvantage)
            remaining = sequence[index + 1:]
            if queue_defense(combat, actor, target, roll, item=item, remaining=remaining, outcomes=outcomes):
                return
            if offer_smite(combat, actor, item, roll, remaining, outcomes):
                return
            outcomes.append(record_weapon_hit(combat, actor, item, target, roll))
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

    def queue_defense(combat: dict, actor: dict, target: dict, roll: dict, **context: Any) -> bool:
        if (not roll["hit"] or target["hp_current"] <= 0 or not target["turn_resources"]
                or not target["turn_resources"].get("reaction_available", True)
                or set(target["condition_keys"]) & {"surprised", "incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
                or any(isinstance(effect, dict) and effect.get("mechanic") == "no_reactions" for effect in target["debuffs"])):
            return False
        for row in target["spells"]:
            normalized = normalize_basic_spell(row)
            if not normalized:
                continue
            spell, _ = normalized
            if spell.cost == "reaction" and spell.mode == "effect" and spell.ac_bonus and spell.level:
                slot = find_spell_slot(target, spell.level)
                if slot and slot["remaining"] > 0:
                    combat["pending_defense"] = {"actor_id": actor["entry_id"], "target_id": target["entry_id"],
                                                 "spell": spell.model_dump(), "roll": roll, **context}
                    return True
        return False

    def public_defense_choice(combat: dict, table: PartyTable, user_id: int, can_manage: bool) -> dict | None:
        pending = combat.get("pending_defense")
        if not pending:
            return None
        target = find_combat_entry(combat, entry_id=pending["target_id"])
        if not target or not (can_manage or user_controls_combatant(table, user_id, target)):
            return {"waiting": True}
        spell = pending["spell"]
        return {"name": spell["name"], "target_name": target["name"], "ac_bonus": spell["ac_bonus"], "level": spell["level"]}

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
        roll = dict(pending["roll"])
        if payload.use_reaction:
            spell = CombatSimpleSpell.model_validate(pending["spell"])
            slot = find_spell_slot(target, spell.level)
            slot["remaining"] -= 1
            target["turn_resources"]["reaction_available"] = False
            index = combat["entries"].index(target)
            expires = [combat["round"] + int(index <= combat["turn_index"]), index]
            apply_shared_effect(combat, target, target, spell, expires_at=expires)
            natural = min(roll["rolls"]) if roll["roll_mode"] == "disadvantage" else max(roll["rolls"])
            roll["hit"] = attack_hits(target, roll["total"], natural, roll["cover_bonus"])
            roll["critical"] = roll["hit"] and roll["critical"]
            append_combat_log(combat, type="reaction", event_type="reaction", actor_name=target["name"],
                              entry_id=target["entry_id"], visibility="gm_only", text=f"{target['name']}: {spell.name}")
        combat["pending_defense"] = None
        if "casting" in pending:
            casting = CombatSimpleSpell.model_validate(pending["casting"])
            outcome = apply_basic_attack(combat, actor, pending["attack"], target, weapon_attack=False, roll=roll)
            finish_shared_cast(combat, actor, casting, [(target, 0, 0)], target, outcome)
        elif "opportunity" in pending:
            finish_opportunity_attack(combat, actor, target, pending["attack"], roll)
            advance_movement_reaction(combat, combat["movement_reaction"], target)
        else:
            item, remaining, outcomes = pending["item"], pending["remaining"], pending["outcomes"]
            if not offer_smite(combat, actor, item, roll, remaining, outcomes):
                outcomes.append(record_weapon_hit(combat, actor, item, target, roll))
                continue_attack_sequence(combat, actor, remaining, outcomes)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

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
        outcomes = [*pending["outcomes"],
                    record_weapon_hit(combat, actor, pending["item"], target, pending["roll"], dice)]
        continue_attack_sequence(combat, actor, pending["remaining"], outcomes)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def shared_action_actor(combat: dict, table: PartyTable, current_user: User, can_manage: bool, *, cost: str | None = "action") -> dict:
        grid = combat["scene_grid"] or {}
        entries, index = combat["entries"], combat["turn_index"]
        if not combat["active"] or not grid.get("opportunity_attacks") or index >= len(entries):
            raise HTTPException(status_code=422, detail="Нет активного общего боя")
        actor = entries[index]
        if not (can_manage or user_controls_combatant(table, current_user.id, actor)):
            raise HTTPException(status_code=403, detail="Сейчас ход другого участника")
        resources = actor["turn_resources"]
        if "surprised" in actor["condition_keys"]:
            raise HTTPException(status_code=422, detail="Участник застигнут врасплох до конца первого хода")
        if actor["hp_current"] <= 0 or not resources or (cost and not resources.get(f"{cost}_available")) or set(actor["condition_keys"]).intersection(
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

    def shared_action_target(combat: dict, actor: dict, target_id: str, can_manage: bool, *, allow_self: bool = False, healing: bool = False) -> tuple:
        grid = combat["scene_grid"]
        target = find_combat_entry(combat, entry_id=target_id)
        origin, point = actor["scene_state"], target["scene_state"] if target else None
        if allow_self and target is actor and origin:
            return actor, 0, 0
        if not origin or not point or target is actor or (target["hp_current"] <= 0 and not healing and not is_downed_member(target)) or point.get("hidden") or "invisible" in target["condition_keys"] or (
            not can_manage and not point.get("visible_to_players")
        ) or not point_is_visible(grid, actor, point):
            raise HTTPException(status_code=422, detail="Цель недоступна")
        distance = combat_distance(origin, point)
        cover = point.get("cover", "none")
        if cover == "full" or any(wall_crosses_sight(wall, origin, point, flag="blocks_movement") for wall in grid.get("walls") or []):
            raise HTTPException(status_code=422, detail="Цель за полным укрытием")
        return target, distance, {"half": 2, "three_quarters": 5}.get(cover, 0)

    @router.post("/gm/tables/{table_id}/combat/cast")
    def cast_shared_spell(
        table_id: int, payload: CombatCastRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        selected = normalize_basic_spell(actor["spells"][payload.spell_index]) if payload.spell_index < len(actor["spells"]) else None
        if not selected:
            raise HTTPException(status_code=422, detail="Это заклинание пока недоступно в общем бою")
        spell, dice = selected
        if not spell_action_available(actor["turn_resources"], spell):
            raise HTTPException(status_code=422, detail="Проверь действие и ограничение на бонусное заклинание в этом ходу")
        if payload.target_entry_id and payload.target_entry_ids:
            raise HTTPException(status_code=422, detail="Выбери цели одним способом")
        ids = payload.target_entry_ids or ([payload.target_entry_id] if payload.target_entry_id else [])
        limit = spell.target_limit if spell.mode == "roll_buff" else 1
        if not ids or len(ids) > limit or len(ids) != len(set(ids)):
            raise HTTPException(status_code=422, detail=f"Выбери от 1 до {limit} разных целей")
        healing = spell.mode == "heal"
        candidates = [
            (*shared_healing_target(combat, actor, target_id, can_manage), 0) if healing else
            shared_action_target(combat, actor, target_id, can_manage, allow_self=spell.mode in {"effect", "roll_buff"})
            for target_id in ids
        ]
        if any(distance > spell.range_ft for _, distance, _ in candidates):
            raise HTTPException(status_code=422, detail="Цель за пределами дальности заклинания")
        target, _, cover_bonus = candidates[0]
        if spell.mode == "effect" and spell.effect_allies_only and target["entry_type"] != actor["entry_type"]:
            raise HTTPException(status_code=422, detail="Эффект можно применить только на себя или союзника")
        slot = find_spell_slot(actor, spell.level)
        if spell.level and (not slot or slot["remaining"] <= 0):
            raise HTTPException(status_code=422, detail="Нет ячеек нужного круга")
        if spell.concentration:
            end_shared_concentration(combat, actor)
        if healing:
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
                db.commit()
                return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
            outcome = apply_basic_attack(combat, actor, attack, target, weapon_attack=False, roll=roll)
        else:
            save_result = roll_shared_save(target, spell.save_ability, spell.save_dc, cover_bonus)
            saved = save_result["saved"]
            count, sides, bonus = dice
            damage = 0
            if not saved or spell.half_on_save:
                damage = max(0, sum(random.randint(1, sides) for _ in range(count)) + bonus)
                if saved:
                    damage //= 2
            outcome = {"attack_name": spell.name, **save_result,
                       "damage": apply_shared_damage(combat, target, damage, spell.damage_type.lower())}
        finish_shared_cast(combat, actor, spell, candidates, target, outcome)
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def finish_shared_cast(combat: dict, actor: dict, spell: CombatSimpleSpell, candidates: list, target: dict, outcome: dict) -> None:
        if candidates and spell.duration_rounds and (spell.mode in {"effect", "mark", "roll_buff"} or outcome.get("hit") or outcome.get("saved") is False):
            cast_id = uuid4().hex
            for recipient, _, _ in candidates:
                apply_shared_effect(combat, actor, recipient, spell, cast_id=cast_id)
            outcome["effect_applied"] = spell.duration_rounds
        turn = actor["turn_resources"]
        turn[f"{spell.cost}_available"] = False
        if spell.cost == "bonus_action":
            turn["bonus_spell_cast"] = True
        elif spell.level:
            turn["leveled_action_spell_cast"] = True
        if spell.level:
            slot = find_spell_slot(actor, spell.level)
            slot["remaining"] -= 1
            outcome["slot_remaining"] = slot["remaining"]
        combat["last_shared_attack"] = {**outcome, "actor_id": actor["entry_id"]}
        append_combat_log(
            combat, type="spell", event_type="spell", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=outcome["total"], damage=outcome["damage"],
            text=f"{actor['name']}: {spell.name}, восстановлено {outcome['healing']} ХП" if spell.mode == "heal" else f"{actor['name']}: {spell.name}, урон {outcome['damage']}",
        )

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

    def shared_healing_target(combat: dict, actor: dict, entry_id: str, can_manage: bool) -> tuple:
        target, distance, _ = shared_action_target(combat, actor, entry_id, can_manage, allow_self=True, healing=True)
        if is_dead_for_healing(target) or target["creature_type"] in {"undead", "construct", "нежить", "конструкт"}:
            raise HTTPException(status_code=422, detail="Эту цель нельзя восстановить лечением")
        return target, distance

    def roll_attack_save_modifier(entry: dict) -> int:
        by_spell = {}
        for effect in entry["buffs"] + entry["debuffs"]:
            if isinstance(effect, dict) and effect.get("mechanic") == "attack_save_bonus":
                key = (effect["name"].casefold(), effect.get("sign", 1))
                by_spell[key] = max(by_spell.get(key, 0), effect["die"])
        return sum(sign * random.randint(1, sides) for (_, sign), sides in by_spell.items())

    def roll_shared_save(target: dict, ability: str, dc: int, cover_bonus: int = 0) -> dict:
        save_cover = cover_bonus if ability == "dex" else 0
        natural = random.randint(1, 20)
        bonus = roll_attack_save_modifier(target)
        total = natural + shared_save_modifier(target, ability) + save_cover + bonus
        automatic_failure = ability in {"str", "dex"} and (
            is_downed_member(target) or set(target["condition_keys"]).intersection(
                {"unconscious", "paralyzed", "stunned", "petrified"}
            )
        )
        return {"total": total, "dc": dc, "saved": total >= dc and not automatic_failure, "cover_bonus": save_cover,
                "roll_bonus": bonus}

    def shared_save_modifier(target: dict, ability: str) -> int:
        explicit = target["saving_throws"].get(ability)
        if explicit is not None:
            return coerce_int(unwrap_lss_value(explicit), 0)
        ability_value = target["abilities"].get(ability, 10)
        if isinstance(ability_value, dict) and ability_value.get("modifier") is not None:
            return coerce_int(unwrap_lss_value(ability_value["modifier"]), 0)
        return (coerce_int(unwrap_lss_value(ability_value), 10) - 10) // 2

    def shared_class_action_options(entry: dict) -> list[dict]:
        turn = entry["turn_resources"] or {}
        return [
            {"id": row["id"], "name": row["name"], "remaining": row["remaining"], "total": row["total"],
             "targeted": row["id"] != "second_wind", "reset_on": row["reset_on"], "open_hand": row.get("open_hand", False),
             "available": row["remaining"] > 0 and bool(turn.get(f'{row["cost"]}_available')) and entry["hp_current"] > 0
             and (row["id"] != "flurry_of_blows" or bool(turn.get("flurry_ready")))}
            for row in entry["class_actions"] if isinstance(row, dict) and row.get("id") in {"second_wind", "lay_on_hands", "vow_of_enmity", "flurry_of_blows"}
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
        cost = "action" if payload.feature_id == "lay_on_hands" else "bonus_action"
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=cost)
        feature = next((row for row in actor["class_actions"] if isinstance(row, dict) and
                        row.get("id") == payload.feature_id and payload.feature_id in {"second_wind", "lay_on_hands", "vow_of_enmity", "flurry_of_blows"}), None)
        if not feature or feature["remaining"] <= 0:
            raise HTTPException(status_code=422, detail="Нет доступного использования способности")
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
                if distance > 5:
                    raise HTTPException(status_code=422, detail="Цель Шквала ударов вне досягаемости")
                sequence.append({"attack": attack, "target_id": target["entry_id"], "cover": cover, "long_range": False,
                                 "flurry": True, "open_hand": choice.model_dump() if choice else None})
            actor["turn_resources"].update(bonus_action_available=False, flurry_ready=False)
            feature["remaining"] -= 1
            continue_attack_sequence(combat, actor, sequence, [])
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if payload.feature_id == "vow_of_enmity":
            if not payload.target_entry_id:
                raise HTTPException(status_code=422, detail="Выбери цель Обета вражды")
            target, distance, _ = shared_action_target(combat, actor, payload.target_entry_id, can_manage)
            if distance > 10 or target["hp_current"] <= 0 or "unconscious" in target["condition_keys"]:
                raise HTTPException(status_code=422, detail="Цель должна быть в сознании в пределах 10 фт.")
            actor["buffs"].append({
                "id": uuid4().hex, "name": feature["name"], "mechanic": "attack_advantage_against",
                "target_entry_id": target["entry_id"], "remaining_rounds": 10,
                "expires_at": [combat["round"] + 10, combat["turn_index"]], "visibility": "public",
            })
            actor["turn_resources"]["bonus_action_available"] = False
            feature["remaining"] -= 1
            combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "attack_name": feature["name"], "marked": True}
            append_combat_log(
                combat, type="effect", event_type="effect", entry_id=actor["entry_id"], actor_name=actor["name"],
                target_entry_id=target["entry_id"], visibility="gm_only", text=f"{actor['name']}: {feature['name']}",
            )
            db.commit()
            return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
        if payload.feature_id == "lay_on_hands":
            if not payload.target_entry_id or not payload.healing_points or payload.healing_points > feature["remaining"]:
                raise HTTPException(status_code=422, detail="Выбери цель и количество ХП из запаса")
            target, distance = shared_healing_target(combat, actor, payload.target_entry_id, can_manage)
            if distance > 5:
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
            spent = 1
        healed, raised = heal_shared_target(target, rolled)
        actor["turn_resources"][f"{cost}_available"] = False
        feature["remaining"] -= spent
        combat["last_shared_attack"] = {
            "attack_name": feature["name"], "actor_id": actor["entry_id"], "healing": healed, "raised": raised,
            "total": rolled, "uses_remaining": feature["remaining"],
        }
        append_combat_log(
            combat, type="heal", event_type="heal", actor_name=actor["name"], entry_id=actor["entry_id"],
            target_entry_id=target["entry_id"], visibility="gm_only", roll_total=rolled,
            text=f"{actor['name']}: {feature['name']}, восстановлено {healed} ХП",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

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
            if payload.choice == "attack":
                attack = candidate["attack"]
                cover_bonus = {"half": 2, "three_quarters": 5}.get((mover["scene_state"] or {}).get("cover"), 0)
                roll = roll_attack_hit(combat, owner, attack, mover, cover_bonus, "")
                owner["turn_resources"]["reaction_available"] = False
                if queue_defense(combat, owner, mover, roll, opportunity=True, attack=attack):
                    db.commit()
                    return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)
                finish_opportunity_attack(combat, owner, mover, attack, roll)
            advance_movement_reaction(combat, pending, mover)

        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

    def finish_opportunity_attack(combat: dict, owner: dict, mover: dict, attack: dict, roll: dict) -> None:
        outcome = apply_basic_attack(combat, owner, attack, mover, roll=roll)
        hit, damage = outcome["hit"], outcome["damage"]
        append_combat_log(
            combat, type="reaction", event_type="reaction", actor_name=owner["name"],
            visibility="gm_only", text=f"{owner['name']}: атака по возможности, {'попадание' if hit else 'промах'}, урон {damage}",
            damage=damage,
        )

    def advance_movement_reaction(combat: dict, pending: dict, mover: dict) -> None:
        if mover["hp_current"] <= 0 or "prone" in mover["condition_keys"]:
            combat["movement_reaction"] = None
        elif not pending["candidates"]:
            commit_basic_step(combat, mover, pending["x"], pending["y"], pending["cost"],
                              bonus_approach=pending.get("bonus_approach", False))
            combat["movement_reaction"] = None
        else:
            pending["id"] = uuid4().hex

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
        total = random.randint(1, 20) + actor["medicine_modifier"]
        success = total >= 10
        actor["turn_resources"]["action_available"] = False
        if success:
            set_zero_hp_status(target, "stable")
        combat["last_shared_attack"] = {"actor_id": actor["entry_id"], "first_aid": True, "total": total, "saved": success}
        append_combat_log(
            combat, type="check", event_type="check", entry_id=actor["entry_id"], actor_name=actor["name"],
            target_entry_id=target["entry_id"], roll_total=total, visibility="gm_only",
            text=f"{actor['name']}: первая помощь — {total} против Сл 10",
        )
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
        if "disengaged" in actor["condition_keys"]:
            raise HTTPException(status_code=422, detail="Отход уже действует до конца хода")
        actor["turn_resources"][f"{payload.cost}_available"] = False
        actor["condition_keys"].append("disengaged")
        append_combat_log(
            combat, type="move", event_type="move", entry_id=actor["entry_id"], actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: Отход до конца хода",
        )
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
        total = random.randint(1, 20) + actor["stealth_modifier"]
        actor["stealth_total"] = total
        actor["stealth_spotted_by"] = []
        actor["scene_state"]["detected_by"] = []
        update_stealth_detection(combat, actor)
        combat["last_shared_attack"] = {
            "actor_id": actor["entry_id"], "hide_check": True, "total": total,
            "hidden": actor["stealth_total"] is not None,
        }
        append_combat_log(
            combat, type="check", event_type="check", entry_id=actor["entry_id"], actor_name=actor["name"],
            roll_total=total, visibility="gm_only", text=f"{actor['name']}: Засада, Скрытность {total}",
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
        actor = shared_action_actor(combat, table, current_user, can_manage, cost=None)
        conditions = set(actor["condition_keys"])
        if "prone" not in conditions:
            raise HTTPException(status_code=422, detail="Персонаж уже стоит")
        resources = actor["turn_resources"]
        speed = effective_speed(actor)
        if speed <= 0 or conditions.intersection({"grappled", "restrained"}):
            raise HTTPException(status_code=422, detail="При нулевой скорости встать нельзя")
        if conditions.intersection({"slowed", "hasted"}) or any(
            effect.get("mechanic") not in {"ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta"} for effect in actor["buffs"] + actor["debuffs"]
        ):
            raise HTTPException(status_code=422, detail="Требуется расчёт текущей скорости с учётом эффектов")
        cost = speed / 2
        if movement_left(actor) < cost:
            raise HTTPException(status_code=422, detail="Для подъёма не хватает движения")
        actor["condition_keys"].remove("prone")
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

    def clear_dash(entry: dict) -> None:
        resources = entry["turn_resources"]
        if resources and (resources.get("dash_ft") or resources.get("dash_count")):
            resources.update(dash_ft=0, dash_count=0)
            resources["movement_remaining"] = movement_left(entry)

    @router.post("/gm/tables/{table_id}/combat/dash")
    def dash_shared_combatant(
        table_id: int, payload: AdvanceSharedTurnRequest,
        current_user: User = Depends(get_current_active_user), db: Session = Depends(get_db),
    ):
        table = require_table_membership_access(db, table_id, current_user)
        can_manage = can_manage_combat(table, current_user)
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        actor = shared_action_actor(combat, table, current_user, can_manage)
        resources = actor["turn_resources"]
        speed = effective_speed(actor)
        if speed <= 0 or set(actor["condition_keys"]).intersection({"grappled", "restrained", "slowed", "hasted"}) or any(
            effect.get("mechanic") not in {"ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta"} for effect in actor["buffs"] + actor["debuffs"]
        ):
            raise HTTPException(status_code=422, detail="Рывок недоступен при текущей скорости или эффектах движения")
        resources["action_available"] = False
        resources["dash_count"] = resources.get("dash_count", 0) + 1
        resources["movement_remaining"] = movement_left(actor)
        append_combat_log(
            combat, type="move", event_type="move", entry_id=actor["entry_id"], actor_name=actor["name"],
            visibility="gm_only", text=f"{actor['name']}: Рывок, +{speed:g} фт. движения до конца хода",
        )
        db.commit()
        return serialize_combat(table, viewer_user_id=current_user.id, can_manage=can_manage)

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
        if not actor["bonus_approach"] or not actor["scene_state"] or effective_speed(actor) <= 0 or set(actor["condition_keys"]).intersection(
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

        conditions = set(entry["condition_keys"])
        if entry["hp_current"] <= 0 or conditions.intersection(
            {"dead", "unconscious", "paralyzed", "stunned", "grappled", "restrained", "surprised"}
        ):
            raise HTTPException(status_code=422, detail="Состояние блокирует движение")
        unknown_effect = any(not isinstance(effect, dict) or effect.get("mechanic") not in {"ac_bonus", "attack_advantage_against", "marked_weapon_damage", "no_reactions", "attack_save_bonus", "speed_delta"}
                             for effect in entry["buffs"] + entry["debuffs"])
        if conditions.intersection({"slowed", "hasted", "prone", "difficult_terrain"}) or unknown_effect:
            raise HTTPException(status_code=422, detail="Для участника требуется расчёт эффектов движения")

        step = grid["grid_size_ft"]
        dx, dy = {"n": (0, -1), "s": (0, 1), "e": (1, 0), "w": (-1, 0)}[payload.direction]
        x, y = round(position["x"] + dx * step, 8), round(position["y"] + dy * step, 8)
        if not (0 <= x <= grid["width"] and 0 <= y <= grid["height"]):
            raise HTTPException(status_code=422, detail="Клетка находится за пределами карты")
        origin = (round(position["x"] / step), round(position["y"] / step))
        if abs(position["x"] - origin[0] * step) > 1e-7 or abs(position["y"] - origin[1] * step) > 1e-7:
            raise HTTPException(status_code=422, detail="Токен находится вне узлов сетки")
        destination = (origin[0] + dx, origin[1] + dy)
        if any({tuple(edge[0]), tuple(edge[1])} == {origin, destination} for edge in grid.get("blocked_edges", [])) or any(
            server_grid_wall_blocks(wall, position, x, y) for wall in grid.get("walls", [])
        ):
            raise HTTPException(status_code=422, detail="Путь перекрыт стеной")
        for other in entries:
            occupied = other["scene_state"]
            if other is not entry and occupied and (
                abs(occupied["x"] - x) < step and abs(occupied["y"] - y) < step
                and abs(occupied.get("z", 0) - position.get("z", 0)) < step
            ):
                raise HTTPException(status_code=422, detail="Клетка занята")

        difficult = any(tuple(cell) == destination for cell in grid.get("difficult_cells", []))
        cost = step * (2 if difficult else 1)
        if payload.bonus_approach:
            remaining = resources.get("approach_remaining", 0)
            if not entry["bonus_approach"] or remaining <= 0:
                raise HTTPException(status_code=422, detail="Запас бонусного сближения недоступен")
            point = approach_target(combat, entry, resources.get("approach_target_id"), can_manage)["scene_state"]
            if math.hypot(x - point["x"], y - point["y"]) >= math.hypot(position["x"] - point["x"], position["y"] - point["y"]):
                raise HTTPException(status_code=422, detail="Бонусный шаг должен приближать к выбранному противнику")
        else:
            remaining = movement_left(entry)
        if remaining < cost:
            raise HTTPException(status_code=422, detail="Не хватает движения")
        candidates = simple_opportunity_attacks(combat, entry, x, y)
        if candidates:
            combat["movement_reaction"] = {
                "id": uuid4().hex, "mover_entry_id": entry["entry_id"],
                "x": x, "y": y, "cost": cost, "candidates": candidates, "bonus_approach": payload.bonus_approach,
            }
        else:
            commit_basic_step(combat, entry, x, y, cost, bonus_approach=payload.bonus_approach)
        db.commit()
        return {
            "status": "waiting" if candidates else "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=can_manage),
        }

    @router.patch("/gm/tables/{table_id}/combat")
    def update_combat_state(
        table_id: int,
        payload: UpdateCombatStateRequest,
        current_user: User = Depends(get_current_active_user),
        db: Session = Depends(get_db),
    ):
        table = require_table_gm_access(db, table_id, current_user)
        if (payload.scene_grid is not None or payload.entry_runtime is not None) and payload.expected_revision is None:
            raise HTTPException(status_code=422, detail="Для сохранения сцены нужна версия боя")
        _, combat = mutate_combat_state(db, table, expected_revision=payload.expected_revision)
        entries = combat.get("entries", [])

        if payload.scene_grid is not None:
            if any(
                wall.x1 > payload.scene_grid.width or wall.x2 > payload.scene_grid.width
                or wall.y1 > payload.scene_grid.height or wall.y2 > payload.scene_grid.height
                or (wall.x1 == wall.x2) == (wall.y1 == wall.y2)
                for wall in payload.scene_grid.walls or []
            ):
                raise HTTPException(status_code=422, detail="Стена должна быть прямой и находиться внутри карты")
            combat["scene_grid"] = payload.scene_grid.model_dump(exclude_none=True)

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
                entry["scene_state"] = update.scene_state.model_dump()
                entry["turn_resources"] = resources
                if update.condition_keys is not None:
                    entry["condition_keys"] = list(dict.fromkeys(update.condition_keys))
                if update.timed_buffs is not None:
                    entry["buffs"] = [effect.model_dump() for effect in update.timed_buffs]
                if update.timed_debuffs is not None:
                    entry["debuffs"] = [effect.model_dump() for effect in update.timed_debuffs]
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
                if entry["hp_current"] <= 0 or set(entry["condition_keys"]).intersection(
                    {"incapacitated", "unconscious", "paralyzed", "stunned", "petrified", "dead"}
                ):
                    end_shared_concentration(combat, entry)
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
                        clear_dash(entries[previous_turn])
                        end_surprise(entries[previous_turn])
                    incoming = entries[combat["turn_index"]]
                    if incoming["turn_resources"] is not None:
                        incoming["turn_resources"]["reaction_available"] = True
                build_turn_log_entry(combat)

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
                "speed_ft": payload.speed_ft,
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
                "creature_type": payload.creature_type,
                "attacks": payload.attacks or [],
                "abilities": payload.abilities or {},
                "spells": payload.spells or [],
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

        db.add(table)
        db.commit()
        table = get_table_with_relations(db, table_id)
        return {
            "status": "ok",
            "table": serialize_table(table, viewer_user_id=current_user.id, can_manage=True),
        }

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
