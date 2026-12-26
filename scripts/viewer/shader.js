/**
 * Turns a Blender material into a three.js one: its node graph (assets/startup/uefn_ducky_live.py)
 * becomes GLSL that fills in every input of three's physical material per pixel. Fixed numbers are
 * uniforms, so materials with the same nodes share one compiled program.
 */
import * as THREE from "three";
import { lampUniforms } from "./lamps.js";
import { LIB } from "./nodes.glsl.js";

const TYPE = { VALUE: "float", INT: "float", BOOLEAN: "float", RGBA: "vec3", VECTOR: "vec3", ROTATION: "vec3", SHADER: "Sh" };
const WRAPS = { REPEAT: THREE.RepeatWrapping, MIRROR: THREE.MirroredRepeatWrapping };

/** The name of a mesh layer in shaders and geometries. */
export const layerName = (kind, name) => `l_${kind}_${[...name].map((c) => c.codePointAt(0).toString(36)).join("_")}`;

const MATH = {
  ADD: "a+b", SUBTRACT: "a-b", MULTIPLY: "a*b", DIVIDE: "sdiv(a,b)", MULTIPLY_ADD: "a*b+c", POWER: "spow(a,b)",
  LOGARITHM: "(a>0.0&&b>0.0?sdiv(log(a),log(b)):0.0)", SQRT: "sqrt(max(a,0.0))", INVERSE_SQRT: "(a>0.0?inversesqrt(a):0.0)",
  ABSOLUTE: "abs(a)", EXPONENT: "exp(a)", MINIMUM: "min(a,b)", MAXIMUM: "max(a,b)", LESS_THAN: "float(a<b)",
  GREATER_THAN: "float(a>b)", SIGN: "sign(a)", COMPARE: "float(abs(a-b)<=max(c,1e-5))", SMOOTH_MIN: "smin(a,b,c)",
  SMOOTH_MAX: "-smin(-a,-b,c)", ROUND: "floor(a+0.5)", FLOOR: "floor(a)", CEIL: "ceil(a)", TRUNC: "trunc(a)", FRACT: "fract(a)",
  MODULO: "fmod_(a,b)", FLOORED_MODULO: "(b!=0.0?a-floor(a/b)*b:0.0)", WRAP: "wrap_(a,b,c)", SNAP: "floor(sdiv(a,b))*b",
  PINGPONG: "ping(a,b)", SINE: "sin(a)", COSINE: "cos(a)", TANGENT: "tan(a)", ARCSINE: "asin(clamp(a,-1.0,1.0))",
  ARCCOSINE: "acos(clamp(a,-1.0,1.0))", ARCTANGENT: "atan(a)", ARCTAN2: "atan(a,b)", SINH: "sinh(a)", COSH: "cosh(a)",
  TANH: "tanh(a)", RADIANS: "radians(a)", DEGREES: "degrees(a)",
};
const VECTOR_MATH = {
  ADD: "a+b", SUBTRACT: "a-b", MULTIPLY: "a*b", DIVIDE: "sdiv(a,b)", MULTIPLY_ADD: "a*b+c", CROSS_PRODUCT: "cross(a,b)",
  PROJECT: "(dot(b,b)!=0.0?b*dot(a,b)/dot(b,b):vec3(0.0))", REFLECT: "reflect(a,normalize(b))", REFRACT: "refract(a,normalize(b),s)",
  FACEFORWARD: "faceforward(a,b,c)", SCALE: "a*s", NORMALIZE: "(dot(a,a)>0.0?normalize(a):vec3(0.0))", ABSOLUTE: "abs(a)",
  POWER: "vec3(spow(a.x,b.x),spow(a.y,b.y),spow(a.z,b.z))", SIGN: "sign(a)", MINIMUM: "min(a,b)", MAXIMUM: "max(a,b)",
  FLOOR: "floor(a)", CEIL: "ceil(a)", FRACTION: "fract(a)", MODULO: "vec3(fmod_(a.x,b.x),fmod_(a.y,b.y),fmod_(a.z,b.z))",
  WRAP: "vec3(wrap_(a.x,b.x,c.x),wrap_(a.y,b.y,c.y),wrap_(a.z,b.z,c.z))", SNAP: "floor(sdiv(a,b))*b", SINE: "sin(a)", COSINE: "cos(a)", TANGENT: "tan(a)",
};
const VECTOR_VALUE = { DOT_PRODUCT: "dot(a,b)", LENGTH: "length(a)", DISTANCE: "distance(a,b)" };

export function compile(graph, texture) {
  const uniforms = {}, layers = new Set(), code = [], uses = new Set(), unknown = new Set();
  const used = new Set(); // "3.Color": the outputs somebody reads
  const see = (ref) => { if (ref && "n" in ref) used.add(`${ref.n}.${ref.s}`); };
  graph.nodes.forEach((n) => n.i.forEach(see));
  see(graph.surface);

  const uniform = (type, value) => {
    const name = `k${Object.keys(uniforms).length}`;
    uniforms[name] = { type, value };
    return name;
  };
  const convert = (expr, from, to) => {
    const a = TYPE[from] || "float", b = TYPE[to] || to;
    if (a === b) return expr;
    if (a === "float") return `vec3(${expr})`;
    if (b === "float") return from === "RGBA" ? `bw(${expr})` : `avg(${expr})`;
    return expr;
  };
  const constant = (v, from, to) => {
    const type = TYPE[to] || to;
    let x = Array.isArray(v) ? v.slice(0, 3) : v;
    if (type === "float" && Array.isArray(x)) x = from === "RGBA" ? 0.2126 * x[0] + 0.7152 * x[1] + 0.0722 * x[2] : (x[0] + x[1] + x[2]) / 3;
    if (type === "vec3") x = new THREE.Vector3(...(Array.isArray(x) ? x : [x, x, x]));
    return uniform(type, x);
  };
  const layer = (kind, name) => {
    layers.add(layerName(kind, name));
    return `v${layerName(kind, name)}`;
  };

  graph.nodes.forEach((node, id) => {
    const p = node.p, inputs = node.i;
    const wants = (out) => used.has(`${id}.${out}`);
    /** An input by name or place, in the type asked for; ``bare`` when nothing is connected or set. */
    const get = (which, type, bare) => {
      const at = typeof which === "number" ? inputs[which] : inputs.find((i) => i.k === which || (which === "Fac" && i.k === "Factor"));
      if (at && "n" in at) return convert(`n${at.n}_${word(at.s)}`, at.t, type);
      if (at && at.v !== null && at.v !== undefined) return constant(at.v, at.t, type);
      return bare ?? (type === "float" ? "0.0" : type === "vec3" ? "vec3(0.0)" : "sh_new(N)");
    };
    /** True unless the input is a fixed 0. */
    const has = (name) => {
      const at = inputs.find((i) => i.k === name);
      return Boolean(at) && ("n" in at || (Array.isArray(at.v) ? at.v.slice(0, 3).some(Boolean) : Boolean(at.v)));
    };
    const linked = (name) => inputs.some((i) => i.k === name && "n" in i);
    const out = (name, type, expr) => { if (wants(name)) code.push(`${type} n${id}_${word(name)} = ${expr};`); };
    const say = (line) => code.push(line);
    const n = `n${id}`;
    const fac = (expr) => { out("Fac", "float", expr); out("Factor", "float", expr); };
    const spot = () => get("Vector", "vec3", layer("gen", ""));
    const normal = (name = "Normal") => (linked(name) ? get(name, "vec3") : "N");

    const make = {
      // --------------------------------------------------------------- surfaces
      BSDF_PRINCIPLED() {
        say(`Sh ${n}_BSDF = sh_new(N);`);
        const set = (field, expr) => say(`${n}_BSDF.${field} = ${expr};`);
        set("color", get("Base Color", "vec3"));
        set("metal", `clamp(${get("Metallic", "float")}, 0.0, 1.0)`);
        set("rough", `clamp(${get("Roughness", "float")}, 0.0, 1.0)`);
        set("ior", `max(${get("IOR", "float", "1.5")}, 1.0)`);
        set("spec", `${get("Specular IOR Level", "float", "0.5")} * 2.0`);
        set("specTint", get("Specular Tint", "vec3", "vec3(1.0)"));
        set("alpha", `clamp(${get("Alpha", "float", "1.0")}, 0.0, 1.0)`);
        set("w", `${n}_BSDF.alpha`);
        set("N", normal());
        if (has("Coat Weight")) {
          uses.add("coat");
          set("coat", `clamp(${get("Coat Weight", "float")}, 0.0, 1.0)`);
          set("coatRough", `clamp(${get("Coat Roughness", "float")}, 0.0, 1.0)`);
          set("coatIor", `max(${get("Coat IOR", "float", "1.5")}, 1.0)`);
          set("coatTint", get("Coat Tint", "vec3", "vec3(1.0)"));
          set("coatN", normal("Coat Normal"));
        }
        if (has("Transmission Weight")) {
          uses.add("glass");
          set("trans", `clamp(${get("Transmission Weight", "float")}, 0.0, 1.0)`);
        }
        if (has("Sheen Weight")) {
          uses.add("sheen");
          set("sheen", `${get("Sheen Weight", "float")} * ${get("Sheen Tint", "vec3", "vec3(1.0)")}`);
          set("sheenRough", get("Sheen Roughness", "float", "0.5"));
        }
        // Anisotropy and thin film: Blender's preview leaves them out too, only Cycles draws them.
        if (has("Emission Strength")) set("emit", `${get("Emission Color", "vec3", "vec3(1.0)")} * ${get("Emission Strength", "float")} * ${n}_BSDF.alpha`);
      },
      BSDF_DIFFUSE() { closure({ color: get("Color", "vec3"), N: normal() }); },
      BSDF_GLOSSY() { closure({ color: get("Color", "vec3"), rough: get("Roughness", "float"), metal: "1.0", N: normal() }); },
      BSDF_METALLIC() { closure({ color: get("Base Color", "vec3", "vec3(0.6)"), rough: get("Roughness", "float"), metal: "1.0", N: normal() }); },
      BSDF_GLASS() {
        uses.add("glass");
        closure({ color: get("Color", "vec3"), rough: get("Roughness", "float"), ior: `max(${get("IOR", "float", "1.5")}, 1.0)`, spec: "1.0", trans: "1.0", N: normal() });
      },
      BSDF_TRANSPARENT() {
        // Tinted glass: how dark the tint is, is how much it covers.
        say(`Sh ${n}_BSDF = sh_new(N); ${n}_BSDF.alpha = 1.0 - clamp(bw(${get("Color", "vec3", "vec3(1.0)")}), 0.0, 1.0);`);
      },
      EMISSION() { say(`Sh ${n}_Emission = sh_new(N); ${n}_Emission.emit = ${get("Color", "vec3", "vec3(1.0)")} * ${get("Strength", "float", "1.0")};`); },
      BACKGROUND() { say(`Sh ${n}_Background = sh_new(N); ${n}_Background.emit = ${get("Color", "vec3", "vec3(0.8)")} * ${get("Strength", "float", "1.0")};`); },
      HOLDOUT() { say(`Sh ${n}_Holdout = sh_new(N);`); },
      MIX_SHADER() { out("Shader", "Sh", `sh_mix(${get(1, "Sh")}, ${get(2, "Sh")}, ${get(0, "float", "0.5")})`); },
      ADD_SHADER() { out("Shader", "Sh", `sh_add(${get(0, "Sh")}, ${get(1, "Sh")})`); },

      // --------------------------------------------------------------- numbers
      VALUE() { out("Value", "float", uniform("float", p.value)); },
      RGB() { out("Color", "vec3", constant(p.value, "RGBA", "vec3")); },
      MATH() {
        const f = MATH[p.operation];
        if (!f) return fallback();
        say(`float ${n}_Value; { float a = ${get(0, "float")}, b = ${get(1, "float")}, c = ${get(2, "float")}; ${n}_Value = ${f}; }`);
        if (p.use_clamp) say(`${n}_Value = clamp(${n}_Value, 0.0, 1.0);`);
      },
      VECT_MATH() {
        const f = VECTOR_MATH[p.operation], g = VECTOR_VALUE[p.operation];
        if (!f && !g) return fallback();
        const vectors = inputs.filter((i) => i.t !== "VALUE").map((i) => inputs.indexOf(i));
        const [a, b, c] = [0, 1, 2].map((k) => (k in vectors ? get(vectors[k], "vec3") : "vec3(0.0)"));
        say(`${f ? "vec3" : "float"} ${n}_${f ? "Vector" : "Value"}; { vec3 a = ${a}, b = ${b}, c = ${c}; float s = ${get("Scale", "float", get("IOR", "float"))}; ${n}_${f ? "Vector" : "Value"} = ${f || g}; }`);
      },
      MAP_RANGE() {
        const vector = p.data_type === "FLOAT_VECTOR", type = vector ? "vec3" : "float", name = vector ? "Vector" : "Result";
        const [v, a, b, c, d, steps] = ["Value", "From Min", "From Max", "To Min", "To Max", "Steps"].map((k) => get(k === "Value" && vector ? "Vector" : k, type));
        say(`${type} ${n}_${name}; { ${type} t = sdiv(${v} - ${a}, ${b} - ${a});`);
        if (p.interpolation_type === "STEPPED") say(`t = sdiv(floor(t * (${steps} + 1.0)), ${steps});`);
        if (p.interpolation_type === "SMOOTHSTEP") say("t = clamp(t, 0.0, 1.0); t = t * t * (3.0 - 2.0 * t);");
        if (p.interpolation_type === "SMOOTHERSTEP") say("t = clamp(t, 0.0, 1.0); t = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);");
        say(`${type} lo = ${c}, hi = ${d}; ${n}_${name} = lo + t * (hi - lo);`);
        if (p.clamp && !p.interpolation_type.startsWith("SMOOTH")) say(`${n}_${name} = clamp(${n}_${name}, min(lo, hi), max(lo, hi));`);
        say("}");
      },
      CLAMP() {
        const [v, a, b] = ["Value", "Min", "Max"].map((k) => get(k, "float"));
        out("Result", "float", p.clamp_type === "RANGE" ? `clamp(${v}, min(${a}, ${b}), max(${a}, ${b}))` : `min(max(${v}, ${a}), ${b})`);
      },
      MIX() {
        const color = p.data_type === "RGBA", type = p.data_type === "FLOAT" ? "float" : "vec3";
        let f = get(0, p.data_type === "VECTOR" && p.factor_mode === "NON_UNIFORM" ? "vec3" : "float");
        if (p.clamp_factor) f = `clamp(${f}, 0.0, 1.0)`;
        const a = get("A", type), b = get("B", type);
        const mixed = color ? `blend_${blend()}(${a}, ${b}, ${f})` : `mix(${a}, ${b}, ${f})`;
        out("Result", type, color && p.clamp_result ? `clamp(${mixed}, 0.0, 1.0)` : mixed);
      },
      MIX_RGB() {
        const mixed = `blend_${blend()}(${get(1, "vec3")}, ${get(2, "vec3")}, clamp(${get(0, "float")}, 0.0, 1.0))`;
        out("Color", "vec3", p.use_clamp ? `clamp(${mixed}, 0.0, 1.0)` : mixed);
      },
      VALTORGB() {
        const stops = p.ramp, at = (i) => Math.min(Math.max(i, 0), stops.length - 1);
        const rgb = (s) => constant(s.slice(1, 4), "RGBA", "vec3"), alpha = (s) => uniform("float", s[4]);
        say(`vec4 ${n}_ramp = vec4(${rgb(stops[0])}, ${alpha(stops[0])}); { float t = ${get(0, "float", "0.5")}, u;`);
        for (let i = 1; i < stops.length; i++) {
          const low = uniform("float", stops[i - 1][0]), high = uniform("float", stops[i][0]);
          const s = p.ramp_mode === "CONSTANT" ? `float(t >= ${high})` : `clamp((t - ${low}) / max(${high} - ${low}, 1e-6), 0.0, 1.0)`;
          const eased = p.ramp_mode === "EASE" ? "u * u * (3.0 - 2.0 * u)" : "u";
          say(`u = ${s}; ${n}_ramp = mix(${n}_ramp, vec4(${rgb(stops[at(i)])}, ${alpha(stops[at(i)])}), ${eased});`);
        }
        say("}");
        out("Color", "vec3", `${n}_ramp.rgb`);
        out("Alpha", "float", `${n}_ramp.a`);
      },
      CURVE_RGB() { curves("Color", "vec3", 3); },
      CURVE_VEC() { curves("Vector", "vec3", -1); },
      CURVE_FLOAT() { curves("Value", "float", -1); },
      SEPXYZ() { parts("Vector", "XYZ"); },
      SEPRGB() { parts("Image", "RGB"); },
      COMBXYZ() { out("Vector", "vec3", `vec3(${["X", "Y", "Z"].map((k) => get(k, "float")).join(", ")})`); },
      COMBRGB() { out("Image", "vec3", `vec3(${["R", "G", "B"].map((k) => get(k, "float")).join(", ")})`); },
      SEPARATE_COLOR() {
        const c = get(0, "vec3");
        say(`vec3 ${n}_c = ${p.mode === "RGB" ? c : `rgb2${p.mode.toLowerCase()}(${c})`};`);
        [["Red", "Hue"], ["Green", "Saturation"], ["Blue", "Value", "Lightness"]].forEach((names, i) => names.forEach((name) => out(name, "float", `${n}_c[${i}]`)));
      },
      COMBINE_COLOR() {
        const c = `vec3(${[0, 1, 2].map((i) => get(i, "float")).join(", ")})`;
        out("Color", "vec3", p.mode === "RGB" ? c : `${p.mode.toLowerCase()}2rgb(${c})`);
      },
      INVERT() { const c = get("Color", "vec3"); out("Color", "vec3", `mix(${c}, 1.0 - ${c}, ${get("Fac", "float", "1.0")})`); },
      GAMMA() { out("Color", "vec3", `pow(max(${get("Color", "vec3")}, 0.0), vec3(${get("Gamma", "float", "1.0")}))`); },
      BRIGHTCONTRAST() {
        const c = get("Contrast", "float");
        out("Color", "vec3", `max((1.0 + ${c}) * ${get("Color", "vec3")} + ${get("Bright", "float", get("Brightness", "float"))} - ${c} * 0.5, 0.0)`);
      },
      HUE_SAT() {
        const c = get("Color", "vec3");
        say(`vec3 ${n}_h = rgb2hsv(${c}); ${n}_h = vec3(fract(${n}_h.x + ${get("Hue", "float", "0.5")} + 0.5), clamp(${n}_h.y * ${get("Saturation", "float", "1.0")}, 0.0, 1.0), ${n}_h.z * ${get("Value", "float", "1.0")});`);
        out("Color", "vec3", `max(mix(${c}, hsv2rgb(${n}_h), ${get("Fac", "float", "1.0")}), 0.0)`);
      },
      RGBTOBW() { out("Val", "float", get("Color", "float")); },
      BLACKBODY() { out("Color", "vec3", `blackbody(${get("Temperature", "float", "1500.0")})`); },

      // -------------------------------------------------------------- positions
      UVMAP() { out("UV", "vec3", `vec3(${layer("uv", p.uv_map)}.xy, 0.0)`); },
      TEX_COORD() {
        if (wants("UV")) out("UV", "vec3", `vec3(${layer("uv", "")}.xy, 0.0)`);
        if (wants("Generated")) out("Generated", "vec3", layer("gen", ""));
        out("Object", "vec3", "vObj");
        out("Normal", "vec3", "normalize(vObjN)");
        out("Camera", "vec3", "vec3(-vViewPosition.xy, vViewPosition.z)");
        out("Window", "vec3", "vec3(gl_FragCoord.xy / screen, 0.0)");
        out("Reflection", "vec3", "reflect(-I, N)");
      },
      ATTRIBUTE() { attribute(p.attribute_name); },
      VERTEX_COLOR() { attribute(p.layer_name); },
      NEW_GEOMETRY() {
        out("Position", "vec3", "P");
        for (const name of ["Normal", "True Normal"]) out(name, "vec3", name === "Normal" ? "N" : "normalize(cross(dFdx(P), dFdy(P)))");
        out("Incoming", "vec3", "I");
        out("Tangent", "vec3", "normalize(cross(vec3(0.0, 0.0, 1.0), N) + 1e-8)");
        out("Backfacing", "float", "gl_FrontFacing ? 0.0 : 1.0");
        out("Parametric", "vec3", "vec3(0.0)");
        out("Pointiness", "float", "0.5");
        out("Random Per Island", "float", "0.5");
      },
      OBJECT_INFO() {
        out("Location", "vec3", "vLoc");
        out("Color", "vec3", "vec3(1.0)");
        out("Alpha", "float", "1.0");
        for (const name of ["Object Index", "Material Index"]) out(name, "float", "0.0");
        out("Random", "float", "hash3f(vLoc)");
      },
      CAMERA() {
        out("View Vector", "vec3", "normalize(vec3(-vViewPosition.xy, vViewPosition.z))");
        out("View Z Depth", "float", "abs(vViewPosition.z)");
        out("View Distance", "float", "length(vViewPosition)");
      },
      LIGHT_PATH() {
        out("Is Camera Ray", "float", "float(cameraRay > 0.5)");
        out("Ray Length", "float", "1.0");
        for (const o of used) if (o.startsWith(`${id}.`) && !/Is Camera Ray|Ray Length/.test(o)) out(o.slice(`${id}.`.length), "float", "0.0");
      },
      MAPPING() {
        const v = get("Vector", "vec3"), s = get("Scale", "vec3", "vec3(1.0)"), r = get("Rotation", "vec3"), l = get("Location", "vec3");
        out("Vector", "vec3", {
          POINT: `rotE(${v} * ${s}, ${r}) + ${l}`, TEXTURE: `sdiv(rotEi(${v} - ${l}, ${r}), ${s})`,
          VECTOR: `rotE(${v} * ${s}, ${r})`, NORMAL: `normalize(rotE(sdiv(${v}, ${s}), ${r}))`,
        }[p.vector_type]);
      },
      VECTOR_ROTATE() {
        const v = get("Vector", "vec3"), c = get("Center", "vec3"), turn = `${get("Angle", "float")} * ${p.invert ? "-1.0" : "1.0"}`;
        const axis = { X_AXIS: "vec3(1.0, 0.0, 0.0)", Y_AXIS: "vec3(0.0, 1.0, 0.0)", Z_AXIS: "vec3(0.0, 0.0, 1.0)" }[p.rotation_type] || get("Axis", "vec3", "vec3(0.0, 0.0, 1.0)");
        out("Vector", "vec3", p.rotation_type === "EULER_XYZ" ? `${p.invert ? "rotEi" : "rotE"}(${v} - ${c}, ${get("Rotation", "vec3")}) + ${c}` : `rotA(${v} - ${c}, ${axis}, ${turn}) + ${c}`);
      },

      // --------------------------------------------------------------- normals
      NORMAL_MAP() {
        const c = get("Color", "vec3", "vec3(0.5, 0.5, 1.0)"), s = get("Strength", "float", "1.0");
        if (p.space === "TANGENT") out("Normal", "vec3", `tangent_normal(${c}, ${s}, ${layer("uv", p.uv_map)}.xy, P, N)`);
        else {
          const v = p.space.startsWith("BLENDER") ? `((${c} * 2.0 - 1.0) * vec3(1.0, -1.0, -1.0))` : `(${c} * 2.0 - 1.0)`;
          out("Normal", "vec3", `normalize(mix(N, normalize(${p.space.endsWith("OBJECT") ? `toWorld(${v})` : v}), max(${s}, 0.0)))`);
        }
      },
      BUMP() {
        const from = normal();
        out("Normal", "vec3", `bump(${get("Height", "float")}, ${get("Strength", "float", "1.0")}, ${p.invert ? "-1.0 * " : ""}${get("Distance", "float", "1.0")}, P, ${from})`);
      },
      NORMAL() {
        out("Normal", "vec3", get("Normal", "vec3", "N"));
        out("Dot", "float", "1.0");
      },
      FRESNEL() {
        const ior = `max(${get("IOR", "float", "1.5")}, 1e-5)`;
        fac(`fresnel(dot(I, ${normal()}), gl_FrontFacing ? ${ior} : 1.0 / ${ior})`);
      },
      LAYER_WEIGHT() {
        const b = get("Blend", "float", "0.5");
        out("Fresnel", "float", `fresnel(dot(I, ${normal()}), gl_FrontFacing ? 1.0 / max(1.0 - ${b}, 1e-5) : max(1.0 - ${b}, 1e-5))`);
        say(`float ${n}_f = abs(dot(I, ${normal()})), ${n}_b = clamp(${b}, 0.0, 0.99999);`);
        out("Facing", "float", `1.0 - pow(${n}_f, ${n}_b < 0.5 ? 2.0 * ${n}_b : 0.5 / (1.0 - ${n}_b))`);
      },

      // -------------------------------------------------------------- textures
      TEX_IMAGE() {
        const map = p.image && texture(p.image, WRAPS[p.extension] || THREE.ClampToEdgeWrapping, p.interpolation === "Closest");
        if (!map) { // Blender's pink for a picture that is gone
          out("Color", "vec3", "vec3(1.0, 0.0, 1.0)");
          return out("Alpha", "float", "1.0");
        }
        const t = uniform("sampler2D", map), v = get("Vector", "vec3", `vec3(${layer("uv", "")}.xy, 0.0)`);
        if (p.projection === "BOX") {
          say(`vec4 ${n}_t; { vec3 v = ${v}, w = pow(abs(normalize(vObjN)), vec3(1.0 / max(${(p.projection_blend || 0).toFixed(4)}, 0.02))); w /= w.x + w.y + w.z;`);
          say(`${n}_t = texture2D(${t}, v.yz) * w.x + texture2D(${t}, v.xz) * w.y + texture2D(${t}, v.yx) * w.z; }`);
        } else say(`vec4 ${n}_t = texture2D(${t}, ${v}.xy);`);
        if (p.extension === "CLIP") say(`{ vec2 u = ${v}.xy; if (u != clamp(u, 0.0, 1.0)) ${n}_t = vec4(0.0); }`);
        out("Color", "vec3", `${n}_t.rgb`);
        out("Alpha", "float", `${n}_t.a`);
      },
      TEX_ENVIRONMENT() {
        const map = p.image && texture(p.image, THREE.RepeatWrapping, p.interpolation === "Closest");
        if (!map) return out("Color", "vec3", "vec3(1.0, 0.0, 1.0)");
        const d = `normalize(${get("Vector", "vec3", "P")})`;
        out("Color", "vec3", `textureLod(${uniform("sampler2D", map)}, ${p.projection === "MIRROR_BALL" ? `mirror_ball(${d})` : `equirect(${d})`}, 0.0).rgb`);
      },
      TEX_NOISE() {
        const at = `${n}_p`, args = `${get("Detail", "float", "2.0")}, ${get("Roughness", "float", "0.5")}, ${get("Lacunarity", "float", "2.0")}, ${p.normalize !== false}`;
        const flat = p.noise_dimensions === "2D" ? " * vec3(1.0, 1.0, 0.0)" : "";
        if (p.noise_type && p.noise_type !== "FBM") unknown.add(`noise ${p.noise_type}`);
        if (p.noise_dimensions && p.noise_dimensions !== "3D") unknown.add(`noise ${p.noise_dimensions}`);
        const w = p.noise_dimensions === "4D" || p.noise_dimensions === "1D" ? ` + vec3(${get("W", "float")})` : "";
        say(`vec3 ${at} = bent((${spot()}${flat}${w}) * ${get("Scale", "float", "5.0")}, ${get("Distortion", "float")});`);
        say(`float ${n}_v = fbm(${at}, ${args});`);
        fac(`${n}_v`);
        out("Color", "vec3", `vec3(${n}_v, fbm(${at} + far(3.0), ${args}), fbm(${at} + far(4.0), ${args}))`);
      },
      TEX_VORONOI() {
        const at = `(${spot()}${p.voronoi_dimensions === "2D" ? " * vec3(1.0, 1.0, 0.0)" : ""}) * ${get("Scale", "float", "5.0")}`, r = `clamp(${get("Randomness", "float", "1.0")}, 0.0, 1.0)`;
        if (p.voronoi_dimensions !== "3D") unknown.add(`voronoi ${p.voronoi_dimensions}`);
        if (p.feature === "DISTANCE_TO_EDGE") return out("Distance", "float", `voronoi_edge(${at}, ${r})`);
        const metric = { MANHATTAN: 1, CHEBYCHEV: 2 }[p.distance] || 0;
        say(`vec3 ${n}_at; vec4 ${n}_c = voronoi(${at}, ${r}, ${metric}, ${p.feature === "F2"}, ${n}_at);`);
        out("Distance", "float", `${n}_c.x`);
        out("Color", "vec3", `${n}_c.yzw`);
        out("Position", "vec3", `sdiv(${n}_at, vec3(${get("Scale", "float", "5.0")}))`);
        out("Radius", "float", "0.0");
      },
      TEX_WAVE() {
        const kinds = p.wave_type === "RINGS" ? { X: 4, Y: 5, Z: 6, SPHERICAL: 7 }[p.rings_direction] : { X: 0, Y: 1, Z: 2, DIAGONAL: 3 }[p.bands_direction];
        say(`float ${n}_v = wave(${spot()} * ${get("Scale", "float", "5.0")}, ${kinds}, ${{ SIN: 0, SAW: 1, TRI: 2 }[p.wave_profile]}, ${get("Distortion", "float")}, ${get("Detail", "float", "2.0")}, ${get("Detail Scale", "float", "1.0")}, ${get("Detail Roughness", "float", "0.5")}, ${get("Phase Offset", "float")});`);
        out("Color", "vec3", `vec3(${n}_v)`);
        fac(`${n}_v`);
      },
      TEX_CHECKER() {
        say(`ivec3 ${n}_i = abs(ivec3(floor((${spot()} * ${get("Scale", "float", "5.0")} + 0.000001) * 0.999999))) % 2; bool ${n}_v = (${n}_i.x == ${n}_i.y) == (${n}_i.z != 0);`);
        out("Color", "vec3", `${n}_v ? ${get("Color1", "vec3")} : ${get("Color2", "vec3")}`);
        fac(`${n}_v ? 1.0 : 0.0`);
      },
      TEX_GRADIENT() {
        const f = {
          LINEAR: "v.x", QUADRATIC: "max(v.x, 0.0) * max(v.x, 0.0)", EASING: "smoothstep(0.0, 1.0, v.x)", DIAGONAL: "(v.x + v.y) * 0.5",
          RADIAL: "atan(v.y, v.x) / 6.2831853 + 0.5", SPHERICAL: "max(0.999999 - length(v), 0.0)", QUADRATIC_SPHERE: "pow(max(0.999999 - length(v), 0.0), 2.0)",
        }[p.gradient_type];
        say(`float ${n}_v; { vec3 v = ${spot()}; ${n}_v = clamp(${f}, 0.0, 1.0); }`);
        out("Color", "vec3", `vec3(${n}_v)`);
        fac(`${n}_v`);
      },
      TEX_BRICK() {
        const [mortar, smooth, bias, width, height] = ["Mortar Size", "Mortar Smooth", "Bias", "Brick Width", "Row Height"].map((k) => get(k, "float"));
        say(`vec2 ${n}_b = brick(${spot()} * ${get("Scale", "float", "5.0")}, ${mortar}, ${smooth}, ${bias}, ${width}, ${height}, ${p.offset.toFixed(5)}, ${Math.round(p.offset_frequency)}, ${p.squash.toFixed(5)}, ${Math.round(p.squash_frequency)});`);
        out("Color", "vec3", `mix(mix(${get("Color1", "vec3")}, ${get("Color2", "vec3")}, ${n}_b.x), ${get("Mortar", "vec3")}, ${n}_b.y)`);
        fac(`${n}_b.y`);
      },
      TEX_MAGIC() {
        say(`vec3 ${n}_c = magic(${spot()} * ${get("Scale", "float", "5.0")}, ${get("Distortion", "float", "1.0")}, ${Math.round(p.turbulence_depth)});`);
        out("Color", "vec3", `${n}_c`);
        fac(`avg(${n}_c)`);
      },
      TEX_WHITE_NOISE() {
        out("Value", "float", `hash3f(${spot()})`);
        out("Color", "vec3", `white(${spot()})`);
      },
    };
    for (const name of ["BSDF_TRANSLUCENT", "SUBSURFACE_SCATTERING", "BSDF_TOON", "BSDF_SHEEN", "BSDF_HAIR", "BSDF_HAIR_PRINCIPLED", "BSDF_RAY_PORTAL"]) make[name] = make.BSDF_DIFFUSE;
    make.BSDF_ANISOTROPIC = make.BSDF_GLOSSY;
    make.BSDF_REFRACTION = make.BSDF_GLASS;

    function closure(fields) {
      const name = [...used].find((o) => o.startsWith(`${id}.`))?.slice(`${id}.`.length) || "BSDF";
      say(`Sh ${n}_${word(name)} = sh_new(N); ${n}_${word(name)}.w = 1.0;`);
      for (const [field, expr] of Object.entries(fields)) say(`${n}_${word(name)}.${field} = ${expr};`);
    }
    function blend() {
      if (make[`_${p.blend_type}`] === undefined && !LIB.includes(`blend_${p.blend_type}(`)) unknown.add(`mix ${p.blend_type}`);
      return LIB.includes(`blend_${p.blend_type}(`) ? p.blend_type : "MIX";
    }
    function parts(input, names) { [...names].forEach((k, i) => out(k, "float", `${get(input, "vec3", get(0, "vec3"))}[${i}]`)); }
    function attribute(name) {
      const v = layer("attr", name);
      out("Color", "vec3", `${v}.rgb`);
      out("Vector", "vec3", `${v}.rgb`);
      fac(`avg(${v}.rgb)`);
      out("Alpha", "float", `${v}.a`);
    }
    /** Curves as small lookup tables; the 4th RGB curve runs before the others. */
    function curves(name, type, all) {
      const rows = p.curves.map((c) => uniform(`float[33]`, c));
      const look = (c, x) => `{ float u = clamp((${x} - (${p.low.toFixed(1)})) / ${(1 - p.low).toFixed(1)}, 0.0, 1.0) * 32.0; int i = min(int(u), 31); ${x} = mix(${c}[i], ${c}[i + 1], u - float(i)); }`;
      const from = get(name, type), axes = type === "float" ? [""] : [".x", ".y", ".z"];
      say(`${type} ${n}_${word(name)} = ${from}; {`);
      axes.forEach((axis, i) => {
        if (all >= 0 && rows[all]) say(look(rows[all], `${n}_${word(name)}${axis}`));
        if (rows[i]) say(look(rows[i], `${n}_${word(name)}${axis}`));
      });
      say(`${n}_${word(name)} = mix(${from}, ${n}_${word(name)}, ${get("Fac", "float", "1.0")}); }`);
    }
    /** A node the view doesn't know passes its first matching input on, or stays neutral. */
    function fallback() {
      unknown.add(node.t + (p.operation ? ` ${p.operation}` : ""));
      for (const o of used) {
        if (!o.startsWith(`${id}.`)) continue;
        const name = o.slice(`${id}.`.length), reader = readers(id, name), type = TYPE[reader] || "float";
        out(name, type, type === "Sh" ? "sh_new(N)" : inputs[0] && inputs[0].t !== "SHADER" ? get(0, type) : `${type}(0.5)`);
      }
    }
    if (make[node.t]) make[node.t]();
    else fallback();
  });

  function readers(id, name) {
    for (const n of graph.nodes) for (const i of n.i) if (i.n === id && i.s === name) return i.t;
    return graph.surface?.n === id ? "SHADER" : "VALUE";
  }
  const s = graph.surface;
  const surface = s && "n" in s ? `n${s.n}_${word(s.s)}` : "sh_new(N)";
  return { uniforms, layers: [...layers], uses, unknown: [...unknown], body: `${code.join("\n  ")}\n  return ${surface};` };
}

const word = (name) => name.replace(/[^A-Za-z0-9]+/g, "_");
export const width = (name) => (name.startsWith("l_uv") ? "vec2" : name.startsWith("l_gen") ? "vec3" : "vec4");

export const declared = (uniforms) => Object.entries(uniforms).map(([name, u]) => (u.type.endsWith("]") ? `uniform float ${name}[33];` : `uniform ${u.type} ${name};`)).join("\n");

/** The surroundings' soft light: Blender keeps only how bright it is and from which side (4 colors). */
export const softLight = { value: [0, 1, 2, 3].map(() => new THREE.Vector3()) };
export const hasSoftLight = { value: 0 };

/** ``texture(key, wrapping, nearest)`` gives a picture of the scene. ``single``: see-through parts are
 *  drawn once, not back and front: three.js sets a material up again for each of the two, every time. */
export function graphMaterial(json, texture, single = false) {
  const { uniforms, layers, uses, unknown, body } = compile(json.graph, texture);
  const surface = json.graph.surface ? json.graph.nodes[json.graph.surface.n] : null;
  const clear = json.blend || surface?.t === "MIX_SHADER" || surface?.i.some((i) => i.k === "Alpha" && ("n" in i || i.v < 0.999));
  const m = new THREE.MeshPhysicalMaterial({
    side: json.cull ? THREE.FrontSide : THREE.DoubleSide,
    transparent: Boolean(clear), depthWrite: !clear,
    clearcoat: uses.has("coat") ? 1 : 0, sheen: uses.has("sheen") ? 1 : 0,
    forceSinglePass: single || Boolean(json.blend), // both sides in the order of the faces, as Blender draws "Blended"
  });
  const declare = declared(uniforms);
  const varyings = [...layers.map((l) => `varying ${width(l)} v${l};`), "varying vec3 vObj, vObjN, vWorld3, vLoc;", "varying mat3 vTurn;"].join("\n");
  const key = `${uses.size ? [...uses].sort() : ""}|${layers}|${declare}|${body}`;
  m.userData.graph = { unknown };
  const hook = (s) => {
    for (const [name, u] of Object.entries(uniforms)) s.uniforms[name] = u;
    Object.assign(s.uniforms, { softLight, hasSoftLight }, lampUniforms);
    s.vertexShader = s.vertexShader
      .replace("#include <common>", `#include <common>\n${layers.map((l) => `attribute ${width(l)} ${l};`).join("\n")}\n${varyings}`)
      .replace("#include <project_vertex>", `#include <project_vertex>
        ${layers.map((l) => `v${l} = ${l};`).join(" ")}
        vObj = position; vObjN = normal; vTurn = mat3(modelMatrix);
        vWorld3 = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vLoc = vec3(modelMatrix[3].x, -modelMatrix[3].z, modelMatrix[3].y);`);
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", `#include <common>\n${varyings}\n${declare}\n${LIB}
        vec3 toB(vec3 v) { return vec3(v.x, -v.z, v.y); }
        vec3 fromB(vec3 v) { return vec3(v.x, v.z, -v.y); }
        uniform vec3 softLight[4];
        uniform float hasSoftLight;
        const float cameraRay = 1.0;`)
      .replace("void main() {", `
        vec3 toWorld(vec3 v) { return toB(vTurn * v); }
        vec3 softly(vec3 other, vec3 n) {
          return mix(other, max(softLight[0] + softLight[1] * n.x + softLight[2] * n.y + softLight[3] * n.z, 0.0), hasSoftLight);
        }
        Sh surface() {
          vec2 screen = vec2(1.0);
          vec3 P = toB(vWorld3), I = normalize(toB(cameraPosition - vWorld3));
          vec3 N = toB(normalize((vec4(vNormal, 0.0) * viewMatrix).xyz)) * (gl_FrontFacing ? 1.0 : -1.0);
          ${body}
        }
        void main() {
          Sh sf = surface();
          float cover = max(sf.alpha, 1e-3), solid = clamp(sf.w / cover, 0.0, 1.0);
          // The coat's tint gets deeper the longer the way through it.
          float slant = dot(sf.coatN, normalize(toB(cameraPosition - vWorld3)));
          vec3 tint = mix(vec3(1.0), pow(max(sf.coatTint, 1e-4), vec3(1.0 / sqrt(max(1.0 - (1.0 - slant * slant) / (sf.coatIor * sf.coatIor), 1e-3)))), sf.coat);
          vec3 diffuse = max(sf.color, 0.0) * tint * solid, emissive = max(sf.emit, 0.0) * tint / cover;
          float opacity = sf.alpha, roughness = sf.rough, metalness = sf.metal, ior = sf.ior;
          float specularIntensity = sf.spec * solid; vec3 specularColor = sf.specTint * tint;
          ${uses.has("coat") ? "float clearcoat = sf.coat * solid, clearcoatRoughness = sf.coatRough;" : ""}
          ${uses.has("sheen") ? "vec3 sheenColor = sf.sheen * solid; float sheenRoughness = sf.sheenRough;" : ""}`)
      .replace("#include <lights_fragment_maps>", THREE.ShaderChunk.lights_fragment_maps
        .replace("getIBLIrradiance( geometryNormal )", "softly( getIBLIrradiance( geometryNormal ), toB( ( vec4( geometryNormal, 0.0 ) * viewMatrix ).xyz ) )"))
      .replace("#include <envmap_physical_pars_fragment>", // Blender blurs the reflections of shiny things less than three.js does (measured on metal balls).
        THREE.ShaderChunk.envmap_physical_pars_fragment.replaceAll("roughnessToMip( roughness )", "roughnessToMip( roughness * mix( 0.92, 1.0 + 0.1 * rayOn, smoothstep( 0.15, 0.6, roughness ) ) )"))
      .replace("#include <transmission_fragment>", uses.has("glass") ? `
        #ifdef ENVMAP_TYPE_PMREM
        { // Light bends into the glass and out again, as through a ball; what it meets is the surroundings.
          vec3 n = fromB(sf.N), way = refract(normalize(vWorld3 - cameraPosition), n, 1.0 / ior);
          vec3 far = normalize(n - 2.0 * dot(way, n) * way), through = refract(way, -far, ior);
          if (dot(through, through) < 0.5) through = reflect(way, -far);
          vec3 seen = textureLod(envMap, envMapRotation * through, roughnessToMip(roughness)).rgb * envMapIntensity * max(sf.color, 0.0);
          totalDiffuse = mix(totalDiffuse, seen * (1.0 - material.specularColor), sf.trans);
        }
        #endif` : "")
      .replace("#include <normal_fragment_maps>", "normal = normalize((viewMatrix * vec4(fromB(sf.N), 0.0)).xyz);")
      .replace("#include <clearcoat_normal_fragment_begin>", uses.has("coat") ? "vec3 clearcoatNormal = normalize((viewMatrix * vec4(fromB(sf.coatN), 0.0)).xyz);" : "")
      .replace("#include <lights_physical_fragment>", THREE.ShaderChunk.lights_physical_fragment
        .replace("material.clearcoatF0 = vec3( 0.04 );", "material.clearcoatF0 = vec3( pow2( ( sf.coatIor - 1.0 ) / ( sf.coatIor + 1.0 ) ) );")
        .replace("max( material.clearcoatRoughness, 0.045 )", "max( material.clearcoatRoughness, 0.01 )")
        .replace("max( roughnessFactor, 0.045 )", "max( roughnessFactor, 0.01 )"));
  };
  m.onBeforeCompile = hook;
  m.customProgramCacheKey = () => key;
  return m;
}
