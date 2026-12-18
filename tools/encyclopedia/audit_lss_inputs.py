"""Read-only comparison of local encyclopedia snapshots and LSS rules."""
import json
import re
from pathlib import Path

DATA = Path(__file__).resolve().parents[2] / "frontend/static/data"


def read(name):
    return json.loads((DATA / (name + ".json")).read_text(encoding="utf-8"))


def audit():
    rules = read("lss_constructor_rules")
    report = {"coverage": {}, "unbalanced_requirements": [], "long_feat_rules": []}
    for group in ("classes", "races", "feats", "spells", "backgrounds"):
        records = read(group + "_bestiari_preview")["entries"]
        target = rules[group]
        missing = []
        for record in records:
            key = record["id"]
            if group == "classes" and key not in target:
                key = re.sub(r"^class-\d+-", "", key)
            if key not in target:
                missing.append(record["id"])
            if group != "feats":
                continue
            req = record["mechanics"].get("requirements") or record["feat_data"].get("requirements", [])
            lss = target.get(key, {}).get("requirements", [])
            if any(str(line).count("«") != str(line).count("»") for line in [*req, *lss]):
                report["unbalanced_requirements"].append(dict(
                    id=key, title=record["title"], source=record.get("source_url"),
                    preview=req, constructor=lss))
            if len(record["mechanics"].get("short_rules", [])) > 4:
                report["long_feat_rules"].append(key)
        report["coverage"][group] = dict(preview=len(records), constructor=len(target), missing=missing)
    monsters = read("bestiary_bestiari_preview")["entries"]
    report["monster_count"] = len(monsters)
    report["monster_fields_populated"] = {
        field: sum(bool(any((entry.get("statblock", {}).get(field) or {}).values())) for entry in monsters)
        for field in ("damage_resistances", "damage_immunities", "condition_immunities", "saving_throws")
    }
    return report


if __name__ == "__main__":
    print(json.dumps(audit(), ensure_ascii=False, indent=2))
