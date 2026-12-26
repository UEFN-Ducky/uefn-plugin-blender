/**
 * About the color a material will have, worn for the moment until its own shader and pictures are
 * ready. Blender's own answer for that is the light gray of an untouched material, which made whole
 * scenes white while they loaded.
 */
const UNKNOWN = [0.18, 0.18, 0.18];

/** ``shade(key)``: the average color of a picture that is here. */
export function plainColor(m, shade) {
  const nodes = m.graph?.nodes;
  if (!nodes || !m.graph.surface) return m.color;

  function of(input, deep) {
    if (!input || deep > 12) return null;
    if (!("n" in input)) return Array.isArray(input.v) ? input.v.slice(0, 3) : null;
    const { t, p, i } = nodes[input.n];
    if (t === "RGB") return p.value.slice(0, 3);
    if (t === "TEX_IMAGE") return shade(p.image) || null;
    if (t === "VALTORGB") return p.ramp[p.ramp.length >> 1].slice(1, 4);
    if (t === "VERTEX_COLOR" || t === "ATTRIBUTE") return null;
    const found = i.filter((x) => x.t === "RGBA" || x.t === "VECTOR").map((x) => of(x, deep + 1)).filter(Boolean);
    if (t.startsWith("MIX") && found.length > 1) return [0, 1, 2].map((c) => (found[0][c] + found[1][c]) / 2);
    return found[0] || null;
  }

  let top = nodes[m.graph.surface.n];
  for (let deep = 0; deep < 8 && /_SHADER$/.test(top.t); deep++) {
    const next = top.i.find((x) => x.t === "SHADER" && "n" in x && nodes[x.n].t !== "BSDF_TRANSPARENT") || top.i.find((x) => x.t === "SHADER" && "n" in x);
    if (!next) break;
    top = nodes[next.n];
  }
  return of(top.i.find((x) => x.k === "Base Color" || x.k === "Color"), 0) || UNKNOWN;
}
