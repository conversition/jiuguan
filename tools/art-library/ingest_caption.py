"""Install the reviewed Caption A/B recipes. Pass the paipi_agent directory."""
from contextlib import closing
import hashlib
import json
from pathlib import Path
import re
import shutil
import sqlite3
import sys

# Pinned parent version prefixes from the two reviewed previews.
PARENTS = {
    "huanhu": "11149ac00c08222f",
    "whitechalk": "8ccc5f97dad630f1",
    "camellia": "9fab372b04471fa8",
    "liuguang": "dc5b20dcaefbb741",
    "bidens": "36b1d1cf79d21041",
    "gem": "4d0ce6325e45de06",
    "amber": "1299d2e55b2fd911",
    "coldgold": "8964aec509cb4a57",
    "silver": "76d6fe77be8d23e7",
    "aurora": "901da8938387ce8e",
}
# Original visible 1028pi versions (360–367). Two differ from the clean parents.
R18 = {key: PARENTS[key] for key in ("liuguang", "bidens", "gem", "amber", "coldgold", "silver")}
R18.update(whitechalk="0c1c361597237b86", camellia="52027fffada0966d")
REMOVE = re.compile(r"futa|penis|skinsuit|formidable|looking at viewer|cunnyfunky|ccxp|nsfw|anima[\\/]+18[\\/]+|411llust0j1s4n|fhf", re.I)


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


# Local Anima equivalents of the parent Krea palettes, shared by A and B.
PALETTES = {
    "huanhu": ("tokkyu 1_000001080", .64, "Ogipote Style", .32, "@t0kkyu, @ogipote", "vivid colors, dynamic lineart"),
    "whitechalk": ("anima油画湿润厚涂二次元", .58, "wlop-2_v1_epoch15", .45, "@wlop, @rella", "cool pastels, painterly brushwork"),
    "camellia": ("rella_anima", .62, "@si_wooupp-000060", .31, "@rella, @si_wooupp", "warm bloom, rose highlights"),
    "liuguang": ("MeIoN_V1_Anima", .62, "wlop-2_v1_epoch15", .36, "@meion, @wlop", "semi-realistic, iridescent shading"),
    "bidens": ("Ogipote Style", .36, "rella_anima", .48, "@ogipote, @rella", "soft pastel colors, diffuse lighting"),
    "gem": ("Ogipote Style", .73, "MeIoN_V1_Anima", .26, "@ogipote, @meion", "cel shading, crystalline highlights"),
    "amber": ("MeIoN_V1_Anima", .48, "rella_anima", .43, "@meion, @rella", "amber lighting, translucent colors"),
    "coldgold": ("tokkyu 1_000001080", .51, "yoneyamai_Anima1_lora_V42", .52, "@t0kkyu, @yoneyama_mai", "high contrast lineart, gold accents"),
    "silver": ("wlop-2_v1_epoch15", .54, "rella_anima", .38, "@wlop, @rella", "silver highlights, cool rim lighting"),
    "aurora": ("rella_anima", .33, "tokkyu 1_000001080", .18, "@rella, @t0kkyu", "airy watercolor, luminous gradients"),
}


def clean(stage, slug, key):
    # Leave sample graphs, seeds and batch rules on the parent only.
    result = {k: stage[k] for k in "model cfg denoise sampler scheduler steps artist_chain".split()}
    if slug not in ("huanhu", "whitechalk", "camellia"):
        result["artist_chain"] = (stage.get("artist_chain") or "").replace("nsfw", "").rstrip(", ")
    discard = {"1girl", "solo", "1woman", "mature female"}
    if slug == "liuguang":
        discard.update(["masterpiece", "best quality"])
    if key == "krea" and slug in ("gem", "silver"):
        discard.update(["MTP_style", "@si_wooupp"])
    words = (w.strip() for w in stage["style_trigger"].split(","))
    result["style_trigger"] = ", ".join(w for w in words if w not in discard and not REMOVE.search(w))
    stack = (l for l in stage["loras"] if not REMOVE.search(l["file"]))
    result["loras"] = [dict(l, slot=i) for i, l in enumerate(stack, 1)]
    result["lora_triggers"] = {l["file"]: stage["lora_triggers"].get(l["file"], "") for l in result["loras"]}
    if key == "anima":
        main, weight, accent, strength, chain, tags = PALETTES[slug]
        result.update(artist_chain=chain, style_trigger=tags, loras=[], lora_triggers={})
        for slot, (name, scale) in enumerate(((main, weight), (accent, strength)), 1):
            file = f"anima\\{name}.safetensors"
            result["loras"].append(dict(file=file, slot=slot, model=scale, clip=1, clip_encoded=True))
            # Both sidecars are merged at compilation by moss_runner.triggers.
            result["lora_triggers"][file] = ""
    if REMOVE.search(canonical(result)):
        raise ValueError(f"Unexpected term in {slug}/{key}")
    return result


def register(workflows, slug, sid, version, name, rating):
    for mode, label in (("A", "构图还原"), ("B", "美学增强")):
        wid = f"caption-moss-{slug}-{mode.lower()}"
        entry = dict(id=wid, rating=rating, name=f"{name} · {mode} {label}", route_mode=mode, prompt_mode="caption",
                     size="1152x640", moss_steps=20, moss_preset_pool=["A2", "B2"],
                     recipe=dict(id=sid, version=version), stages=["moss", "anima"],
                     preferred_anima=dict(denoise=.22))
        if mode == "B":
            entry.update(stages=["moss", "krea2", "anima"], preferred_krea=dict(denoise=.60),
                         preferred_anima=dict(denoise=.18))
        workflows[wid] = entry
        print(wid, name, rating, version[:10])


def install(root):
    database = (root / "style-gallery.sqlite3").resolve(strict=True)
    index = root / "workflow-library.json"
    backup = root / "backups/20261223"
    backup.mkdir(exist_ok=True, parents=True)
    if not (backup / index.name).exists():
        shutil.copy2(index, backup)
    db = sqlite3.connect(database)
    if not (backup / database.name).exists():
        with closing(sqlite3.connect(backup / database.name)) as target:
            db.backup(target)
    rows = json.loads(index.read_text("utf-8-sig"))
    workflows = {w["id"]: w for w in rows}
    if len(rows) != len(workflows):
        raise ValueError("Duplicate workflow IDs")
    parents = {}
    for slug, prefix in PARENTS.items():
        parent, = db.execute("SELECT id, version, route, name, rating, stages FROM recipes WHERE version LIKE ?",
                             (prefix + "%",)).fetchall()
        parents[slug] = parent
    generic = json.loads(parents["liuguang"][-1])["anima"]
    with db:
        for slug, (sid, version, route, name, _, raw) in parents.items():
            source = json.loads(raw)
            if slug == "aurora":
                source["anima"] = dict(generic, loras=[], lora_triggers={}, style_trigger="", artist_chain="")
            stages = {k: clean(source[k], slug, k) for k in ("krea", "anima")}
            derived = hashlib.sha256(canonical(dict(route=route, stages=stages)).encode()).hexdigest()
            db.execute("INSERT INTO recipes(id,version,route,stages,parent_id,parent_version,name,rating)"
                       " VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id,version) DO UPDATE SET "
                       "rating=excluded.rating, stages=excluded.stages, name=excluded.name "
                       "WHERE recipes.parent_version=excluded.parent_version",
                       (sid, derived, route, canonical(stages), sid, version, name, "sfw"))
            register(workflows, slug, sid, derived, name, "sfw")
        for slug, prefix in R18.items():
            (sid, version, name), = db.execute(
                "SELECT id,version,name FROM recipes WHERE route='1028pi' AND rating='nsfw' "
                "AND COALESCE(hidden,0)=0 AND COALESCE(reference_only,0)=0 AND version LIKE ?",
                (prefix + "%",)).fetchall()
            register(workflows, "r18-" + slug, sid, version, name + " (R18)", "nsfw")
    db.close()
    if rows != list(workflows.values()):
        tmp = backup / "workflows.tmp"
        tmp.write_text(json.dumps(list(workflows.values()), ensure_ascii=False, indent=2), "utf8")
        tmp.replace(index)


if __name__ == "__main__":
    install(Path(sys.argv[1]))
