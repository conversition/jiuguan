"""Private one-job bridge to the locally installed paipi_agent. Only the Node server calls this."""
import base64
import hashlib
import inspect
import os
from contextlib import closing
from functools import lru_cache
from http.client import HTTPConnection
from io import BytesIO
import json
from pathlib import Path, PureWindowsPath
import re
import secrets
import stat as file_stat
import sqlite3
import sys
import unicodedata
import xml.etree.ElementTree as ET


ROOT = Path.cwd()
AGENT = ROOT / "user/default/paipi_agent"
COLORS = ("#608ab7", "#db8251", "#9b80be", "#58ad90", "#cc698f", "#ccd357", "#55bad4", "#e7b15b")
PHASE = "environment"
# Native compilation starts a separate Python interpreter without -B.
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


def send(event, ack=True):
    print(json.dumps(event, ensure_ascii=True, separators=(",", ":")), flush=True, file=sys.__stdout__)
    if ack and sys.stdin.readline() != "ok\n":
        raise RuntimeError("record not persisted")


def require(condition):
    if not condition:
        raise ValueError("invalid local configuration")


@lru_cache(maxsize=3)
def resolve_style(style_id, version, route=None, rating=None, stages_hash=None):
    # The external CLI's gallery lookup migrates a DB and enumerates examples. Bind only the
    # chosen recipe (and the original stage fallback, if needed) without writing to that DB.
    database = AGENT / "style-gallery.sqlite3"
    require(database.resolve() == database)
    with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
        rated = any(col[1] == "rating" for col in db.execute("PRAGMA table_info(recipes)"))
        query = (f"SELECT route, stages, name, {'rating' if rated else 'NULL'} FROM recipes r WHERE id=? AND version=? "
                 "AND COALESCE(hidden,0)=0 AND COALESCE(reference_only,0)=0")
        args = (style_id, version)
        if stages_hash:
            query += (" AND route=? AND rating=? AND EXISTS (SELECT 1 FROM verdicts v "
                      "WHERE v.id=r.id AND v.version=r.version AND v.verdict IN ('up','approve'))")
            args += (route, rating)
        row = db.execute(query, args).fetchone()
    require(row and row[0] in ("0822", "1028pi"))
    if stages_hash:
        require(hashlib.sha256(row[1].encode()).hexdigest() == stages_hash)
    template = AGENT / (row[0] + ".api.json")
    require(template.resolve() == template)
    return {"id": style_id, "version": version, "route": row[0], "stages": json.loads(row[1]), "name": row[2], "rating": row[3]}


def triggers(name):
    # The original missing_lora_triggers handles normalization and deduplication. Supply BOTH
    # sidecars to it, and verify each weight by file metadata only.
    from style_loras import _read_trigger_text
    rel = PureWindowsPath(name)
    require(not rel.anchor and ":" not in name and ".." not in rel.parts and rel.suffix.lower() == ".safetensors")
    model = ROOT.joinpath("models", "loras", *rel.parts)
    require(model.resolve() == model and model.is_file())
    tags = []
    for path in (Path(str(model) + ".txt"), model.with_suffix(".txt")):
        require(path.resolve() == path)
        if path.exists():
            require(path.is_file() and path.stat().st_size <= 65536)
            tags.append(_read_trigger_text(path))
    return ", ".join(tags)


def terms(text):
    return (s.strip() for s in re.split(r"[,，\r\n]", text) if s.strip())


def term_key(term):
    tag = unicodedata.normalize("NFKC", term).lower().replace(r"\(", "(").replace(r"\)", ")")
    tag = re.sub(r"^\((.*?)(?::[+-]?[\d.]+)?\)$", r"\1", tag)
    return re.sub(r"[_\s-]+", " ", tag).strip()


@lru_cache(maxsize=1)
def style_patterns():
    # Same vocabulary as art-style-policy.ts. Runtime builds copy imported JSON.
    root = Path(__file__).resolve().parents[2]
    rules = Path("apps/server/art-style-terms.json")
    path = root / rules if (root / rules).exists() else root / "dist-runtime" / rules
    data = json.loads(path.read_text(encoding="utf-8"))
    return {key: re.compile("|".join(values)) for key, values in data.items()}


def style_copy(style, policy):
    """Only edit recipe prefixes. Paipi appends required sidecars to this copy."""
    mode = policy.get("mode", "clean")
    keep = {term_key(t) for row in policy.get("preservedTerms", []) for t in terms(row)} if mode == "custom" else set()
    omit = {term_key(t) for row in policy.get("excludedTerms", []) for t in terms(row)} if mode == "custom" else set()
    rules = style_patterns()

    def allowed(key):
        if mode == "original" or key in keep:
            return True
        if key in omit or rules["composition"].search(key):
            return False
        return rules["artist"].search(key) or (" " not in key and not rules["identity"].search(key))

    stages = dict(style["stages"])
    for stage in ("krea", "anima"):
        raw = stages.get(stage)
        if not raw:
            continue
        prefix = raw.get("style_trigger", raw.get("trigger", ""))
        clean = ", ".join(term for term in terms(prefix) if allowed(term_key(term)))
        active = [row for row in raw.get("loras", []) if row.get("model") or row.get("clip")]
        stages[stage] = dict(raw, style_trigger=clean, loras=active)
        if "trigger" in raw:
            stages[stage]["trigger"] = clean
    return dict(style, stages=stages)


def dedupe_node(graph, node_id, authored):
    # Preserve the full user body (including tap / nature prompt wrappers)
    # even if its first line already contains the compiled group style.
    node = graph[node_id]["inputs"]
    field = "base_prompt" if "base_prompt" in node else "text"
    text = node[field]
    require(text.endswith(authored))
    present = {term_key(term) for term in terms(authored)}
    prefix = []
    for term in terms(text.removesuffix(authored)):
        key = term_key(term)
        if key not in present:
            prefix.append(term)
            present.add(key)
    node[field] = ", ".join([*prefix, authored])


def adult_loras(style):
    return [item for item in style["stages"].get("moss", {}).get("loras", [])
            if PureWindowsPath(item["file"]).is_relative_to(r"moss\r18")]


def adult_caption(style):
    return style.get("rating") == "nsfw" or bool(adult_loras(style))


def bind_recipe(ref, m, style_loras, policy=None, *, caption=False):
    """Only the local compiler and modules run. Imported data cannot select an
    executable, change a template location or supply a ComfyUI node graph."""
    def selected(style):
        if ref.get("rating") == "nsfw":
            style["rating"] = "nsfw"
        if caption and adult_caption(style):
            return style
        return style_copy(style, policy or {})

    portable = ref.get('portable')
    if not portable:
        def local(*args, **kwargs):
            style = resolve_style(*args, **kwargs)
            return selected(style)

        m.resolve_style = local
        style_loras.lora_triggers = triggers
        return
    require(ref['route'] in ('0822', '1028pi'))
    template = AGENT / (ref['route'] + '.api.json')
    require(template.resolve(strict=True) == template and template.is_file())
    archived_terms = {}
    for item in portable['triggers']:
        file = str(PureWindowsPath(item['file'])).casefold()
        archived_terms[file] = item['words']

    def resolved(style_id, version, *args, **kwargs):
        require((style_id, version) == (ref['id'], ref['version']))
        source = dict(id=style_id, version=version, route=ref['route'], name=ref['name'], stages=portable['stages'])
        return selected(source)

    def merged(name):
        # Always consult both local sidecars too. Preserve the archive when
        # one device has lost a sidecar, with deterministic case folding.
        archived = archived_terms.get(str(PureWindowsPath(name)).casefold(), '')
        values = {}
        for term in terms(archived + ', ' + triggers(name)):
            values.setdefault(term_key(term), term)
        return ', '.join(values.values())

    m.resolve_style = resolved
    style_loras.lora_triggers = merged


# Normalized silhouettes. Heads are separate so that the neck, tilt and contact
# points can move without stretching a single full-length figure over a crop.
POSES = {
    "standing": ((50, 12, 23, 12), "M40 21H60L62 25Q94 26 96 32L100 60H87L77 40L79 64L75 100H55L50 68L45 100H25L21 64L23 40L13 60H0L4 32Q6 26 38 25Z"),
    "seated": ((32, 14, 21, 14), "M24 23H44L58 34L63 52L96 58L100 67L89 96H97V100H70L73 71H62L49 95H58V100H30L40 72Q0 74 6 54L9 34Z"),
    "leaning": ((74, 14, 22, 14), "M66 21L88 26L100 74H86L71 40L50 58L73 100H51L30 69L18 100H0L7 56L17 43Z"),
    "bust": ((50, 27, 30, 27), "M39 48H61L65 57Q92 60 98 73L100 100H0L2 73Q8 60 35 57Z"),
    "closeup": ((50, 45, 49, 45), "M29 75H71L75 91L100 98V100H0V98L25 91Z"),
    "interaction": ((31, 18, 21, 18), "M19 31H42L59 42L70 61L96 55L100 63L64 74L52 60L58 100H2L0 52Z"),
}


def infer_pose(text, fallback=None):
    for pattern, pose in ((r"seated|sitting|sits", "seated"), (r"leaning|leans|bent over", "leaning"),
                          (r"close[ -]?up", "closeup"), (r"bust|upper body|waist[ -]up", "bust"),
                          (r"handing|exchanging|passing", "interaction"), (r"standing|stands", "standing")):
        if re.search(rf"\b(?:{pattern})\b", text, re.I):
            return pose
    return fallback


def draw_object(layer, text):
    single = len(text.split()) <= 10 and not re.search(r"[,;]|\b(?:and|with|room|table|window|person|desk)\b", text, re.I)
    if single and re.search("metronome", text, re.I):
        ET.SubElement(layer, "path", d="M37 0H63L100 100H0Z")
        ET.SubElement(layer, "path", d="M46 86L68 12L73 13L54 86Z",
                      **{"data-depth": str(min(255, int(layer.get("data-depth")) + 14)), "fill": "#fbe5bc"})
    elif single and re.search(r"\b(?:lamp|halo|orb)\b", text, re.I):
        ET.SubElement(layer, "ellipse", cx="50", cy="50", rx="50", ry="50")
    else:
        ET.SubElement(layer, "rect", width="100", height="100", rx="6")


def caption_geometry(request):
    # Geometry only. No inferred box is ever sent to the Layout compiler.
    text = request["moss"]
    pose = request.get("pose") or infer_pose(text)
    if pose == "object" or (not pose and re.search(r"\b(?:still life|metronome|no humans)\b", text, re.I)):
        layers = []
        if re.search("lamp|halo", text, re.I):
            layers.append(dict(label="object", caption="halo", bbox=[560, 100, 870, 440]))
        if re.search("metronome", text, re.I):
            layers.extend([dict(label="object", caption="support", bbox=[0, 915, 1000, 1000]),
                           dict(label="object", caption="metronome", bbox=[160, 290, 480, 920])])
        elif not layers and not re.search("empty|landscape|sky", text, re.I):
            layers.append(dict(label="object", caption=text, bbox=[260, 330, 740, 860]))
        return layers
    if pose in POSES:
        crop = {"closeup": [120, 0, 880, 1000], "bust": [150, 80, 850, 1000],
                "seated": [180, 180, 820, 960], "leaning": [180, 120, 820, 960]}
        return [dict(label="character", caption="", pose=pose, bbox=crop.get(pose, [300, 70, 700, 960]))]
    return []


def composition(job, request, settings):
    """Back-to-front native SVG layers. No model text is ever parsed or included as markup."""
    width, height = canvas_size(request["recipe"])
    svg = ET.Element("svg", xmlns="http://www.w3.org/2000/svg", width=str(width), height=str(height),
                     viewBox=f"0 0 {width} {height}")
    ET.SubElement(svg, "rect", {"width": str(width), "height": str(height), "fill": "#dae5ef",
                               "data-region": "#dae5ef", "data-depth": "16"})
    require(isinstance(request["boxes"], list) and len(request["boxes"]) <= len(COLORS))
    require(request.get("pose") in (None, "object", *POSES))
    layers = request["boxes"] or caption_geometry(request)
    # Explicit depth wins over the role default. Old layouts keep their
    # authored order and exactly the same grayscale values as before.
    depth_by_role = {"background": 56, "secondary": 144, "primary": 224}
    def depth(entry):
        index, box = entry
        return box.get("depth", depth_by_role.get(box.get("role"), 50 + round((index + 1) * 185 / len(layers))))

    items = []
    for i, box in sorted(enumerate(layers), key=depth):
        require(box["label"] in ("object", "character") and len(box["bbox"]) == 4)
        require(all(type(v) is int and 0 <= v <= 1000 for v in box["bbox"]))
        left, top, right, bottom = box["bbox"]
        require(right - left >= 4 and bottom - top >= 4)
        x0, y0, x1, y1 = (round(v * side / 1000) for v, side in zip(box["bbox"], (width, height) * 2))
        w, h = x1 - x0, y1 - y0
        require(0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height)
        if request["boxes"]:
            items.append(dict(label=box["label"], caption=box["caption"], bbox=[x0, y0, x1, y1]))
        layer = ET.SubElement(svg, "g", {"data-region": COLORS[i], "fill": COLORS[i],
                              "data-depth": str(depth((i, box))),
                              "transform": f"translate({x0} {y0}) scale({w/100} {h/100})"})
        if box["label"] == "character":
            pose = box.get("pose") or request.get("pose")
            # An object-focused shot may still have a figure in the background.
            if pose in (None, "standing", "object"):
                pose = infer_pose(box["caption"], "standing")
            require(pose in POSES)
            layer.set("data-pose", pose)
            if pose == "interaction" and x0 + x1 > width:
                layer.set("transform", layer.get("transform") + " translate(100 0) scale(-1 1)")
            (cx, cy, rx, ry), path = POSES[pose]
            ET.SubElement(layer, "ellipse", cx=str(cx), cy=str(cy), rx=str(rx), ry=str(ry))
            ET.SubElement(layer, "path", d=path)
            if request["boxes"]:
                settings["moss_character_boxes"].append({"caption": box["caption"], "bbox": [y0, x0, y1, x1]})
        else:
            layer.set("data-pose", "object")
            draw_object(layer, box["caption"])
            if request["boxes"]:
                settings["moss_object_boxes"].append({"caption": box["caption"], "region": COLORS[i]})
    if items:
        # Native region recovery loses occluded and subpixel object edges and
        # sorts characters first. Preserve the authored back-to-front layout.
        settings["moss_layout"] = dict(width=width, height=height, bbox_format="xyxy",
                                       bbox_coord_space="abs", summary=dict(caption=settings["moss_positive"]),
                                       items=items)
    path = job / "composition.svg"
    ET.ElementTree(svg).write(path, encoding="utf-8")
    return path


MOSS_QUALITY = re.compile(r"(?:masterpiece|(?:best|high|highest|top|amazing) quality|very aesthetic|"
                          r"(?:ultra|highly) ?detailed|absurdres|award winning|8k|4k)", re.I)


def quality_tag(term):
    # Match complete tags only. Model IDs may contain e.g. "4k" or "masterpiece".
    tag = re.sub(r"[-_\s]+", " ", term.strip())
    weighted = re.fullmatch(r"\(([^():]+)(?::[+-]?\d*\.?\d+)?\)", tag)
    return MOSS_QUALITY.fullmatch((weighted[1] if weighted else tag).strip()) is not None


def compile_layout(m, job, size, settings):
    draft = m.layout_draft(job, size, settings)
    width, height = size
    if (draft.get("width"), draft.get("height"), draft.get("bbox_coord_space"),
            draft.get("bbox_format")) != (width, height, "abs", "xyxy"):
        raise ValueError("MOSS layout must use abs/xyxy pixels at the rendered SVG size")
    items = draft["items"]
    require(isinstance(items, list))
    require(len(items) == len(settings["moss_character_boxes"]) + len(settings["moss_object_boxes"]))
    for item in items:
        x0, y0, x1, y1 = item["bbox"]
        require(0 <= x0 < x1 <= width and 0 <= y0 < y1 <= height)
    settings["moss_layout"] = draft
    # The native compiler writes caption.json for empty items or layout.json otherwise,
    # resolving active LoRA sidecars and converting pixel xyxy to centered yxyx once.
    # The stock MOSS timestep LoRA's sidecar contains only quality tags. Keep the
    # weights and compatible triggers, without changing Krea2/Anima trigger handling.
    import style_loras
    original = style_loras.lora_triggers

    def moss_triggers(name):
        return ", ".join(term for term in terms(original(name)) if not quality_tag(term))

    style_loras.lora_triggers = moss_triggers
    try:
        positive = m.compile_moss_prompt(job, size, draft, settings["moss_loras"])
    finally:
        style_loras.lora_triggers = original
    require(isinstance(positive, str) and positive.strip())
    return positive


def check_anima(graph, tags):
    # Verify the final text slot independently of the recipe prefix and artist chain.
    node = graph["90"]["inputs"]
    text = node.get("base_prompt", node.get("text"))
    require(isinstance(text, str) and tags.strip())
    require(text.count("<tap prompt>") == text.count("</tap prompt>") == 1)
    dedupe_node(graph, "90", "<tap prompt>\n" + tags + "\n</tap prompt>")


def canvas_size(recipe):
    size = [recipe["width"], recipe["height"]]
    require(all(type(v) is int and 256 <= v <= 2048 and v % 16 == 0 for v in size))
    require(size[0] * size[1] <= 2097152)
    return size


def verify_canvas(graph, size, sampler, latent, kind):
    require(graph[sampler]["inputs"]["latent_image"] == [latent, 0])
    require(graph[latent]["class_type"] == kind)
    params = graph[latent]["inputs"]
    require(canvas_size(params) == size and params["batch_size"] == 1)


def requested_seed(request):
    return request["seed"] if "seed" in request else secrets.randbits(32)


def caption_graph(m, job, size, settings):
    def node(kind, **inputs):
        return dict(class_type=kind, inputs=inputs)

    stack = [
        ("moss_context_detaile_tweaker_20261018_rank2", .6),
        ("moss_anima_pure_text_slider_rank16", .4),
        ("moss v2光影-梦幻柔光", .2),
        ("Moss-nai5-油画湿润厚涂二次元其三", .2),
    ]
    stack += ([("LzzyHale_moss_test_c1-st10000_fixed", .9)] if settings["mossPreset"] == "A2"
              else [("Lzzyv1.2_c1-st10000_fixed", .75), ("114514", .45)])
    graph = {
        "100": node("UNETLoader", unet_name="moss_image_sft_int8_convrot.safetensors", weight_dtype="default"),
        "101": node("CLIPLoader", clip_name="qwen3.5_9b_int8_convrot.safetensors", type="moss_image", device="default"),
        "102": node("VAELoader", vae_name="flux2-vae.safetensors"),
    }
    model = ["100", 0]
    caption = settings["moss_positive"].strip()
    if settings.get("pi_adult"):
        caption = m.pi_adult_prompt(caption)
    seen = {term_key(word) for word in terms(caption)}
    import style_loras
    settings["moss_loras"] = [dict(file=f"moss\\{name}.safetensors", model=weight)
                              for name, weight in stack] + settings["moss_loras"]
    for index, item in enumerate(settings["moss_loras"], 200):
        file, strength = item["file"], item["model"]
        for word in terms(style_loras.lora_triggers(file)):
            if term_key(word) not in seen:
                caption += ", " + word
                seen.add(term_key(word))
        graph[str(index)] = node("LoraLoaderModelOnly", model=model, lora_name=file, strength_model=strength)
        model = [str(index), 0]
    for word in ("@painterly cine", "@softglow_anime"):
        if term_key(word) not in seen:
            caption += ", " + word
    settings["moss_positive"] = caption
    graph.update({
        "114": node("ModelSamplingAuraFlow", model=model, shift=5., sampling="flow"),
        "13": node("SkipLayerGuidanceDiTSimple", model=["114", 0], double_layers="", single_layers="22",
                   start_percent=0., end_percent=1.),
        "4": node("CLIPTextEncode", clip=["101", 0], text=caption),
        "5": node("CLIPTextEncode", clip=["101", 0], text=settings["moss_negative"]),
        "6": node("EmptyFlux2LatentImage", width=size[0], height=size[1], batch_size=1),
        "16": node("KSampler", model=["13", 0], positive=["4", 0], negative=["5", 0], cfg=3.5,
                   sampler_name="euler", scheduler="sgm_uniform", latent_image=["6", 0],
                   seed=settings["mossSeed"], steps=settings["mossSteps"], denoise=1.),
        "17": node("VAEDecode", samples=["16", 0], vae=["102", 0]),
        "85": node("SaveImage", images=["17", 0], filename_prefix=m.output_name(job / "MOSS-1")),
    })
    return graph


def prepare(m, job, request):
    """Compile all native graphs without submitting. Only run() binds prior PNG receipts."""
    global PHASE
    PHASE = "protocol"
    caption = request.get("promptMode") == "caption"
    inspect.signature(m.apply_moss_controls).bind({}, art_direction="", control_end=None, no_photo_bg=False)
    if not caption:
        for helper in ("compile_moss_prompt", "layout_draft", "moss_graph"):
            if not callable(getattr(m, helper, None)):
                raise ValueError(f"Missing native MOSS helper: {helper}")
        inspect.signature(m.layout_draft).bind(job, [], {})
        inspect.signature(m.compile_moss_prompt).bind(job, [], {}, [])
        inspect.signature(m.moss_graph).bind(job, [], {}, 1.0, "")
    recipe = request["recipe"]
    expected_size = canvas_size(recipe)
    settings = {"moss_positive": request["moss"], "krea_positive": request["positive"],
                "moss_negative": request.get("mossNegative", ""), "krea_negative": request["negative"],
                "moss_character_boxes": [], "moss_object_boxes": [],
                "style": {key: recipe[key] for key in ("id", "version", "name")},
                **{key + "_seed": requested_seed(request) for key in ("moss", "krea", "anima")}}
    PHASE = "layout"
    if "animaNegative" in request:
        settings["anima_negative"] = request["animaNegative"]
    settings = m.apply_moss_controls(settings, art_direction=request.get("artDirection", ""),
                                     control_end=request.get("controlEnd"), no_photo_bg=request.get("noPhotoBg", False))
    require(isinstance(settings, dict) and isinstance(settings.get("moss_loras"), list))
    size = expected_size
    settings["size"] = size
    graphs = []
    if caption:
        prior = request.get("mossBase", {})
        preset = request.get("mossPreset", "random")
        if preset == "random":
            preset = prior.get("mossPreset") or secrets.choice(["A2", "B2"])
        route = request.get("mossRoute", "A" if recipe.get("stages") == ["moss", "anima"] else "B")
        steps = request.get("mossSteps", prior.get("mossSteps", 20))
        require(route in ("A", "B") and steps in (20, 50) and preset in ("A2", "B2"))
        k = request.get("kreaDenoise", .60)
        a = request.get("animaDenoise", .22 if route == "A" else .18)
        require(.05 <= k <= .95 and .05 <= a <= .95)
        settings["moss_seed"] = request.get("mossSeed", prior.get("mossSeed", settings["moss_seed"]))
        request["resolved"] = dict(mossRoute=route, mossSteps=steps, mossPreset=preset,
                                   mossSeed=settings["moss_seed"], animaDenoise=a)
        if route == "B":
            request["resolved"]["kreaDenoise"] = k
        settings.update(request["resolved"])
        style = m.resolve_style(recipe["id"], recipe["version"])
        settings["moss_loras"] = adult_loras(style)
        if adult_caption(style):
            settings["pi_adult"] = True
    else:
        route, k, a = "B", recipe["krea"], recipe["anima"]
    if caption and "mossBase" not in request and "base" not in request:
        graph = caption_graph(m, job, size, settings)
        graphs.append(("moss", "MOSS-1", graph, None, "4", "5", "16", "85"))
    elif 'mossBase' not in request and 'base' not in request:
        require(list(m.render_svg(composition(job, request, settings), job)) == size)
        positive = compile_layout(m, job, size, settings)
        graph = m.moss_graph(job, size, settings, 1.0, positive)
        verify_canvas(graph, size, "11", "10", "EmptyFlux2LatentImage")
        graphs.append(("moss", "MOSS-1", graph, None, "5", "6", "11", "13"))
    PHASE = "recipe"
    k_name, a_name = f"Krea2-{k:.2f}", f"Anima-{a:.2f}-from-Krea2-{k:.2f}"
    # Compile requested stages up front, resolving LoRAs before the first GPU call. Only source PNG
    # references are late-bound, exclusively to a validated receipt inside this new job.
    if route == "A":
        require("base" not in request)
        a_name = f"Anima-{a:.2f}-from-MOSS"
    elif "base" not in request:
        graphs.append(("krea2", k_name, m.krea_graph(job, job / "pending.png", settings, k), "29", "27", "28", "31", "33"))
        dedupe_node(graphs[-1][2], "27", request["positive"])
    graphs += [
        ("anima", a_name, m.anima_graph(job, job / "pending.png", settings, request["anima"], a, a_name),
         "94", "90", "93", "96", "98"),
    ]
    check_anima(graphs[-1][2], request["anima"])
    m.write_json(job / "settings.json", settings)
    if "--dry-run" not in sys.argv and "--prepare" not in sys.argv:
        (job / "Anima-提示词.txt").write_text(request["anima"], encoding="utf-8")
    return size, graphs


def run(m, job, size, descriptor, previous, port, monitor_client=None, options=None):
    global PHASE
    stage, name, graph, source, positive, negative, sampler, output = descriptor
    if source:
        graph[source] = m.load_output(previous, "上一阶段 PNG")
    pos, params = graph[positive]["inputs"], graph[sampler]["inputs"]
    details = {"stage": stage, "positive": pos.get("base_prompt", pos.get("text")),
               "negative": graph[negative]["inputs"]["text"], "seed": params["seed"], "denoise": params["denoise"]}
    details.update(options or {})
    if pos.get("artist_chain"):
        details["artistChain"] = pos["artist_chain"]
    send({**details, "status": "prepared"})
    PHASE = "submit"
    url = f"http://127.0.0.1:{port}"

    def http(target, path, payload=None):
        global PHASE
        # The native runner owns graph/receipt persistence and history/queue checks. Pin
        # traffic to the configured loopback port, without environment proxies or redirects.
        require(target == url)
        if payload is None:
            pid = details["promptId"]
            require(path in (f"/history/{pid}", "/queue"))
        else:
            require(path == "/prompt" and payload == {"prompt": graph} and "promptId" not in details)
            if monitor_client:
                require(re.fullmatch(r"[a-f0-9-]{36}", monitor_client))
                payload = {**payload, "client_id": monitor_client}
        with closing(HTTPConnection("127.0.0.1", port, timeout=45)) as client:
            client.request("POST" if payload else "GET", path, json.dumps(payload).encode() if payload else None,
                           {"Content-Type": "application/json"})
            reply = client.getresponse()
            require(reply.status == 200)
            raw = reply.read(8 * 1024 * 1024 + 1)
            require(len(raw) <= 8 * 1024 * 1024)
            result = json.loads(raw)
        if payload:
            require(re.fullmatch(r"[\w-]{1,128}", result["prompt_id"], flags=re.ASCII))
            details["promptId"] = result["prompt_id"]
            PHASE = "render"
            send({**details, "status": "queued"})
        elif path.startswith("/history/") and result.get(pid, {}).get("status", {}).get("status_str") == "success":
            images = result[pid]["outputs"][output]["images"]
            require(len(images) == 1 and images[0].get("type") == "output")
            image = images[0]
            require(image["subfolder"].replace("\\", "/") == m.output_name(job))
            require(re.fullmatch(r"[\w.-]+\.png", image["filename"]) and image["filename"].startswith(name + "_"))
            path = job / image["filename"]
            require(path.resolve() == path and path.stat().st_nlink == 1)
        return result

    m.http = http
    m.run_stage(job, name, graph, output, url)
    image = m.saved_png(job, name, size)
    require(image.parent == job)
    send({**details, "status": "done"})
    return image


def checked_png(image, size):
    from PIL import Image
    require(image.resolve(strict=True) == image and not image.is_symlink() and image.is_file())
    before = image.lstat()
    with image.open('rb') as stream:
        stat = os.fstat(stream.fileno())
        require(file_stat.S_ISREG(stat.st_mode) and os.path.samestat(before, stat))
        require(stat.st_nlink == 1 and stat.st_size <= 64 * 1024**2)
        data = stream.read(stat.st_size + 1)
        require(len(data) == stat.st_size and image.resolve(strict=True) == image and os.path.samestat(stat, image.lstat()))
    with Image.open(BytesIO(data), formats=['PNG']) as original:
        require(original.format == 'PNG' and list(original.size) == size)
        original.verify()
    with Image.open(BytesIO(data), formats=['PNG']) as original:
        require(not getattr(original, 'is_animated', False))
        original.load()
    return data


def pair(m, job, request):
    global PHASE
    from PIL import Image
    from art_trials import draft

    PHASE = 'recipe'
    ref = request['recipe']
    size = canvas_size(ref)
    style = m.resolve_style(ref['id'], ref['version'], ref['route'], ref['rating'], ref.get('hash'))
    krea = style['stages']['krea']
    anima = style['stages'].get('anima')
    base = request.get('base')
    port = request['port']
    tags = request['anima']
    if base:
        PHASE = 'base'
        require(anima and re.fullmatch('jiuguan-[a-f0-9]{32}', base['job']))
        require(size == canvas_size(base))
        seed = base['seed']
        imported = request.get('portableBase')
        if imported:
            path = Path(imported['path'])
            expected_hash = imported['sha256']
            require(path.name == base['sha256'] + '-' + expected_hash + '.png')
            png = checked_png(path, size)
            require(hashlib.sha256(png).hexdigest() == expected_hash)
            image = job / 'Krea2_portable.png'
            with image.open('xb') as f:
                f.write(png)
        else:
            origin = m.JOBS / base['job']
            require(origin.resolve(strict=True) == origin and origin.is_dir())
            candidates = list(origin.glob('Krea2_*.png'))
            require(len(candidates) == 1)
            image = candidates[0]
            require(re.fullmatch(r'Krea2_[\w.-]+\.png', image.name))
            expected_hash = base['sha256']
    else:
        seed = requested_seed(request)
        prefix = krea.get('style_trigger', '').strip(' ,')
        text = '<nature prompt>\n' + request['positive'] + '\n</nature prompt>'
        settings = dict(prompt=prefix + ', ' + text if prefix else text, size=size,
                        krea_negative=request['negative'], presets={'a': krea['loras']})
        graph = draft(job, settings, 'a', seed, 'Krea2')
        dedupe_node(graph, "27", text)
        verify_canvas(graph, canvas_size(ref), '31', '30', 'EmptyLatentImage')
        graph['20']['inputs']['ckpt_name'] = krea['model']
        graph['31']['inputs'].update(steps=krea['steps'], cfg=krea['cfg'], sampler_name=krea['sampler'],
                                     scheduler=krea['scheduler'], denoise=krea.get('denoise', 1))
        image = run(m, job, size, ('krea2', 'Krea2', graph, None, '27', '28', '31', '33'), None, port, request.get('monitorClient'))
        if not anima:
            return image
        PHASE = 'base'
        png = checked_png(image, size)
        expected_hash = hashlib.sha256(png).hexdigest()
        receipt = dict(job=job.name, seed=seed, width=size[0], height=size[1], sha256=expected_hash)
        event = dict(base=receipt)
        if request.get('vision'):
            try:
                with Image.open(BytesIO(png)) as original:
                    preview = original.convert('RGB')
                    preview.info.clear()
                    preview.thumbnail((640, 640))
                    data = BytesIO()
                    preview.save(data, 'JPEG', quality=86)
                    event['preview'] = base64.b64encode(data.getvalue()).decode('ascii')
            except (OSError, ValueError):
                pass
        del png
        send(event, ack=False)
        tags = json.loads(sys.stdin.readline())['anima']
    # The file may have been removed or replaced during the vision round trip.
    require(hashlib.sha256(checked_png(image, size)).hexdigest() == expected_hash)
    PHASE = 'recipe'
    level = max(.18, min(.36, request['denoise']))
    settings = dict(krea_seed=seed, anima_negative=request.get('animaNegative', ''))
    if 'seed' in request:
        settings['anima_seed'] = request['seed']
    graph = m.anima_graph(job, image, settings, tags, level, 'Anima', recipe_style=style)
    check_anima(graph, tags)
    return run(m, job, size, ('anima', 'Anima', graph, '94', '90', '93', '96', '98'), image, port, request.get('monitorClient'))


def retained_png(m, job, receipt, size, prefix):
    require(isinstance(receipt, dict) and re.fullmatch("jiuguan-[a-f0-9]{32}", receipt["job"]))
    require(canvas_size(receipt) == size and re.fullmatch("[a-f0-9]{64}", receipt["sha256"]))
    origin = m.JOBS / receipt["job"]
    require(origin.resolve(strict=True) == origin and not origin.is_symlink() and origin.is_dir())
    image, = origin.glob(prefix + "_*.png")
    require(re.fullmatch(re.escape(prefix) + r"_[\w.-]+\.png", image.name))
    data = checked_png(image, size)
    require(hashlib.sha256(data).hexdigest() == receipt["sha256"])
    target = job / "retained.png"
    with target.open("xb") as output:
        output.write(data)
    return target


def pipeline(m, job, request):
    global PHASE
    PHASE = "mossBase"
    require(not ("base" in request and "mossBase" in request))
    require(type(request["geometryVersion"]) is int and 0 <= request["geometryVersion"] < 2**53)
    require(request.get("pose") in (None, "object", *POSES))
    size, graphs = prepare(m, job, request)
    PHASE = "mossBase"
    geometry = {key: request.get(key) for key in ("boxes", "pose", "moss", "geometryVersion")}
    geometry["canvas"] = size
    layout_hash = hashlib.sha256(json.dumps(geometry, sort_keys=True, separators=(",", ":"),
                                            ensure_ascii=False).encode()).hexdigest()
    require(request.get("layoutHash", layout_hash) == layout_hash)
    if "base" in request:
        PHASE = "base"
        image = retained_png(m, job, request["base"], size, f"Krea2-{request.get('kreaDenoise', request['recipe']['krea']):.2f}")
        return run(m, job, size, graphs[-1], image, request["port"], request.get("monitorClient"), request.get("resolved"))
    if "mossBase" in request:
        receipt = request["mossBase"]
        require(receipt["layoutHash"] == layout_hash and type(receipt["geometryVersion"]) is int
                and receipt["geometryVersion"] == request["geometryVersion"])
        image = retained_png(m, job, receipt, size, "MOSS-1")
    else:
        image = run(m, job, size, graphs[0], None, request["port"], request.get("monitorClient"), request.get("resolved"))
        PHASE = "mossBase"
        require(image.parent == job and re.fullmatch(r"MOSS-1_[\w.-]+\.png", image.name))
        digest = hashlib.sha256(checked_png(image, size)).hexdigest()
        send(dict(mossBase=dict(job=job.name, sha256=digest, width=size[0], height=size[1],
                                layoutHash=layout_hash, geometryVersion=request["geometryVersion"], **request.get("resolved", {}))))
        require(hashlib.sha256(checked_png(image, size)).hexdigest() == digest)
    if request.get("resolved", {}).get("mossRoute") == "A":
        return run(m, job, size, graphs[-1], image, request["port"], request.get("monitorClient"), request.get("resolved"))
    krea, anima = graphs[-2:]
    image = run(m, job, size, krea, image, request["port"], request.get("monitorClient"), request.get("resolved"))
    PHASE = "base"
    require(image.parent == job and image.name.startswith(krea[1] + "_"))
    digest = hashlib.sha256(checked_png(image, size)).hexdigest()
    send(dict(base=dict(job=job.name, sha256=digest, width=size[0], height=size[1],
                        seed=krea[2]["31"]["inputs"]["seed"])))
    require(hashlib.sha256(checked_png(image, size)).hexdigest() == digest)
    return run(m, job, size, anima, image, request["port"], request.get("monitorClient"), request.get("resolved"))


def main():
    global PHASE
    sys.stdout = sys.stderr  # isolate native CLI diagnostics from the JSON protocol
    request = json.loads(sys.stdin.readline())
    sys.path.insert(0, str(AGENT))
    import moss_krea as m
    import style_loras
    from PIL import Image

    canvas_size(request['recipe'])
    bind_recipe(request['recipe'], m, style_loras, request.get('stylePolicy'), caption=request.get('promptMode') == 'caption')
    if "--dry-run" in sys.argv or "--prepare" in sys.argv:
        job = m.JOBS / "jiuguan-dry-run"
        m.write_json = lambda path, value: None
        size, graphs = prepare(m, job, request)
        send(dict(size=size, stages=[g[0] for g in graphs], **request.get("resolved", {})), ack=False)
        return
    require(m.JOBS == ROOT / "output/PaipiAgent/MOSS-Krea2" and m.JOBS.resolve() == m.JOBS)
    job = m.JOBS / ("jiuguan-" + secrets.token_hex(16))
    job.mkdir(parents=True)
    if request.get('pair'):
        image = pair(m, job, request)
    else:
        image = pipeline(m, job, request)
    PHASE = "image"
    data = BytesIO()
    with Image.open(image) as original:
        preview = original.convert("RGB")
        preview.info.clear()
        preview.thumbnail((1536, 1536))
        preview.save(data, "WEBP", quality=94)
    send({"webp": base64.b64encode(data.getvalue()).decode("ascii")}, ack=False)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        send({"error": PHASE}, ack=False)
        sys.exit(1)
