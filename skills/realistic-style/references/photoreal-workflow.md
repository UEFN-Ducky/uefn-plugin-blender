---
description: "Photoreal scene or film from start to finish: reference pictures first, rough blocks, real motion, real scans, realism last, cheap checks before the long render, a picky self-review, what gives CG away, splitting the work over agents, cost control"
metadata:
  label: "Photoreal workflow (start here)"
---

# Photoreal workflow

For a scene, film or hero picture that should pass as filmed. The order matters more than any single setting: a change costs minutes while the scene is blocks and hours once it is scans, cloth and hair.

## The order

| # | Step | Done when | Load |
|---|---|---|---|
| 1 | **Pictures first.** Collect or make 3 to 8 pictures: place, light, camera, surface close-ups | every shot has a picture to compare with | `blender` → `reference_match` |
| 2 | **Brief with a yes/no list** (below) | each line can be checked on a render | |
| 3 | **Blocks.** Grey boxes at real size, final camera, rough timing | the camera and the story work in grey | `blender` → `blockout`, `scale_library` |
| 4 | **Real motion** on bodies, a little shake on the camera | the clay film shows no sliding feet, no jumping hands | `real-sources`, `camera-cinematography` → `handheld` |
| 5 | **Real surfaces.** Scans and photo textures replace the blocks nearest the camera first | no hero surface is one flat value | `real-sources`, `scan-cleanup` |
| 6 | **Realism last:** skin, cloth, light, fog, rain, then the lens | the review below finds nothing big | `skin-sss`, `cloth-sim`, `lighting`, `compositing` → `lens-look` |
| 7 | **Cheap checks,** then the long render | clay film and one picture per second are clean | `rendering` → `cheap-checks` |
| 8 | **Sound** on the exact frames | each step, door and breath sits on its frame | below |

Never start step 5 while the camera still changes. Keep a `.blend` per step, so a bad turn costs one step.

## The brief

Write down the goal and how it will be judged, and leave the way there open. Ten lines are enough:

- What the viewer sees and feels, in one sentence. Time of day, weather, place.
- Who films it: a phone in a hand, a dash camera, a cinema camera on a tripod. That decides lens, height, shake, noise and exposure.
- The reference pictures, one per shot, and what each is for (light, layout, material).
- 5 to 10 yes/no checks: "one light source per shot", "no straight clean edge within 2 m of the camera", "reads as night".
- Limits: length, size, hours, money, and what may not change.

**Build from a photo of the real thing, never from the word.** "A window" gives the average window. Find a photo of a real one, name its parts, sizes and wear, and build that one. When two references disagree, say so and choose.

## What gives CG away

Look for these first. They are in the order people notice them:

| Tell | Fix |
|---|---|
| Everything bright and evenly lit | One weak, motivated source per shot, and let parts go dark. `lighting` → `cinematic-light-rigs` |
| Everything clean, one roughness per object | Break up roughness, dust on top faces, wear on edges: `blender-materials` → `pbr-wear-layers` |
| Plastic skin | Scattering, a T-zone, pores, veins, short hairs: `skin-sss` |
| Perfectly straight lines up to the picture edge, no noise | `compositing` → `lens-look` |
| Camera that glides, or floats at no one's height | Eye or hand height, a person's speed, `handheld` |
| Razor-sharp edges, perfect right angles | Small bevels, nothing exactly level or parallel |
| Copies: the same plank, leaf or brick twice in view | Turn, scale and tint each instance, use at least 3 variants |
| Things resting on a surface without weight | Contact shadow, dirt where they meet, a real drop: `set-dressing` → `physics-drop` |
| Cloth like cardboard, or a leg through the blanket | Simulate it, collide with the body: `cloth-sim` → `pin-and-collide` |
| Wrong size somewhere | Print `ob.dimensions`, compare with `blender` → `scale_library` |

## Review like a stranger

After every step render, open the picture with `view_image`, and answer in writing:

1. Put it next to its reference. What are the **three** biggest differences?
2. Would someone who sees it for one second on a phone call it 3D? What gave it away?
3. Which lines of the yes/no list fail?

Fix the worst one, render again, compare with the picture before. Stop when the list passes or two rounds in a row change nothing you can see: at most 3 to 5 rounds per step. For the last review give a helper that can look at pictures only the render, the reference and the list, not your opinion of it.

Look at crops at full size too (hands, eyes, edges, contact points). A small picture hides what a big screen shows.

## Split the work

Worth it from about four parts that don't wait for each other (`blender` → `live_view`, "Several agents on one model"). One agent holds the brief, camera, scale, light and the final scene, and decides. The others own one thing each: set, hero object, character and motion, effects, sound. Everyone gets the same reference pictures, units, origin and frame rate in writing. Light and lens stay with one agent: two people lighting one shot never match.

## Time and money

- Blocks and clay are nearly free, so find all mistakes there.
- Time one final frame, multiply by the frames, and tell the person before the long render. More than a night on their PC: lower samples with denoise, a smaller size, or ask about rented cloud GPUs.
- Cloud GPUs, paid models and sounds cost money: ask once for a limit first. After a cloud render, check that every machine is off.
- Render to numbered pictures, never straight to a video: a crash then costs one frame, and a second machine can take half the range.

## Sound

Use real recordings (freesound.org CC0, the Sonniss GDC bundles) and read each licence. The scene knows when things happen: print the frame of each footfall, contact and door from the animation, and place sounds at `frame / fps`. Match the surface and the shoe; bare feet don't sound like shoes. Join pictures and sound with FFmpeg.

## Going into a game

A film may be heavy, a game may not. Take the same look through retopo, bakes and LODs (`asset-optimization`, `lod-pipeline`), then `blender` → `uefn_export` and the `leveldesign` → `photoreal` page for a UEFN island, or `unreal-engine` → `photoreal_game` for full Unreal.

---
In our own words, after Mr omi's published Blender film and Unreal game workflow (github.com/mromidev/opus-5.6-workflow, MIT) and Addy Osmani's "Getting the most out of Opus 5.6" (claude.dev).
