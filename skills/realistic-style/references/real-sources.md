---
description: "Where photoreal material comes from: Poly Haven download script (HDRI, textures, models, CC0), Sketchfab scans and credits, MetaHuman, body motion from text with Kimodo (memory, prompts, limits), real terrain heights, and a licence table"
metadata:
  label: "Real scans, textures and motion"
---

# Real scans, textures and motion

Scanned surfaces and recorded motion carry detail nobody models by hand. Use them nearest the camera, and plain geometry behind.

## Which source

| Need | Source | Licence and cost |
|---|---|---|
| Sky light, ground, wood, rock, plants, small props | **Poly Haven** | CC0, free, no account. Say that assets come from Poly Haven when a tool you ship uses the live API |
| Scanned rooms, rubble, facades, tree trunks, cars | **Sketchfab** | per model. CC BY: credit the author and link the model everywhere the result is shown. NC: not in anything that earns money. ND: no changes, so no cleanup either |
| A realistic person, hands | **MetaHuman** | under the Unreal Engine licence: read metahuman.com/license for the use at hand, and never share the character files |
| Body motion | **Kimodo** (below), Mixamo, `duckyanimation` | Kimodo code Apache-2.0, each model has its own licence |
| A real mountain or valley | the country's open height data (for example swisstopo) | read its terms, most want a credit |

Keep a `CREDITS.md` beside the `.blend` from the first download on: name, author, link, licence, what you changed. Logos and car names stay their makers' property even when the model is free.

## Poly Haven in a script

Plain Python, works inside a headless Blender script too. The API asks for a `User-Agent` that names your app or project; never put the person's name or mail in it.

```python
import hashlib, json, os, urllib.request

UA = {"User-Agent": "SceneBuilder/1.0 (Blender scene script)"}

def _get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
        return r.read()

def polyhaven(asset, folder, res="2k", kind="gltf"):
    """kind: gltf, hdri, or a map: Diffuse, Rough, nor_gl, nor_dx, arm, AO, Displacement. Returns the main file."""
    files = json.loads(_get(f"https://api.polyhaven.com/files/{asset}"))
    if kind == "hdri":
        entry = files["hdri"][res]["exr"]
    elif kind == "gltf":
        entry = files["gltf"][res]["gltf"]
    else:
        entry = next(files[kind][res][e] for e in ("png", "jpg", "exr") if e in files[kind][res])
    main = os.path.join(folder, asset, os.path.basename(entry["url"]))
    todo = {main: entry, **{os.path.join(folder, asset, rel): f for rel, f in entry.get("include", {}).items()}}
    for path, f in todo.items():
        if not os.path.realpath(path).startswith(os.path.realpath(folder) + os.sep):
            raise ValueError(path)
        if os.path.exists(path):
            continue
        data = _get(f["url"])
        if hashlib.md5(data).hexdigest() != f["md5"]:
            raise ValueError("bad download " + path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as out:
            out.write(data)
    return main

# Find names: every asset with its tags, real size in mm and attributes
assets = json.loads(_get("https://api.polyhaven.com/assets?type=textures"))   # or hdris, models
print([k for k, a in assets.items() if "mud" in a["tags"]][:10])
```

- `nor_gl` is for Blender, `nor_dx` for Unreal and UEFN. `arm` is AO, roughness and metal in one picture, ready as an ORM map.
- `dimensions` is the real size in millimetres: scale the UVs to it, or the gravel turns into boulders.
- Start with 1k or 2k. Take 4k and up only for what fills the picture.
- Wire the maps with `texture-workflow` → `texture-set-wiring`; import models with `blender` → `import_assets`.

## Sketchfab

Downloading needs the person's own Sketchfab account: ask them for the file, or for a token they made for this. Never use a tool that gets around the login or takes a model without a Download button. After the import: measure a known part, fix the scale, then `scan-cleanup`. Scan textures often have sunlight baked in; neutralise it before you light the scene.

## Body motion from text: Kimodo

NVIDIA's open model makes body motion from a sentence. `duckyanimation` → `production` can install and run it, so look there first.

- **Memory:** about 17 GB on the graphics card. With a smaller card set `TEXT_ENCODER_DEVICE=cpu`: a little slower, under 3 GB.
- **Prompt:** start with "A person…" and name one action, two at most: "A tired person walks slowly and stops". "A person walks." is too thin, a list of every limb is too much.
- **Length:** 10 seconds at most per prompt. Split longer scenes, and repeat what matters in each prompt ("…still carrying the box"), because the next prompt does not know the last one.
- **It knows** walking, gestures, everyday actions, handling objects, game combat, dance, and moods such as scared, drunk, hurt, old. Sports and rare actions come out badly.
- **Pin it** to your set with fewer than 20 constraint keys per type, or a path on the floor. Leave post-processing on: without it feet slide.
- Then retarget (`blender-animation` → `retarget-mocap`), fix hands by hand, and check the clay film. Body motion has no fingers or face worth showing in a close-up.

## Don't

- Don't ship raw scans to a game: retopo, bake, LODs (`scan-cleanup`).
- Don't mix scans of very different sharpness in one shot; soften the sharper or swap the weaker.
- Don't download anything without writing its licence down in the same minute.
