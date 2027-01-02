---
description: "Make a render look filmed: lens distortion, colour fringes, vignette and film grain in the Blender 5 compositor (tested bpy for 5.2), with strengths for cinema, phone, dash camera and security camera"
metadata:
  label: "Lens look: distortion, grain, vignette"
---

# Lens look

A render has perfectly straight lines, no noise and the same brightness in every corner. No camera does. This is the last step and often the biggest single jump in realism. To try strengths without rendering the scene again, save the frames as EXR and put an Image node (`CompositorNodeImage`) in place of the Render Layers node.

Blender 5 keeps the compositor in a node group (`scene.compositing_node_group`), not in `scene.node_tree`, and its maths nodes are the shader ones.

```python
import bpy

def lens_look(distortion=0.03, dispersion=0.008, grain=0.06, vignette=0.25, grain_px=1.5):
    s = bpy.context.scene
    ng = bpy.data.node_groups.new("LensLook", "CompositorNodeTree")
    ng.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")
    N, L = ng.nodes.new, ng.links.new

    def math_node(op, a, b=None, c=None):
        n = N("ShaderNodeMath"); n.operation = op
        for i, v in enumerate((a, b, c)):
            if v is None: continue
            if isinstance(v, (int, float)): n.inputs[i].default_value = v
            else: L(v, n.inputs[i])
        return n.outputs["Value"]

    def scale(vec, k):
        n = N("ShaderNodeVectorMath"); n.operation = "SCALE"
        L(vec, n.inputs["Vector"]); L(k, n.inputs["Scale"])
        return n.outputs["Vector"]

    # lens: bent lines and colour fringes
    lens = N("CompositorNodeLensdist")
    lens.inputs["Distortion"].default_value = distortion
    lens.inputs["Dispersion"].default_value = dispersion
    lens.inputs["Fit"].default_value = True            # crops in, so no black corners
    L(N("CompositorNodeRLayers").outputs["Image"], lens.inputs["Image"])
    img = lens.outputs["Image"]

    # vignette: darker towards the corners
    co = N("CompositorNodeImageCoordinates"); L(img, co.inputs["Image"])
    off = N("ShaderNodeVectorMath"); off.operation = "SUBTRACT"
    L(co.outputs["Normalized"], off.inputs[0]); off.inputs[1].default_value = (0.5, 0.5, 0.0)
    dist = N("ShaderNodeVectorMath"); dist.operation = "LENGTH"; L(off.outputs["Vector"], dist.inputs[0])
    ramp = N("ShaderNodeMapRange"); ramp.interpolation_type = "SMOOTHSTEP"
    L(dist.outputs["Value"], ramp.inputs["Value"])
    ramp.inputs["From Min"].default_value = 0.3; ramp.inputs["From Max"].default_value = 0.75
    img = scale(img, math_node("MULTIPLY_ADD", ramp.outputs["Result"], -vignette, 1.0))

    # grain: new on every frame
    cell = N("ShaderNodeVectorMath"); cell.operation = "SNAP"
    L(co.outputs["Pixel"], cell.inputs[0]); cell.inputs[1].default_value = (grain_px,) * 3
    noise = N("ShaderNodeTexWhiteNoise"); noise.noise_dimensions = "4D"
    L(cell.outputs["Vector"], noise.inputs["Vector"])
    L(N("CompositorNodeSceneTime").outputs["Frame"], noise.inputs["W"])
    centred = math_node("SUBTRACT", noise.outputs["Value"], 0.5)
    img = scale(img, math_node("MULTIPLY_ADD", centred, 2 * grain, 1.0))

    L(img, N("NodeGroupOutput").inputs["Image"])
    s.compositing_node_group = ng
    s.render.use_compositing = True
    return ng

lens_look()
```

The picture comes out without transparency. Call it once per scene; for a second try remove the old group first.

## Strengths

Starting points by eye, not measurements. Judge them on a full-size picture.

| Camera | distortion | dispersion | grain | vignette |
|---|---|---|---|---|
| Cinema lens | 0.01 | 0.003 | 0.03 | 0.15 |
| Phone, day | 0.02 | 0.005 | 0.03 | 0.1 |
| Phone, night | 0.03 | 0.008 | 0.10 | 0.25 |
| Dash or action camera | 0.08 | 0.01 | 0.05 | 0.3 |
| Security camera | 0.12 | 0.01 | 0.12 | 0.35 |

- **Positive distortion bulges** like a wide lens (barrel). Negative pinches: rarely what you want.
- `Fit` zooms in to hide the bent edge, clearly so from 0.1 on. Frame the shot a little wider, and check that nothing important sits at the edge.
- The first try is nearly always too strong. Set what looks right, then halve it. If a viewer notices the effect, it is too much.
- Grain here follows brightness, so black stays clean. A night phone picture also needs life in the dark: lift the blacks a touch before the grain.
- Order: exposure and grade (`grade-presets`), glare, then lens, vignette, grain. Denoise before, never after, or the grain is gone.
- Motion blur (`scene.render.use_motion_blur`, shutter 0.5) belongs to the same look: a sharp fast hand looks like a game.

For VHS, CRT and found footage go further with `analog-found-footage-horror` → `vhs-comp`.
