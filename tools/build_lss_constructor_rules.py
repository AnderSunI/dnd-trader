#!/usr/bin/env python3
"""
D&D Trader — LSS constructor rules builder.

Round 3 goal:
- keep the light LSS rules JSON approach from round1;
- enrich it with normalized source grants for race/subrace/class/subclass/background/feat/spells;
- read both LSS-ready data and bestiary preview data when available;
- preserve uncertain parsed data instead of pretending it is canonical;
- split frontend compact rules and audit/review data;
- reduce LSS runtime payload size without losing source trace;
- avoid frontend regex guessing for ability bonuses where possible.

Usage from project root:
    python tools/build_lss_constructor_rules.py

Optional:
    python tools/build_lss_constructor_rules.py --root . --out frontend/static/data/lss_constructor_rules.json

This script is intentionally conservative. If parsed data is ambiguous, it stores
review/candidate fields instead of silently applying mechanics.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import re
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

SCHEMA_VERSION = "lss_constructor_rules_v3"

ABILITY_LABELS: Dict[str, Dict[str, str]] = {
    "str": {"ru": "Сила", "abbr_ru": "СИЛ", "en": "Strength"},
    "dex": {"ru": "Ловкость", "abbr_ru": "ЛОВ", "en": "Dexterity"},
    "con": {"ru": "Телосложение", "abbr_ru": "ТЕЛ", "en": "Constitution"},
    "int": {"ru": "Интеллект", "abbr_ru": "ИНТ", "en": "Intelligence"},
    "wis": {"ru": "Мудрость", "abbr_ru": "МДР", "en": "Wisdom"},
    "cha": {"ru": "Харизма", "abbr_ru": "ХАР", "en": "Charisma"},
}

RU_ABILITY_TO_KEY = {
    "сила": "str",
    "силы": "str",
    "силе": "str",
    "силу": "str",
    "силой": "str",
    "ловкость": "dex",
    "ловкости": "dex",
    "ловкостью": "dex",
    "телосложение": "con",
    "телосложения": "con",
    "телосложению": "con",
    "интеллект": "int",
    "интеллекта": "int",
    "интеллекту": "int",
    "мудрость": "wis",
    "мудрости": "wis",
    "мудростью": "wis",
    "харизма": "cha",
    "харизмы": "cha",
    "харизме": "cha",
    "харизмой": "cha",
    "strength": "str",
    "dexterity": "dex",
    "constitution": "con",
    "intelligence": "int",
    "wisdom": "wis",
    "charisma": "cha",
}

ABILITY_RU_FOR_REGEX = {
    "str": r"Сил(?:а|ы|е|у|ой)?",
    "dex": r"Ловкост(?:ь|и|ью)?",
    "con": r"Телосложени(?:е|я|ю|ем)?",
    "int": r"Интеллект(?:а|у|ом)?",
    "wis": r"Мудрост(?:ь|и|ью)?",
    "cha": r"Харизм(?:а|ы|е|у|ой)?",
}

# D&D 5e multiclass requirements. Stored manually because current LSS-ready JSON
# contains class mechanics, but not a clean structured multiclass field yet.
MULTICLASS_REQUIREMENTS: Dict[str, Dict[str, Any]] = {
    "barbarian": {"mode": "all", "rules": [{"ability": "str", "min": 13}]},
    "bard": {"mode": "all", "rules": [{"ability": "cha", "min": 13}]},
    "cleric": {"mode": "all", "rules": [{"ability": "wis", "min": 13}]},
    "druid": {"mode": "all", "rules": [{"ability": "wis", "min": 13}]},
    "fighter": {"mode": "any", "rules": [{"ability": "str", "min": 13}, {"ability": "dex", "min": 13}]},
    "monk": {"mode": "all", "rules": [{"ability": "dex", "min": 13}, {"ability": "wis", "min": 13}]},
    "paladin": {"mode": "all", "rules": [{"ability": "str", "min": 13}, {"ability": "cha", "min": 13}]},
    "ranger": {"mode": "all", "rules": [{"ability": "dex", "min": 13}, {"ability": "wis", "min": 13}]},
    "rogue": {"mode": "all", "rules": [{"ability": "dex", "min": 13}]},
    "sorcerer": {"mode": "all", "rules": [{"ability": "cha", "min": 13}]},
    "warlock": {"mode": "all", "rules": [{"ability": "cha", "min": 13}]},
    "wizard": {"mode": "all", "rules": [{"ability": "int", "min": 13}]},
    "artificer": {"mode": "all", "rules": [{"ability": "int", "min": 13}]},
}

# Compact proficiency gained when taking a class by multiclassing. This is kept
# as display/helper text for LSS, not as a final rules engine.
MULTICLASS_GRANTED_PROFICIENCIES: Dict[str, Dict[str, List[str]]] = {
    "barbarian": {},
    "bard": {"armor": ["Лёгкие доспехи"], "skills": ["Один навык на выбор"], "tools": ["Один музыкальный инструмент на выбор"]},
    "cleric": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"]},
    "druid": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"]},
    "fighter": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"], "weapons": ["Простое оружие", "Воинское оружие"]},
    "monk": {"weapons": ["Простое оружие", "Короткие мечи"]},
    "paladin": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"], "weapons": ["Простое оружие", "Воинское оружие"]},
    "ranger": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"], "weapons": ["Простое оружие", "Воинское оружие"], "skills": ["Один навык из списка следопыта"]},
    "rogue": {"armor": ["Лёгкие доспехи"], "skills": ["Один навык из списка плута"], "tools": ["Воровские инструменты"]},
    "sorcerer": {},
    "warlock": {"armor": ["Лёгкие доспехи"], "weapons": ["Простое оружие"]},
    "wizard": {},
    "artificer": {"armor": ["Лёгкие доспехи", "Средние доспехи", "Щиты"], "tools": ["Воровские инструменты", "Инструменты ремесленника на выбор"]},
}

PRIMARY_ABILITIES: Dict[str, List[str]] = {
    "barbarian": ["str", "con"],
    "bard": ["cha", "dex", "con"],
    "cleric": ["wis", "con", "str"],
    "druid": ["wis", "con", "dex"],
    "fighter": ["str", "dex", "con"],
    "monk": ["dex", "wis", "con"],
    "paladin": ["str", "cha", "con"],
    "ranger": ["dex", "wis", "con"],
    "rogue": ["dex", "int", "cha"],
    "sorcerer": ["cha", "con", "dex"],
    "warlock": ["cha", "con", "dex"],
    "wizard": ["int", "con", "dex"],
    "artificer": ["int", "con", "dex"],
}

SPELLCASTING_ABILITY_OVERRIDES: Dict[str, Optional[str]] = {
    "bard": "cha",
    "cleric": "wis",
    "druid": "wis",
    "paladin": "cha",
    "ranger": "wis",
    "sorcerer": "cha",
    "warlock": "cha",
    "wizard": "int",
    "artificer": "int",
    "barbarian": None,
    "fighter": None,
    "monk": None,
    "rogue": None,
}

# Override because parser may store source section level or old guesses.
SUBCLASS_CHOICE_LEVEL_OVERRIDES: Dict[str, int] = {
    "barbarian": 3,
    "bard": 3,
    "cleric": 1,
    "druid": 2,
    "fighter": 3,
    "monk": 3,
    "paladin": 3,
    "ranger": 3,
    "rogue": 3,
    "sorcerer": 1,
    "warlock": 1,
    "wizard": 2,
    "artificer": 3,
}

HP_RULES: Dict[str, Any] = {
    "first_level": "max_hit_die + constitution_modifier",
    "average_after_first": {"d4": 3, "d6": 4, "d8": 5, "d10": 6, "d12": 7},
    "roll_after_first": "roll_hit_die + constitution_modifier",
    "minimum_gain_note": "Project/UI can clamp per table rule later; source rules usually allow at least 1 hp per level by common table convention.",
}

ABILITY_SCORE_RULES: Dict[str, Any] = {
    "standard_array": [15, 14, 13, 12, 10, 8],
    "point_buy": {
        "points": 27,
        "min": 8,
        "max_before_racial": 15,
        "cost_by_score": {"8": 0, "9": 1, "10": 2, "11": 3, "12": 4, "13": 5, "14": 7, "15": 9},
    },
    "roll_4d6_drop_lowest": {"dice": 4, "sides": 6, "drop_lowest": 1, "results": 6},
    "source_note": "Builder stores constructor helpers; canonical source text stays in encyclopedia datasets.",
}

DEFAULT_INPUTS = {
    "classes_lss": ["tools/encyclopedia/classes/out/DnDSU_Classes_5e14_round2/classes_lss_ready_round2.json"],
    "races_lss": ["tools/encyclopedia/races/out/DnDSU_Races_5e14_round2/races_lss_ready_round2.json"],
    "backgrounds_lss": ["tools/encyclopedia/backgrounds/out/DnDSU_Backgrounds_5e14_round1/backgrounds_lss_ready_round1.json"],
    "spells_preview": [
        "static/data/spells_bestiari_preview.json",
        "frontend/static/data/spells_bestiari_preview.json",
        "out/DnDSU_Spells_5e14_round1_v8/spells_bestiari_preview.json",
    ],
    "classes_preview": [
        "static/data/classes_bestiari_preview.json",
        "frontend/static/data/classes_bestiari_preview.json",
        "tools/encyclopedia/classes/out/DnDSU_Classes_5e14_round2/classes_bestiari_preview.json",
    ],
    "races_preview": [
        "static/data/races_bestiari_preview.json",
        "frontend/static/data/races_bestiari_preview.json",
        "tools/encyclopedia/races/out/DnDSU_Races_5e14_round2/races_bestiari_preview.json",
    ],
    "backgrounds_preview": [
        "static/data/backgrounds_bestiari_preview.json",
        "frontend/static/data/backgrounds_bestiari_preview.json",
        "tools/encyclopedia/backgrounds/out/DnDSU_Backgrounds_5e14_round1/backgrounds_bestiari_preview.json",
    ],
    "feats_preview": [
        "static/data/feats_bestiari_preview.json",
        "frontend/static/data/feats_bestiari_preview.json",
        "tools/encyclopedia/feats/out/DnDSU_Feats_5e14_round1/feats_bestiari_preview.json",
    ],
}


def now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).replace(microsecond=0).isoformat()


def load_json(path: Path) -> Any:
    with path.open("r", encoding="utf-8") as f:
        return json.load(f)


def write_json(path: Path, payload: Mapping[str, Any], *, pretty: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        if pretty:
            json.dump(payload, f, ensure_ascii=False, indent=2, sort_keys=False)
        else:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"), sort_keys=False)
        f.write("\n")


def resolve_first(root: Path, candidates: Iterable[str]) -> Optional[Path]:
    for candidate in candidates:
        p = (root / candidate).resolve()
        if p.exists() and p.is_file():
            return p
    return None


def default_output_path(root: Path) -> Path:
    frontend_static = root / "frontend" / "static" / "data"
    if frontend_static.exists():
        return frontend_static / "lss_constructor_rules.json"
    return root / "static" / "data" / "lss_constructor_rules.json"


def rel_to_root(root: Path, path: Path) -> str:
    try:
        return str(path.relative_to(root))
    except ValueError:
        return str(path)


def compact_text(value: Any, limit: int = 900) -> str:
    if value is None:
        return ""
    if isinstance(value, list):
        text = " ".join(str(x).strip() for x in value if str(x).strip())
    elif isinstance(value, dict):
        text = " ".join(str(x).strip() for x in value.values() if str(x).strip())
    else:
        text = str(value).strip()
    text = re.sub(r"\s+", " ", text)
    if len(text) > limit:
        return text[: max(0, limit - 1)].rstrip() + "…"
    return text


def parse_int(value: Any, default: Optional[int] = None) -> Optional[int]:
    if isinstance(value, int):
        return value
    if value is None:
        return default
    m = re.search(r"-?\d+", str(value))
    return int(m.group(0)) if m else default


def slugify_ru(value: Any) -> str:
    text = str(value or "").strip().lower()
    translit = {
        "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e", "ж": "zh", "з": "z", "и": "i", "й": "y",
        "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ф": "f",
        "х": "h", "ц": "ts", "ч": "ch", "ш": "sh", "щ": "sch", "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
    }
    text = "".join(translit.get(ch, ch) for ch in text)
    text = re.sub(r"[^a-z0-9]+", "_", text).strip("_")
    return text or "unknown"


def name_key(value: Any) -> str:
    text = str(value or "").lower().replace("ё", "е")
    text = re.sub(r"\[[^\]]+\]", " ", text)
    text = re.sub(r"\([^)]*\)", " ", text)
    text = re.sub(r"[^a-zа-я0-9]+", " ", text, flags=re.I)
    return re.sub(r"\s+", " ", text).strip()


def ability_key(value: Any) -> Optional[str]:
    key = str(value or "").strip().lower().replace("ё", "е")
    return RU_ABILITY_TO_KEY.get(key)


def normalize_hit_die(raw: Any) -> Optional[str]:
    text = str(raw or "").lower().strip()
    # Examples: "1к8 за каждый уровень барда", "d10", "к6".
    m = re.search(r"(?:1\s*)?[кkdдd]\s*(\d{1,2})", text)
    if m:
        return f"d{m.group(1)}"
    m = re.search(r"1\s*[xх]\s*(\d{1,2})", text)
    if m:
        return f"d{m.group(1)}"
    m = re.search(r"\b(4|6|8|10|12)\b", text)
    if m:
        return f"d{m.group(1)}"
    return None


def normalize_save_list(values: Any) -> List[str]:
    if not isinstance(values, list):
        return []
    out: List[str] = []
    for value in values:
        key = ability_key(value)
        if key and key not in out:
            out.append(key)
    return out


def split_features(raw: Any) -> List[str]:
    text = compact_text(raw, 500)
    if not text or text == "-":
        return []
    parts = [p.strip(" .") for p in re.split(r",|;", text) if p.strip(" .")]
    return parts[:16]


def extract_ability_bonuses_from_text(text: Any) -> Dict[str, Any]:
    """Best-effort extraction for old parsed raw fields.

    This runs in builder, not in the browser. It is deliberately conservative:
    fixed bonuses are returned only when a named ability and a number are close.
    Flexible choices are preserved as raw choice descriptors.
    """
    raw = compact_text(text, 2000)
    result: Dict[str, Any] = {"fixed": {}, "flexible": [], "raw": raw, "confidence": "none" if not raw else "low"}
    if not raw:
        return result

    # Normalize plus signs and common Russian phrasing. Examples:
    # "Значение вашей Ловкости увеличивается на 2"
    # "Телосложение +2, Мудрость +1"
    # "Увеличьте значение Силы или Ловкости на 1"
    for ab, pattern in ABILITY_RU_FOR_REGEX.items():
        patterns = [
            rf"{pattern}[^.。;,:]{{0,80}}?(?:увеличива\w*|повыша\w*|\+)[^0-9+-]{{0,24}}([+-]?\d+)",
            rf"([+-]?\d+)\s*(?:к|ко)?\s*{pattern}",
            rf"{pattern}\s*([+-]\d+)",
        ]
        for rx in patterns:
            for m in re.finditer(rx, raw, flags=re.I):
                try:
                    amount = int(m.group(1))
                except Exception:
                    continue
                if amount:
                    result["fixed"][ab] = max(result["fixed"].get(ab, 0), amount)
                    result["confidence"] = "medium"

    # Flexible choices: "двух других характеристик ... на 1", "на ваш выбор".
    flex_match = re.search(r"(?:двух|2)\s+(?:других\s+)?характеристик[^.]{0,80}?(?:на|\+)\s*(\d+)", raw, flags=re.I)
    if flex_match:
        result["flexible"].append({"count": 2, "bonus": int(flex_match.group(1)), "raw": raw})
        result["confidence"] = "medium" if result["confidence"] == "none" else result["confidence"]
    one_choice = re.search(r"(?:одной|1)\s+(?:другой\s+)?характеристик[аи]?[^.]{0,80}?(?:на|\+)\s*(\d+)", raw, flags=re.I)
    if one_choice:
        result["flexible"].append({"count": 1, "bonus": int(one_choice.group(1)), "raw": raw})
        result["confidence"] = "medium" if result["confidence"] == "none" else result["confidence"]

    # "Силы или Ловкости на 1" style — ability options, one pick.
    option_match = re.search(r"(Силы|Сила|Ловкости|Ловкость|Телосложения|Интеллекта|Мудрости|Харизмы)(?:\s+или\s+(Силы|Сила|Ловкости|Ловкость|Телосложения|Интеллекта|Мудрости|Харизмы))+[^.]{0,80}?(?:на|\+)\s*(\d+)", raw, flags=re.I)
    if option_match:
        opts = []
        for token in re.findall(r"Силы|Сила|Ловкости|Ловкость|Телосложения|Интеллекта|Мудрости|Харизмы", option_match.group(0), flags=re.I):
            k = ability_key(token)
            if k and k not in opts:
                opts.append(k)
        if opts:
            result["flexible"].append({"count": 1, "bonus": int(option_match.group(3)), "abilities": opts, "raw": raw})
            result["confidence"] = "medium"

    if result["fixed"] and not result["flexible"]:
        result["confidence"] = "high" if len(result["fixed"]) <= 3 else "medium"
    return result


def normalize_ability_bonus_struct(value: Any, raw_fallback: Any = None) -> Dict[str, Any]:
    if isinstance(value, dict):
        fixed = value.get("fixed") if isinstance(value.get("fixed"), dict) else {}
        flexible = value.get("flexible") if isinstance(value.get("flexible"), list) else []
        raw = value.get("raw") or raw_fallback or ""
        parsed = extract_ability_bonuses_from_text(raw)
        merged_fixed: Dict[str, int] = {}
        for k, v in fixed.items():
            ab = ability_key(k) or k
            amount = parse_int(v)
            if ab in ABILITY_LABELS and amount:
                merged_fixed[ab] = int(amount)
        for k, v in parsed.get("fixed", {}).items():
            merged_fixed.setdefault(k, v)
        merged_flex = list(flexible) + [x for x in parsed.get("flexible", []) if x not in flexible]
        confidence = "high" if fixed or flexible else parsed.get("confidence", "low")
        return {"fixed": merged_fixed, "flexible": merged_flex, "raw": compact_text(raw, 1000), "confidence": confidence}
    return extract_ability_bonuses_from_text(raw_fallback or value)


def make_grant(grant_type: str, source_type: str, source_id: str, name: str = "", **kwargs: Any) -> Dict[str, Any]:
    grant = {"type": grant_type, "source_type": source_type, "source_id": source_id}
    if name:
        grant["name"] = name
    for key, value in kwargs.items():
        if value not in (None, "", [], {}):
            grant[key] = value
    return grant


def grants_from_ability_bonus(bonus: Mapping[str, Any], source_type: str, source_id: str, source_name: str) -> List[Dict[str, Any]]:
    grants: List[Dict[str, Any]] = []
    fixed = bonus.get("fixed") if isinstance(bonus.get("fixed"), dict) else {}
    for ab, amount in fixed.items():
        if ab in ABILITY_LABELS and amount:
            grants.append(make_grant("ability_bonus", source_type, source_id, source_name, ability=ab, value=int(amount), mode="fixed", confidence=bonus.get("confidence")))
    flexible = bonus.get("flexible") if isinstance(bonus.get("flexible"), list) else []
    for flex in flexible:
        if not isinstance(flex, dict):
            continue
        grants.append(make_grant("ability_bonus_choice", source_type, source_id, source_name, count=flex.get("count"), value=flex.get("bonus"), abilities=flex.get("abilities"), raw=compact_text(flex.get("raw"), 500), confidence=bonus.get("confidence")))
    return grants


def normalize_trait(trait: Any, source_type: str, source_id: str, limit: int = 900) -> Optional[Dict[str, Any]]:
    if not isinstance(trait, dict):
        return None
    name = trait.get("name") or trait.get("title") or ""
    text = compact_text(trait.get("text") or trait.get("description") or trait.get("raw") or trait.get("content"), limit)
    structured = trait.get("structured") if isinstance(trait.get("structured"), dict) else {}
    kind = trait.get("kind") or "feature"
    out: Dict[str, Any] = {
        "id": trait.get("id") or slugify_ru(name),
        "name": name,
        "kind": kind,
        "scope": trait.get("scope"),
        "scope_reason": trait.get("scope_reason"),
        "text_preview": text,
        "structured": structured,
        "grants": [],
        "review_flags": [],
    }
    if kind == "ability_score_increase" or "характеристик" in (name or "").lower():
        bonus = normalize_ability_bonus_struct(structured, text)
        out["ability_bonuses"] = bonus
        out["grants"].extend(grants_from_ability_bonus(bonus, source_type, source_id, name or source_id))
    if kind == "languages" or "язык" in (name or "").lower():
        languages = structured.get("languages_guess") if isinstance(structured, dict) else None
        if isinstance(languages, list):
            out["grants"].append(make_grant("language", source_type, source_id, name, values=languages, raw=text, confidence="low"))
    if kind in {"proficiency", "skill", "weapon_proficiency", "armor_proficiency", "tool_proficiency"}:
        out["grants"].append(make_grant("proficiency", source_type, source_id, name, kind=kind, raw=text, confidence="low"))
    if kind in {"darkvision", "vision"}:
        out["grants"].append(make_grant("vision", source_type, source_id, name, raw=text, confidence="medium"))
    if kind in {"resistance", "damage_resistance"}:
        out["grants"].append(make_grant("resistance", source_type, source_id, name, raw=text, confidence="medium"))
    if kind in {"speed", "movement"}:
        out["grants"].append(make_grant("movement", source_type, source_id, name, raw=text, confidence="medium"))
    if not out["grants"]:
        out["grants"].append(make_grant("feature", source_type, source_id, name, raw=text, kind=kind, confidence="display_only"))
    return out


def normalize_traits(traits: Any, source_type: str, source_id: str, limit: int = 24) -> List[Dict[str, Any]]:
    if not isinstance(traits, list):
        return []
    out: List[Dict[str, Any]] = []
    for trait in traits[:limit]:
        normalized = normalize_trait(trait, source_type, source_id)
        if normalized:
            out.append(normalized)
    return out


def split_feature_names(raw: Any) -> List[str]:
    text = compact_text(raw, 500)
    if not text or text == "-":
        return []
    parts = [p.strip(" .") for p in re.split(r",|;", text) if p.strip(" .")]
    return parts[:16]


def normalize_progression(progression: Any, class_id: str = "", source_type: str = "class") -> Dict[str, Any]:
    if not isinstance(progression, dict):
        return {}
    result: Dict[str, Any] = {}
    for level_key, row in progression.items():
        level = parse_int(level_key)
        if not level or not isinstance(row, dict):
            continue
        features = split_feature_names(row.get("Умения"))
        grants = [make_grant("class_feature", source_type, class_id, name, level=level, confidence="table_row") for name in features]
        raw: Dict[str, Any] = {}
        for key, value in row.items():
            if key in {"Уровень", "Бонус мастерства", "Умения"}:
                continue
            if value not in (None, "", "-"):
                raw[key] = value
        compact_row: Dict[str, Any] = {
            "level": level,
            "proficiency_bonus": parse_int(row.get("Бонус мастерства")),
            "features_raw": compact_text(row.get("Умения"), 900),
            "features": features,
            "grants": grants,
            "raw": raw,
        }
        if any("увеличение характеристик" in f.lower() or "увеличение значений характеристик" in f.lower() for f in features):
            compact_row["asi_or_feat"] = True
            compact_row.setdefault("grants", []).append(make_grant("asi_or_feat_window", source_type, class_id, "Увеличение характеристик / черта", level=level, confidence="table_row"))
        result[str(level)] = compact_row
    return dict(sorted(result.items(), key=lambda kv: int(kv[0])))


def normalize_feature_entries(features: Any, source_type: str, source_id: str) -> Dict[str, List[Dict[str, Any]]]:
    result: Dict[str, List[Dict[str, Any]]] = {}
    if not isinstance(features, dict):
        return result
    for level_key, entries in features.items():
        level = parse_int(level_key)
        if not isinstance(entries, list):
            continue
        level_features: List[Dict[str, Any]] = []
        for feat in entries[:20]:
            if not isinstance(feat, dict):
                continue
            name = feat.get("name") or feat.get("title") or ""
            text = compact_text(feat.get("text") or feat.get("paragraphs") or feat.get("description"), 900)
            entry = {
                "id": feat.get("id") or slugify_ru(name),
                "name": name,
                "level": parse_int(feat.get("level"), level),
                "text_preview": text,
                "grants": [make_grant("feature", source_type, source_id, name, level=parse_int(feat.get("level"), level), raw=text, confidence="display_only")],
            }
            level_features.append(entry)
        if level_features:
            result[str(level_key)] = level_features
    return result


def normalize_subclasses(groups: Any, class_id: str = "") -> List[Dict[str, Any]]:
    if not isinstance(groups, dict):
        return []
    result: List[Dict[str, Any]] = []
    for group_name, entries in groups.items():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, dict):
                continue
            subclass_id = entry.get("id") or entry.get("slug") or slugify_ru(entry.get("name"))
            features_by_level = normalize_feature_entries(entry.get("features_by_level"), "subclass", subclass_id)
            result.append(
                {
                    "id": subclass_id,
                    "name": entry.get("name"),
                    "class_id": class_id,
                    "status": entry.get("status") or group_name,
                    "group": group_name,
                    "source_group": entry.get("source_group"),
                    "features_by_level": features_by_level,
                    "grants_by_level": {level: [grant for feat in feats for grant in feat.get("grants", [])] for level, feats in features_by_level.items()},
                }
            )
    return result


def normalize_spell_links(links: Any, limit: int = 260) -> List[Dict[str, Any]]:
    if not isinstance(links, list):
        return []
    out: List[Dict[str, Any]] = []
    seen = set()
    for link in links:
        if not isinstance(link, dict):
            continue
        spell_id = link.get("spell_id") or link.get("id") or link.get("spell_id_guess")
        if not spell_id or spell_id in seen:
            continue
        seen.add(spell_id)
        out.append(
            {
                "spell_id": spell_id,
                "ru_name": link.get("ru_name") or link.get("raw_title") or link.get("title"),
                "en_name": link.get("en_name"),
                "url": link.get("url") or link.get("source_url"),
                "confidence": link.get("match_confidence") or link.get("confidence") or ("guess" if link.get("spell_id_guess") else None),
            }
        )
        if len(out) >= limit:
            break
    return out


def as_items(data: Any) -> List[Dict[str, Any]]:
    if isinstance(data, dict):
        items = data.get("items") or data.get("entries") or []
    else:
        items = data
    return [x for x in items if isinstance(x, dict)] if isinstance(items, list) else []


def index_preview_by_id(entries: Sequence[Dict[str, Any]], data_key: str, id_key: str) -> Dict[str, Dict[str, Any]]:
    out: Dict[str, Dict[str, Any]] = {}
    for entry in entries:
        data = entry.get(data_key) if isinstance(entry.get(data_key), dict) else {}
        item_id = data.get(id_key) or entry.get("id")
        if item_id:
            out[str(item_id)] = entry
    return out


def build_classes(items: List[Dict[str, Any]], preview_by_class_id: Optional[Mapping[str, Dict[str, Any]]] = None) -> Dict[str, Any]:
    preview_by_class_id = preview_by_class_id or {}
    result: Dict[str, Any] = {}
    for item in items:
        class_id = item.get("class_id") or item.get("id")
        if not class_id:
            continue
        preview = preview_by_class_id.get(str(class_id), {})
        preview_data = preview.get("class_data") if isinstance(preview.get("class_data"), dict) else {}
        hit_die = normalize_hit_die(item.get("hit_die") or preview_data.get("hit_die"))
        spellcasting = item.get("spellcasting") if isinstance(item.get("spellcasting"), dict) else {}
        spell_ability = SPELLCASTING_ABILITY_OVERRIDES.get(str(class_id))
        if not spell_ability:
            spell_ability = ability_key(spellcasting.get("ability_ru")) or ability_key(spellcasting.get("ability"))
        prof = item.get("proficiencies") if isinstance(item.get("proficiencies"), dict) else {}
        subclasses = normalize_subclasses(item.get("subclasses_by_group"), str(class_id))
        has_spellcasting = bool(spell_ability)
        if class_id not in SPELLCASTING_ABILITY_OVERRIDES:
            has_spellcasting = bool(spellcasting.get("has_spellcasting")) if spellcasting else bool(spell_ability)
        progression = normalize_progression(item.get("progression_by_level"), str(class_id), "class")
        features_by_level = normalize_feature_entries(item.get("features_by_level"), "class", str(class_id))

        class_grants: List[Dict[str, Any]] = []
        for st in normalize_save_list(prof.get("saving_throws")):
            class_grants.append(make_grant("saving_throw_proficiency", "class", str(class_id), ABILITY_LABELS[st]["ru"], ability=st, confidence="structured"))
        for kind, values in (("armor_proficiency", prof.get("armor") or []), ("weapon_proficiency", prof.get("weapons") or []), ("tool_proficiency", prof.get("tools") or [])):
            if isinstance(values, list):
                for value in values:
                    class_grants.append(make_grant(kind, "class", str(class_id), str(value), value=value, confidence="structured"))
        if hit_die:
            class_grants.append(make_grant("hit_die", "class", str(class_id), "Кость хитов", value=hit_die, confidence="structured"))
        if has_spellcasting and spell_ability:
            class_grants.append(make_grant("spellcasting", "class", str(class_id), "Использование заклинаний", ability=spell_ability, confidence="inferred"))

        result[str(class_id)] = {
            "id": class_id,
            "ru_name": item.get("ru_name") or preview.get("title"),
            "en_name": item.get("en_name"),
            "source": item.get("source") or preview.get("source"),
            "source_url": item.get("source_url") or preview.get("source_url"),
            "hit_die": hit_die,
            "hit_die_faces": parse_int(hit_die),
            "primary_abilities": PRIMARY_ABILITIES.get(str(class_id), []),
            "saving_throws": normalize_save_list(prof.get("saving_throws")),
            "proficiencies": {
                "armor": prof.get("armor") or [],
                "weapons": prof.get("weapons") or [],
                "tools": prof.get("tools") or [],
                "skills_text": prof.get("skills_text") or "",
                "raw_text": compact_text(prof.get("raw_text"), 1000),
            },
            "source_grants": class_grants,
            "progression_by_level": progression,
            "features_by_level_compact": features_by_level,
            "subclass_choice_level": SUBCLASS_CHOICE_LEVEL_OVERRIDES.get(str(class_id), parse_int(item.get("subclass_choice_level"), 3)),
            "subclasses": subclasses,
            "spellcasting": {
                "has_spellcasting": has_spellcasting,
                "type": (spellcasting.get("type") if has_spellcasting else "none"),
                "ability": spell_ability,
                "ability_ru": ABILITY_LABELS.get(spell_ability, {}).get("ru") if spell_ability else None,
                "spell_list_id": (spellcasting.get("spell_list_id") if has_spellcasting else None),
                "spell_ref_count": (spellcasting.get("spell_ref_count") if has_spellcasting else 0),
            },
            "spell_links": normalize_spell_links(item.get("spell_links") or preview_data.get("spell_links_round2") or preview_data.get("spell_refs_round1")),
            "multiclass": {
                "requirements": MULTICLASS_REQUIREMENTS.get(str(class_id)),
                "granted_proficiencies": MULTICLASS_GRANTED_PROFICIENCIES.get(str(class_id), {}),
            },
            "review_flags": item.get("review_flags") or [],
        }
    return dict(sorted(result.items(), key=lambda kv: (kv[1].get("ru_name") or kv[0]).lower()))


def normalize_variant_refs(refs: Any) -> List[Dict[str, Any]]:
    if not isinstance(refs, list):
        return []
    out: List[Dict[str, Any]] = []
    seen = set()
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        title = compact_text(ref.get("title") or ref.get("name"), 160)
        if not title:
            continue
        slug = ref.get("slug") or ref.get("id") or slugify_ru(title)
        key = str(slug or title).lower()
        if key in seen:
            continue
        seen.add(key)
        out.append(
            {
                "id": slug,
                "name": title,
                "en_name": ref.get("en_name") or "",
                "group_title": ref.get("group_title") or "",
                "relationship_guess": ref.get("relationship_guess") or "",
                "source": ref.get("source") or "",
                "url": ref.get("url") or "",
            }
        )
    return out


def is_probable_variant_title(title: Any) -> bool:
    """Filter obvious parser sentence fragments from subrace/options lists.

    Parser output sometimes treats descriptive text as a variant title, e.g.
    "Дженази земли более замкнуты" or "Некоторые полуорки слышат...".
    Such lines must stay in audit/review, but must not become selectable LSS
    subraces.
    """
    raw = compact_text(title, 220)
    if not raw:
        return False
    low = raw.lower().replace("ё", "е")
    if re.search(r"[.!?;:]", raw):
        return False
    if re.match(r"^(некоторые|о|об|хотя|если|когда|поскольку|однако)\b", low):
        return False
    if re.search(r"\b(более|обычно|могут|может|слышат|живут|обладают|являются|почти|никто|которые|которых|который|были|становятся|считаются)\b", low):
        return False
    # Long variant names exist, but most real D&D subrace/origin titles are short.
    if len(low.split()) > 6:
        return False
    return True


def split_variant_refs_for_lss(refs: List[Dict[str, Any]], race_id: str, warnings: List[str]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    valid: List[Dict[str, Any]] = []
    review: List[Dict[str, Any]] = []
    for ref in refs:
        title = ref.get("name") or ref.get("title")
        if is_probable_variant_title(title):
            valid.append(ref)
            continue
        item = dict(ref)
        item["review_flags"] = list(item.get("review_flags") or []) + ["variant_ref_sentence_fragment_review"]
        review.append(item)
        warnings.append(f"race {race_id}: variant ref kept for audit, hidden from LSS select: {title}")
    return valid, review


def group_variant_traits(traits: Any) -> Dict[str, List[Dict[str, Any]]]:
    result: Dict[str, List[Dict[str, Any]]] = {}
    if not isinstance(traits, list):
        return result
    for trait in traits:
        if not isinstance(trait, dict):
            continue
        guess = trait.get("variant_title_guess") or trait.get("variant") or trait.get("variant_title")
        if not guess:
            continue
        result.setdefault(name_key(guess), []).append(trait)
    return result


def attach_variant_traits(options: List[Dict[str, Any]], race_id: str, preview_data: Mapping[str, Any], warnings: List[str]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    assigned_by_title = group_variant_traits(preview_data.get("variant_traits_round2"))
    unassigned_raw = preview_data.get("variant_traits_unassigned_round2") if isinstance(preview_data.get("variant_traits_unassigned_round2"), list) else []
    unassigned = [normalize_trait(t, "subrace", f"{race_id}:{t.get('variant_title_guess') or 'unassigned'}") for t in unassigned_raw]
    unassigned = [t for t in unassigned if t]

    enriched: List[Dict[str, Any]] = []
    used_unassigned_indices = set()
    for index, opt in enumerate(options):
        opt_id = str(opt.get("id") or slugify_ru(opt.get("name")))
        opt_key = name_key(opt.get("name"))
        title_traits = assigned_by_title.get(opt_key, [])
        normalized_traits = normalize_traits(title_traits, "subrace", opt_id)
        confidence = "high" if normalized_traits else None

        # Conservative fallback: if parser produced N unassigned variant ability lines and N variants,
        # attach line by order as candidate, not canonical. This helps LSS display "maybe from this
        # subrace" without silently enforcing it.
        candidate_traits: List[Dict[str, Any]] = []
        if not normalized_traits and unassigned and len(unassigned) >= len(options) and (len(unassigned) - len(options) <= 2) and index < len(unassigned):
            candidate = dict(unassigned[index])
            candidate["candidate_for_subrace"] = opt.get("name")
            candidate["candidate_confidence"] = "low_order_based_review"
            candidate["review_flags"] = list(candidate.get("review_flags") or []) + ["subrace_trait_order_based_candidate"]
            candidate_traits.append(candidate)
            used_unassigned_indices.add(index)
            warnings.append(f"race {race_id}: attached order-based candidate trait to subrace {opt.get('name')}")

        opt = dict(opt)
        opt["parent_race_id"] = race_id
        opt["traits"] = normalized_traits
        opt["candidate_traits"] = candidate_traits
        opt["source_grants"] = [g for t in normalized_traits + candidate_traits for g in t.get("grants", [])]
        opt["review_flags"] = []
        if candidate_traits:
            opt["review_flags"].append("has_order_based_candidate_traits")
        if not normalized_traits and not candidate_traits:
            opt["review_flags"].append("subrace_traits_missing_or_not_safely_matched")
        if confidence:
            opt["confidence"] = confidence
        enriched.append(opt)

    remaining_unassigned = [trait for i, trait in enumerate(unassigned) if i not in used_unassigned_indices]
    return enriched, remaining_unassigned


def build_races(items: List[Dict[str, Any]], preview_by_race_id: Optional[Mapping[str, Dict[str, Any]]] = None, warnings: Optional[List[str]] = None) -> Dict[str, Any]:
    preview_by_race_id = preview_by_race_id or {}
    warnings = warnings if warnings is not None else []
    result: Dict[str, Any] = {}
    for item in items:
        race_id = item.get("race_id") or item.get("id")
        if not race_id:
            continue
        race_id = str(race_id)
        preview = preview_by_race_id.get(race_id, {})
        preview_data = preview.get("race_data") if isinstance(preview.get("race_data"), dict) else {}
        speed = item.get("speed") if isinstance(item.get("speed"), dict) else {}
        size = item.get("size") if isinstance(item.get("size"), dict) else {}
        darkvision = item.get("darkvision") if isinstance(item.get("darkvision"), dict) else {}
        base_traits_raw = preview_data.get("base_traits_round2") or item.get("traits") or []
        base_traits = normalize_traits(base_traits_raw, "race", race_id)
        ability_bonus = normalize_ability_bonus_struct(item.get("ability_score_increase"), compact_text([t.get("text") for t in base_traits_raw if isinstance(t, dict) and (t.get("kind") == "ability_score_increase" or t.get("name") == "Увеличение характеристик")], 1200))
        variant_refs_all = normalize_variant_refs(preview_data.get("variant_refs_round2") or preview_data.get("variants_round2") or item.get("variant_refs"))
        variant_refs, variant_refs_review = split_variant_refs_for_lss(variant_refs_all, race_id, warnings)
        variant_options, unassigned_variant_traits = attach_variant_traits(variant_refs, race_id, preview_data, warnings)

        source_grants: List[Dict[str, Any]] = []
        source_grants.extend(grants_from_ability_bonus(ability_bonus, "race", race_id, item.get("ru_name") or race_id))
        source_grants.extend(g for trait in base_traits for g in trait.get("grants", []))
        if size.get("size"):
            source_grants.append(make_grant("size", "race", race_id, "Размер", value=size.get("size"), raw=compact_text(size.get("raw"), 300), confidence="structured"))
        if speed.get("walk_ft"):
            source_grants.append(make_grant("speed", "race", race_id, "Скорость", walk_ft=speed.get("walk_ft"), raw=compact_text(speed.get("raw"), 280), confidence="structured"))
        if darkvision:
            source_grants.append(make_grant("vision", "race", race_id, "Тёмное зрение", value=darkvision, confidence="structured"))
        spell_links = normalize_spell_links(item.get("spell_links") or preview_data.get("spell_refs_round2") or preview_data.get("spell_refs_round1"), limit=120)
        for link in spell_links:
            source_grants.append(make_grant("spell_grant_candidate", "race", race_id, link.get("ru_name") or link.get("spell_id"), spell_id=link.get("spell_id"), relation="race_or_subrace_reference", confidence=link.get("confidence") or "guess"))

        result[race_id] = {
            "id": race_id,
            "ru_name": item.get("ru_name") or preview.get("title"),
            "en_name": item.get("en_name"),
            "source": item.get("source") or preview.get("source"),
            "source_url": item.get("source_url") or preview.get("source_url"),
            "family_id": item.get("family_id") or preview_data.get("family_id"),
            "is_origin": bool(item.get("is_origin")),
            "is_variant": bool(item.get("is_variant")),
            "variant_of": item.get("variant_of") or "",
            "ability_score_increase": ability_bonus,
            "size": {"value": size.get("size"), "raw": compact_text(size.get("raw"), 420)},
            "speed": {"walk_ft": speed.get("walk_ft"), "raw": compact_text(speed.get("raw"), 280)},
            "darkvision": darkvision,
            "languages": item.get("languages") or {},
            "traits": base_traits,
            "choices": item.get("choices") or [],
            "subrace_options": variant_options,
            "subrace_unassigned_traits": unassigned_variant_traits,
            "variant_refs_review": variant_refs_review,
            "spell_links": spell_links,
            "source_grants": source_grants,
            "review_flags": list(item.get("review_flags") or []) + (["has_unassigned_variant_traits"] if unassigned_variant_traits else []) + (["has_variant_ref_review"] if variant_refs_review else []),
        }
        if unassigned_variant_traits:
            warnings.append(f"race {race_id}: {len(unassigned_variant_traits)} unassigned variant traits preserved for review")
    return dict(sorted(result.items(), key=lambda kv: (kv[1].get("ru_name") or kv[0]).lower()))


def build_backgrounds(items: List[Dict[str, Any]], preview_by_background_id: Optional[Mapping[str, Dict[str, Any]]] = None) -> Dict[str, Any]:
    preview_by_background_id = preview_by_background_id or {}
    result: Dict[str, Any] = {}
    for item in items:
        background_id = item.get("background_id") or item.get("id")
        if not background_id:
            continue
        background_id = str(background_id)
        preview = preview_by_background_id.get(background_id, {})
        preview_data = preview.get("background_data") if isinstance(preview.get("background_data"), dict) else {}
        feature = item.get("feature") if isinstance(item.get("feature"), dict) else {}
        skills = item.get("skill_proficiencies") or []
        tools = item.get("tool_proficiencies") or []
        languages = item.get("languages") or []
        source_grants: List[Dict[str, Any]] = []
        for skill in skills:
            source_grants.append(make_grant("skill_proficiency", "background", background_id, str(skill), value=skill, confidence="structured"))
        for tool in tools:
            source_grants.append(make_grant("tool_proficiency", "background", background_id, str(tool), value=tool, confidence="structured"))
        for lang in languages:
            source_grants.append(make_grant("language", "background", background_id, str(lang), value=lang, confidence="structured"))
        if feature:
            source_grants.append(make_grant("background_feature", "background", background_id, feature.get("name") or feature.get("title") or "Умение предыстории", raw=compact_text(feature.get("text"), 1200), confidence="structured"))
        if item.get("equipment_raw"):
            source_grants.append(make_grant("equipment_raw", "background", background_id, "Снаряжение", raw=compact_text(item.get("equipment_raw"), 800), confidence="raw"))

        result[background_id] = {
            "id": background_id,
            "ru_name": item.get("name_ru") or item.get("ru_name") or item.get("title") or preview.get("title"),
            "en_name": item.get("name_en") or item.get("en_name") or preview.get("en_name"),
            "source": item.get("source") or preview.get("source"),
            "source_url": item.get("source_url") or preview.get("source_url"),
            "skill_proficiencies": skills,
            "tool_proficiencies": tools,
            "languages": languages,
            "equipment_raw": compact_text(item.get("equipment_raw"), 800),
            "feature": {"id": feature.get("id"), "name": feature.get("name") or feature.get("title"), "text_preview": compact_text(feature.get("text"), 1200)},
            "variants": item.get("variants") or preview_data.get("variants_round1") or [],
            "personality_tables": item.get("personality_tables") or [],
            "options_tables": item.get("options_tables") or [],
            "source_grants": source_grants,
            "review_flags": item.get("review_flags") or [],
        }
    return dict(sorted(result.items(), key=lambda kv: (kv[1].get("ru_name") or kv[0]).lower()))


def build_spells(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    result: Dict[str, Any] = {}
    for entry in entries:
        spell_id = entry.get("id")
        if not spell_id:
            continue
        data = entry.get("spell_data") if isinstance(entry.get("spell_data"), dict) else {}
        mechanics = entry.get("mechanics") if isinstance(entry.get("mechanics"), dict) else {}
        components = data.get("components") if isinstance(data.get("components"), dict) else {}
        result[str(spell_id)] = {
            "id": spell_id,
            "ru_name": data.get("ru_name") or entry.get("title"),
            "en_name": data.get("en_name"),
            "level": data.get("level"),
            "school": data.get("school"),
            "school_en": data.get("school_en"),
            "casting_time": data.get("casting_time"),
            "range": data.get("range"),
            "duration": data.get("duration"),
            "components_display": data.get("components_display") or components.get("display"),
            "components": components,
            "concentration": bool(data.get("concentration")),
            "ritual": bool(data.get("ritual")),
            "classes": data.get("classes") or mechanics.get("classes") or [],
            "subclasses": data.get("subclasses") or [],
            "damage_types": mechanics.get("damage_types") or [],
            "conditions": mechanics.get("conditions") or [],
            "saving_throws": mechanics.get("saving_throws") or [],
            "summary": compact_text(entry.get("summary") or mechanics.get("short_rules"), 700),
            "source": data.get("source") or entry.get("source"),
            "source_code": data.get("source_code"),
            "source_url": entry.get("source_url"),
        }
    return dict(sorted(result.items(), key=lambda kv: (kv[1].get("ru_name") or kv[0]).lower()))


def normalize_feat_ability_increases(values: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    if not isinstance(values, list):
        return out
    for item in values:
        if not isinstance(item, dict):
            continue
        abilities = []
        for ab in item.get("abilities") or []:
            key = ability_key(ab) or str(ab).lower()
            if key in ABILITY_LABELS and key not in abilities:
                abilities.append(key)
        amount = parse_int(item.get("amount"), 1)
        out.append({"abilities": abilities, "amount": amount, "text": compact_text(item.get("text"), 500), "mode": "choice" if len(abilities) > 1 else "fixed"})
    return out


def build_feats(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    result: Dict[str, Any] = {}
    for entry in entries:
        feat_id = entry.get("id")
        if not feat_id:
            continue
        data = entry.get("feat_data") if isinstance(entry.get("feat_data"), dict) else {}
        mechanics = entry.get("mechanics") if isinstance(entry.get("mechanics"), dict) else {}
        ability_increases = normalize_feat_ability_increases(data.get("ability_increases_round1") or mechanics.get("ability_increases"))
        proficiencies = data.get("proficiencies_round1") or mechanics.get("proficiencies") or []
        spell_refs = normalize_spell_links(data.get("spell_refs_round1") or mechanics.get("spell_refs"), 80)
        short_rules = mechanics.get("short_rules") if isinstance(mechanics.get("short_rules"), list) else entry.get("body") or []
        grants: List[Dict[str, Any]] = []
        for inc in ability_increases:
            if inc.get("mode") == "fixed" and len(inc.get("abilities") or []) == 1:
                grants.append(make_grant("ability_bonus", "feat", str(feat_id), data.get("ru_name") or entry.get("title"), ability=inc["abilities"][0], value=inc.get("amount"), confidence="structured"))
            else:
                grants.append(make_grant("ability_bonus_choice", "feat", str(feat_id), data.get("ru_name") or entry.get("title"), abilities=inc.get("abilities"), value=inc.get("amount"), raw=inc.get("text"), confidence="structured"))
        for prof in proficiencies:
            grants.append(make_grant("proficiency_or_special_rule", "feat", str(feat_id), compact_text(prof, 120), raw=compact_text(prof, 500), confidence="raw"))
        for spell in spell_refs:
            grants.append(make_grant("spell_grant_candidate", "feat", str(feat_id), spell.get("ru_name") or spell.get("spell_id"), spell_id=spell.get("spell_id"), confidence=spell.get("confidence") or "guess"))
        for rule in short_rules[:10]:
            grants.append(make_grant("feat_rule", "feat", str(feat_id), compact_text(rule, 120), raw=compact_text(rule, 700), confidence="display_only"))

        result[str(feat_id)] = {
            "id": feat_id,
            "ru_name": data.get("ru_name") or entry.get("title"),
            "en_name": data.get("en_name"),
            "source": data.get("source") or entry.get("source"),
            "source_code": data.get("source_code"),
            "source_url": entry.get("source_url"),
            "ruleset": data.get("ruleset"),
            "bucket": data.get("bucket"),
            "requirements": data.get("requirements") or mechanics.get("requirements") or [],
            "affects": data.get("affects_round1") or mechanics.get("affects") or [],
            "ability_increases": ability_increases,
            "proficiencies": proficiencies,
            "spell_links": spell_refs,
            "short_rules": [compact_text(x, 700) for x in short_rules[:12]],
            "source_grants": grants,
            "review_flags": [entry.get("review_status")] if entry.get("review_status") else [],
        }
    return dict(sorted(result.items(), key=lambda kv: (kv[1].get("ru_name") or kv[0]).lower()))


def build_source_grants(classes: Mapping[str, Any], races: Mapping[str, Any], backgrounds: Mapping[str, Any], feats: Mapping[str, Any]) -> Dict[str, List[Dict[str, Any]]]:
    grants: Dict[str, List[Dict[str, Any]]] = {}
    for class_id, item in classes.items():
        grants[f"class:{class_id}"] = list(item.get("source_grants") or [])
        for level, row in (item.get("progression_by_level") or {}).items():
            key = f"class:{class_id}:level:{level}"
            grants[key] = list(row.get("grants") or [])
        for subclass in item.get("subclasses") or []:
            scid = subclass.get("id")
            if not scid:
                continue
            all_sc_grants: List[Dict[str, Any]] = []
            for level, level_grants in (subclass.get("grants_by_level") or {}).items():
                grants[f"subclass:{scid}:level:{level}"] = level_grants
                all_sc_grants.extend(level_grants)
            grants[f"subclass:{scid}"] = all_sc_grants
    for race_id, item in races.items():
        grants[f"race:{race_id}"] = list(item.get("source_grants") or [])
        for sub in item.get("subrace_options") or []:
            sid = sub.get("id")
            if sid:
                grants[f"subrace:{race_id}:{sid}"] = list(sub.get("source_grants") or [])
    for bg_id, item in backgrounds.items():
        grants[f"background:{bg_id}"] = list(item.get("source_grants") or [])
    for feat_id, item in feats.items():
        grants[f"feat:{feat_id}"] = list(item.get("source_grants") or [])
    return grants


def build_lookup(classes: Mapping[str, Any], races: Mapping[str, Any], backgrounds: Mapping[str, Any], spells: Mapping[str, Any], feats: Mapping[str, Any]) -> Dict[str, Any]:
    def names_map(items: Mapping[str, Mapping[str, Any]]) -> Dict[str, str]:
        out: Dict[str, str] = {}
        for item_id, item in items.items():
            for value in (item.get("ru_name"), item.get("en_name"), item_id):
                if value:
                    out[str(value).strip().lower()] = item_id
                    out[name_key(value)] = item_id
        return out

    return {
        "class_by_name": names_map(classes),
        "race_by_name": names_map(races),
        "background_by_name": names_map(backgrounds),
        "spell_by_name": names_map(spells),
        "feat_by_name": names_map(feats),
    }


# Сборка единого контракта LSS из найденных источников классов, рас, происхождений, заклинаний и черт.
def build_payload(root: Path, paths: Mapping[str, Path]) -> Dict[str, Any]:
    classes_raw = load_json(paths["classes_lss"])
    races_raw = load_json(paths["races_lss"])
    backgrounds_raw = load_json(paths["backgrounds_lss"])
    spells_raw = load_json(paths["spells_preview"])
    classes_preview_raw = load_json(paths["classes_preview"]) if paths.get("classes_preview") else {}
    races_preview_raw = load_json(paths["races_preview"]) if paths.get("races_preview") else {}
    backgrounds_preview_raw = load_json(paths["backgrounds_preview"]) if paths.get("backgrounds_preview") else {}
    feats_preview_raw = load_json(paths["feats_preview"]) if paths.get("feats_preview") else {"entries": []}

    warnings: List[str] = []
    classes_preview_entries = as_items(classes_preview_raw)
    races_preview_entries = as_items(races_preview_raw)
    backgrounds_preview_entries = as_items(backgrounds_preview_raw)
    feats_preview_entries = as_items(feats_preview_raw)

    classes_preview_by_id = index_preview_by_id(classes_preview_entries, "class_data", "class_id")
    races_preview_by_id = index_preview_by_id(races_preview_entries, "race_data", "race_id")
    backgrounds_preview_by_id = index_preview_by_id(backgrounds_preview_entries, "background_data", "background_id")

    classes = build_classes(as_items(classes_raw), classes_preview_by_id)
    races = build_races(as_items(races_raw), races_preview_by_id, warnings)
    backgrounds = build_backgrounds(as_items(backgrounds_raw), backgrounds_preview_by_id)
    spells = build_spells(as_items(spells_raw))
    feats = build_feats(feats_preview_entries)

    for class_id in MULTICLASS_REQUIREMENTS:
        if class_id not in classes:
            warnings.append(f"manual multiclass requirement has no class in source: {class_id}")
    for class_id, item in classes.items():
        if not item.get("hit_die"):
            warnings.append(f"class missing normalized hit_die: {class_id}")
        if item.get("spellcasting", {}).get("has_spellcasting") and not item.get("spellcasting", {}).get("ability"):
            warnings.append(f"spellcasting class missing ability: {class_id}")
    if not feats:
        warnings.append("feats preview not found or empty; LSS feat details will be unavailable")

    source_grants = build_source_grants(classes, races, backgrounds, feats)

    return {
        "entity_type": "lss_constructor_rules",
        "schema_version": SCHEMA_VERSION,
        "generated_at": now_iso(),
        "generator": "tools/build_lss_constructor_rules.py",
        "project_note": "Lightweight mechanical rules for LSS constructor. Full lore/raw mechanics stay in encyclopedia datasets. Ambiguous parsed data is preserved as review/candidate, not silently enforced.",
        "sources": {name: rel_to_root(root, path) for name, path in paths.items() if path},
        "rules": {
            "ability_labels": ABILITY_LABELS,
            "hp": HP_RULES,
            "ability_scores": ABILITY_SCORE_RULES,
            "multiclass_requirements": MULTICLASS_REQUIREMENTS,
            "multiclass_granted_proficiencies": MULTICLASS_GRANTED_PROFICIENCIES,
            "grant_types_note": "source_grants are display/mechanics hints for LSS. Apply only high/structured grants automatically; candidate/review grants require UI confirmation.",
        },
        "classes": classes,
        "races": races,
        "backgrounds": backgrounds,
        "feats": feats,
        "spells": spells,
        "source_grants": source_grants,
        "lookup": build_lookup(classes, races, backgrounds, spells, feats),
        "build_report": {
            "class_count": len(classes),
            "race_count": len(races),
            "background_count": len(backgrounds),
            "feat_count": len(feats),
            "spell_count": len(spells),
            "source_grant_buckets": len(source_grants),
            "warnings": warnings[:300],
            "warning_count": len(warnings),
            "review_notes": [
                "Subrace candidate traits marked low_order_based_review must be shown as review/candidate until manually confirmed.",
                "Frontend should prefer structured source_grants and avoid parsing raw text with runtime regex.",
                "For old saved characters, do not auto-apply ability bonuses without source-tracking to avoid double counting.",
            ],
        },
    }


# ---------------------------------------------------------------------------
# Round 3 compact/audit split
# ---------------------------------------------------------------------------

COMPACT_TEXT_LIMITS = {
    "text_preview": 320,
    "summary": 280,
    "raw": 220,
    "features_raw": 420,
    "equipment_raw": 420,
    "short_rules_item": 360,
}

DROP_FROM_COMPACT_KEYS = {
    # Heavy or duplicate fields. Canonical raw remains in source preview/LSS-ready
    # datasets and the audit report points to review buckets.
    "source_grants",  # top-level source_grants only; entity-level grants are kept.
    "personality_tables",
    "options_tables",
    "variants",
    "subrace_unassigned_traits",
    "variant_refs_review",
    "grants_by_level",  # duplicate of subclass features_by_level grants.
}

DROP_NESTED_RAW_KEYS = {
    "raw_text",
    "raw_html",
    "body",
    "full_description",
    "description_full",
    "paragraphs",
    "content",
    "tables",
}


def default_audit_output_path(out_path: Path) -> Path:
    return out_path.with_name(out_path.stem + ".audit" + out_path.suffix)


def byte_size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def limit_list(values: Any, limit: int) -> Any:
    if not isinstance(values, list):
        return values
    return values[:limit]


def compact_grant(grant: Any) -> Any:
    if not isinstance(grant, dict):
        return grant
    out = {}
    for key, value in grant.items():
        if key in DROP_NESTED_RAW_KEYS:
            continue
        if key == "raw":
            value = compact_text(value, COMPACT_TEXT_LIMITS["raw"])
        if value not in (None, "", [], {}):
            out[key] = value
    return out


def compact_trait(trait: Any, *, candidate: bool = False) -> Any:
    if not isinstance(trait, dict):
        return trait
    out: Dict[str, Any] = {}
    keep_keys = {
        "id", "name", "kind", "scope", "scope_reason", "ability_bonuses",
        "review_flags", "candidate_for_subrace", "candidate_confidence", "confidence",
    }
    for key in keep_keys:
        if key in trait and trait[key] not in (None, "", [], {}):
            out[key] = trait[key]
    text = compact_text(trait.get("text_preview") or trait.get("raw"), 240 if candidate else COMPACT_TEXT_LIMITS["text_preview"])
    if text:
        out["text_preview"] = text
    grants = trait.get("grants") if isinstance(trait.get("grants"), list) else []
    if grants:
        out["grants"] = [compact_grant(g) for g in grants[:8] if compact_grant(g)]
    return out


def compact_progression_row(row: Any) -> Any:
    if not isinstance(row, dict):
        return row
    out: Dict[str, Any] = {}
    for key in ("level", "proficiency_bonus", "features", "asi_or_feat"):
        if key in row and row[key] not in (None, "", [], {}):
            out[key] = row[key]
    if row.get("features_raw"):
        out["features_raw"] = compact_text(row.get("features_raw"), COMPACT_TEXT_LIMITS["features_raw"])
    grants = row.get("grants") if isinstance(row.get("grants"), list) else []
    if grants:
        out["grants"] = [compact_grant(g) for g in grants[:16] if compact_grant(g)]
    return out


def compact_feature_entry(entry: Any) -> Any:
    if not isinstance(entry, dict):
        return entry
    out: Dict[str, Any] = {}
    for key in ("id", "name", "level"):
        if key in entry and entry[key] not in (None, "", [], {}):
            out[key] = entry[key]
    text = compact_text(entry.get("text_preview"), COMPACT_TEXT_LIMITS["text_preview"])
    if text:
        out["text_preview"] = text
    grants = entry.get("grants") if isinstance(entry.get("grants"), list) else []
    if grants:
        out["grants"] = [compact_grant(g) for g in grants[:8] if compact_grant(g)]
    return out


def compact_features_by_level(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    out: Dict[str, Any] = {}
    for level, entries in value.items():
        if isinstance(entries, list):
            out[level] = [compact_feature_entry(e) for e in entries[:16]]
        else:
            out[level] = entries
    return out


def compact_subclass(item: Any) -> Any:
    if not isinstance(item, dict):
        return item
    out: Dict[str, Any] = {}
    for key in ("id", "name", "class_id", "status", "group", "source_group", "review_flags"):
        if key in item and item[key] not in (None, "", [], {}):
            out[key] = item[key]
    if item.get("features_by_level"):
        out["features_by_level"] = compact_features_by_level(item.get("features_by_level"))
    return out


def compact_entity(entity: Any, section: str = "") -> Any:
    if not isinstance(entity, dict):
        return entity
    out: Dict[str, Any] = {}
    for key, value in entity.items():
        if key in DROP_NESTED_RAW_KEYS:
            continue
        if key in {"personality_tables", "options_tables", "variants"}:
            continue
        if key == "progression_by_level" and isinstance(value, dict):
            out[key] = {level: compact_progression_row(row) for level, row in value.items()}
            continue
        if key in {"features_by_level", "features_by_level_compact"} and isinstance(value, dict):
            out[key] = compact_features_by_level(value)
            continue
        if key == "subclasses" and isinstance(value, list):
            out[key] = [compact_subclass(x) for x in value]
            continue
        if key == "traits" and isinstance(value, list):
            out[key] = [compact_trait(x) for x in value[:24]]
            continue
        if key == "candidate_traits" and isinstance(value, list):
            # Keep a tiny preview so UI can say “requires review” without dragging
            # full raw candidate text into LSS runtime.
            out[key] = [compact_trait(x, candidate=True) for x in value[:6]]
            continue
        if key == "subrace_options" and isinstance(value, list):
            out[key] = [compact_entity(x, "subrace") for x in value]
            continue
        if key == "source_grants" and isinstance(value, list):
            # Entity-level grants are important for LSS. Keep them, but remove long raw.
            out[key] = [compact_grant(g) for g in value[:80] if compact_grant(g)]
            continue
        if key == "short_rules" and isinstance(value, list):
            out[key] = [compact_text(x, COMPACT_TEXT_LIMITS["short_rules_item"]) for x in value[:8]]
            continue
        if key == "feature" and isinstance(value, dict):
            out[key] = {
                k: (compact_text(v, 420) if k == "text_preview" else v)
                for k, v in value.items()
                if v not in (None, "", [], {})
            }
            continue
        if key in {"text_preview", "summary", "equipment_raw", "features_raw", "raw"}:
            limit = COMPACT_TEXT_LIMITS.get(key, 300)
            out[key] = compact_text(value, limit)
            continue
        if isinstance(value, dict):
            # Keep normal nested dictionaries, but compact grants/features recursively.
            out[key] = compact_entity(value, section)
            continue
        if isinstance(value, list):
            # Most lists are small; leave them except obvious long strings.
            trimmed = []
            for item in value[:120]:
                if isinstance(item, str):
                    trimmed.append(compact_text(item, 360))
                elif isinstance(item, dict):
                    trimmed.append(compact_entity(item, section))
                else:
                    trimmed.append(item)
            out[key] = trimmed
            continue
        out[key] = value
    return {k: v for k, v in out.items() if v not in (None, "", [], {})}


# Отдельный результат аудита: неоднозначности сохраняются для ручной проверки, не приравниваются к применённым механикам.
def collect_audit_payload(payload: Mapping[str, Any]) -> Dict[str, Any]:
    races = payload.get("races") if isinstance(payload.get("races"), dict) else {}
    classes = payload.get("classes") if isinstance(payload.get("classes"), dict) else {}
    backgrounds = payload.get("backgrounds") if isinstance(payload.get("backgrounds"), dict) else {}
    feats = payload.get("feats") if isinstance(payload.get("feats"), dict) else {}

    race_review: List[Dict[str, Any]] = []
    for race_id, race in races.items():
        if not isinstance(race, dict):
            continue
        race_flags = list(race.get("review_flags") or [])
        remaining = race.get("subrace_unassigned_traits") or []
        subrace_reviews = []
        for sub in race.get("subrace_options") or []:
            if not isinstance(sub, dict):
                continue
            flags = list(sub.get("review_flags") or [])
            candidates = sub.get("candidate_traits") or []
            if flags or candidates:
                subrace_reviews.append({
                    "id": sub.get("id"),
                    "name": sub.get("name"),
                    "review_flags": flags,
                    "candidate_traits": [compact_trait(x, candidate=True) for x in candidates],
                })
        variant_ref_review = race.get("variant_refs_review") or []
        if race_flags or remaining or subrace_reviews or variant_ref_review:
            race_review.append({
                "id": race_id,
                "name": race.get("ru_name") or race.get("name"),
                "review_flags": race_flags,
                "variant_refs_review_count": len(variant_ref_review) if isinstance(variant_ref_review, list) else 0,
                "variant_refs_review": variant_ref_review[:40] if isinstance(variant_ref_review, list) else [],
                "unassigned_variant_traits_review_count": len(remaining) if isinstance(remaining, list) else 0,
                "unassigned_variant_traits_review": [compact_trait(x, candidate=True) for x in remaining[:40]] if isinstance(remaining, list) else [],
                "subraces": subrace_reviews,
            })

    class_review = []
    for class_id, cls in classes.items():
        if isinstance(cls, dict) and cls.get("review_flags"):
            class_review.append({"id": class_id, "name": cls.get("ru_name"), "review_flags": cls.get("review_flags")})

    background_review = []
    for bg_id, bg in backgrounds.items():
        if isinstance(bg, dict) and bg.get("review_flags"):
            background_review.append({"id": bg_id, "name": bg.get("ru_name"), "review_flags": bg.get("review_flags")})

    feat_review = []
    for feat_id, feat in feats.items():
        if isinstance(feat, dict) and feat.get("review_flags"):
            feat_review.append({"id": feat_id, "name": feat.get("ru_name"), "review_flags": feat.get("review_flags")})

    return {
        "entity_type": "lss_constructor_rules_audit",
        "schema_version": SCHEMA_VERSION + "_audit",
        "generated_at": payload.get("generated_at"),
        "generator": payload.get("generator"),
        "sources": payload.get("sources"),
        "project_note": "Audit/review companion for compact LSS constructor rules. LSS runtime should load lss_constructor_rules.json, not this audit file.",
        "size_report_bytes_before_compact": {
            key: byte_size(payload.get(key)) for key in ("classes", "races", "backgrounds", "feats", "spells", "source_grants", "lookup")
        },
        "build_report": payload.get("build_report"),
        "review": {
            "races": race_review,
            "classes": class_review,
            "backgrounds": background_review,
            "feats": feat_review,
        },
    }


# Подготовка компактного набора для браузера; подробный аудит остаётся отдельным файлом.
def compact_payload_for_frontend(payload: Mapping[str, Any]) -> Dict[str, Any]:
    classes = {k: compact_entity(v, "class") for k, v in (payload.get("classes") or {}).items()}
    races = {k: compact_entity(v, "race") for k, v in (payload.get("races") or {}).items()}
    backgrounds = {k: compact_entity(v, "background") for k, v in (payload.get("backgrounds") or {}).items()}
    feats = {k: compact_entity(v, "feat") for k, v in (payload.get("feats") or {}).items()}
    spells = {k: compact_entity(v, "spell") for k, v in (payload.get("spells") or {}).items()}
    compact: Dict[str, Any] = {
        "entity_type": payload.get("entity_type"),
        "schema_version": payload.get("schema_version"),
        "generated_at": payload.get("generated_at"),
        "generator": payload.get("generator"),
        "project_note": "Compact runtime rules for LSS constructor. Review/raw companion lives in lss_constructor_rules.audit.json. Full text remains in Bestiary datasets.",
        "sources": payload.get("sources"),
        "rules": payload.get("rules"),
        "classes": classes,
        "races": races,
        "backgrounds": backgrounds,
        "feats": feats,
        "spells": spells,
        "lookup": payload.get("lookup"),
        "build_report": dict(payload.get("build_report") or {}),
    }
    report = compact["build_report"]
    if isinstance(report, dict):
        report["compact_mode"] = True
        report["audit_file"] = "lss_constructor_rules.audit.json"
        report["source_grants_top_level_omitted"] = True
        report["runtime_size_bytes"] = byte_size(compact)
        report["runtime_size_mb"] = round(report["runtime_size_bytes"] / 1024 / 1024, 2)
    return compact


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build lightweight LSS constructor rules JSON for D&D Trader.")
    parser.add_argument("--root", default=".", help="Project root. Default: current directory.")
    parser.add_argument("--out", default=None, help="Output path. Default: frontend/static/data/lss_constructor_rules.json if frontend exists, else static/data/lss_constructor_rules.json.")
    parser.add_argument("--audit-out", default=None, help="Audit/review output path. Default: same directory as --out with .audit before .json.")
    parser.add_argument("--pretty", action="store_true", help="Write formatted JSON instead of compact JSON. Useful for manual inspection, worse for runtime size.")
    parser.add_argument("--classes", default=None, help="Override classes_lss_ready JSON path.")
    parser.add_argument("--races", default=None, help="Override races_lss_ready JSON path.")
    parser.add_argument("--backgrounds", default=None, help="Override backgrounds_lss_ready JSON path.")
    parser.add_argument("--spells", default=None, help="Override spells_bestiari_preview JSON path.")
    parser.add_argument("--classes-preview", default=None, help="Override classes_bestiari_preview JSON path.")
    parser.add_argument("--races-preview", default=None, help="Override races_bestiari_preview JSON path.")
    parser.add_argument("--backgrounds-preview", default=None, help="Override backgrounds_bestiari_preview JSON path.")
    parser.add_argument("--feats", default=None, help="Override feats_bestiari_preview JSON path.")
    return parser.parse_args(argv)


def resolve_input(root: Path, key: str, override: Optional[str], required: bool = True) -> Optional[Path]:
    if override:
        path = (root / override).resolve() if not Path(override).is_absolute() else Path(override).resolve()
        if not path.exists():
            print(f"ERROR: {key} override not found: {path}", file=sys.stderr)
            raise FileNotFoundError(str(path))
        return path
    found = resolve_first(root, DEFAULT_INPUTS[key])
    if not found and required:
        print(f"ERROR: cannot find input {key}. Tried:", file=sys.stderr)
        for candidate in DEFAULT_INPUTS[key]:
            print(f"  - {candidate}", file=sys.stderr)
        raise FileNotFoundError(key)
    return found


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    root = Path(args.root).resolve()
    if not root.exists():
        print(f"ERROR: project root not found: {root}", file=sys.stderr)
        return 2

    try:
        resolved: Dict[str, Path] = {
            "classes_lss": resolve_input(root, "classes_lss", args.classes, True),
            "races_lss": resolve_input(root, "races_lss", args.races, True),
            "backgrounds_lss": resolve_input(root, "backgrounds_lss", args.backgrounds, True),
            "spells_preview": resolve_input(root, "spells_preview", args.spells, True),
        }
        optional = {
            "classes_preview": ("classes_preview", args.classes_preview),
            "races_preview": ("races_preview", args.races_preview),
            "backgrounds_preview": ("backgrounds_preview", args.backgrounds_preview),
            "feats_preview": ("feats_preview", args.feats),
        }
        for out_key, (input_key, override) in optional.items():
            found = resolve_input(root, input_key, override, False)
            if found:
                resolved[out_key] = found
    except FileNotFoundError:
        return 2

    out_path = Path(args.out).resolve() if args.out else default_output_path(root).resolve()
    audit_path = Path(args.audit_out).resolve() if args.audit_out else default_audit_output_path(out_path).resolve()
    full_payload = build_payload(root, resolved)
    audit_payload = collect_audit_payload(full_payload)
    compact_payload = compact_payload_for_frontend(full_payload)

    write_json(out_path, compact_payload, pretty=bool(args.pretty))
    write_json(audit_path, audit_payload, pretty=True)

    report = compact_payload["build_report"]
    audit_report = audit_payload.get("build_report") or {}
    print(f"OK: wrote compact rules {out_path}")
    print(f"OK: wrote audit report {audit_path}")
    print(
        "Counts: "
        f"classes={report['class_count']}, "
        f"races={report['race_count']}, "
        f"backgrounds={report['background_count']}, "
        f"feats={report['feat_count']}, "
        f"spells={report['spell_count']}, "
        f"grant_buckets={report['source_grant_buckets']}"
    )
    print(
        "Sizes: "
        f"compact={report.get('runtime_size_mb')} MB, "
        f"audit={round(audit_path.stat().st_size / 1024 / 1024, 2)} MB"
    )
    warnings = audit_report.get("warnings") or []
    if warnings:
        print(f"Warnings: {audit_report.get('warning_count', len(warnings))} total, showing first {min(len(warnings), 40)}:")
        for warning in warnings[:40]:
            print(f"  - {warning}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
