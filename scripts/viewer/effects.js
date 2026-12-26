/**
 * The build magic: a part materialises along a glowing edge, its wireframe running ahead and
 * sparks coming off; a reshaped part turns from its old shape into the new one behind the
 * same edge; a moved part glides; a part an agent is on shimmers. Every effect ends on the
 * plain shared mesh and materials, and glows in the color of the agent who made the part.
 */
import * as THREE from "three";
import { lampUniforms } from "./lamps.js";

const BUILD_MS = 1200;
const MOVE_MS = 650;
const WORK_MS = 2200; // one pass of the shimmer
const MAX_AT_ONCE = 250; // more parts than this simply appear: each effect costs draw calls
const MAX_WIRE_TRIS = 60_000;

const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);
const NEW = 0, OLD = 1, WIRE = 2, WORK = 3;
/** The shimmer is drawn over the finished picture (look.js), so it never has the whole model drawn again. */
export const OVER = 2;
export const overUniforms = { fxDepth: { value: null }, fxReach: { value: new THREE.Vector2(1, 2) } };

const HEAD = /* glsl */ `
  varying vec3 vFx;
  uniform vec3 fxAxis, fxGlow;
  uniform float fxLow, fxSpan, fxEdge, fxCell;
  float fxHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  // How far the edge has passed this point: below 0 it is still to come.
  float fxPassed() {
    float grain = fxHash(floor(vFx / fxCell)) * 0.12;
    return fxEdge - (dot(vFx, fxAxis) - fxLow) / fxSpan - grain;
  }
`;
const CUT = {
  [NEW]: "if (fxPassed() < 0.0) discard;",
  [OLD]: "if (fxPassed() > 0.0) discard;",
  [WIRE]: "if (fxPassed() > 0.0 || fxPassed() < -0.35) discard;",
  [WORK]: `if (fxPassed() > 0.0 || fxPassed() < -0.35) discard;
    if (fxAway(gl_FragCoord.z) > fxAway(texelFetch(fxDepth, ivec2(gl_FragCoord.xy), 0).r) * 1.004) discard;`,
};
const SHINE = {
  [NEW]: "outgoingLight += fxGlow * 2.2 * exp(-max(fxPassed(), 0.0) * 22.0);",
  [OLD]: "outgoingLight += fxGlow * 1.2 * exp(min(fxPassed(), 0.0) * 22.0);",
  [WIRE]: "outgoingLight = fxGlow; diffuseColor.a *= 1.0 + fxPassed() / 0.35;",
};
SHINE[WORK] = SHINE[WIRE];
const AWAY = /* glsl */ `
  uniform highp sampler2D fxDepth;
  uniform vec2 fxReach;
  float fxAway(float d) { return fxReach.x * fxReach.y / (fxReach.y - d * (fxReach.y - fxReach.x)); }
`;

/** ``simple(material)``: a cheaper stand-in to play an effect with, so none waits for a shader. */
export function createBuildEffects(scene, world, accent, simple) {
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  let running = [];
  const shimmers = new Map(); // agent id -> its shimmer
  const kept = new Map(); // one used material of each kind: its compiled program lives as long as it does

  /** Compiling a program again for every part would stop the picture each time. */
  function retire(m, newest) {
    const kind = [m.type, m.customProgramCacheKey(), Boolean(m.map), m.transparent, m.side].join();
    const old = kept.get(kind);
    if (!old || newest) kept.set(kind, m); // the newest was compiled for the light of now
    (newest ? old : old && m)?.dispose();
  }

  function sweeping(material, uniforms, mode) {
    const m = simple(material).clone();
    m.onBeforeCompile = (s) => {
      Object.assign(s.uniforms, uniforms, mode === WORK ? overUniforms : lampUniforms);
      s.vertexShader = s.vertexShader
        .replace("#include <common>", "#include <common>\nvarying vec3 vFx;")
        .replace("#include <project_vertex>", "#include <project_vertex>\nvFx = (modelMatrix * vec4(transformed, 1.0)).xyz;");
      s.fragmentShader = s.fragmentShader
        .replace("#include <common>", `#include <common>\n${HEAD}${mode === WORK ? AWAY : ""}`)
        .replace("#include <clipping_planes_fragment>", `#include <clipping_planes_fragment>\n${CUT[mode]}`)
        .replace("#include <opaque_fragment>", `${SHINE[mode]}\n#include <opaque_fragment>`);
    };
    m.customProgramCacheKey = () => `build-${mode}`;
    return m;
  }

  function sparks(uniforms, size) {
    return new THREE.ShaderMaterial({
      uniforms: { ...uniforms, fxSize: { value: size } },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        ${HEAD}
        uniform float fxSize;
        varying float vLife;
        void main() {
          vFx = (modelMatrix * vec4(position, 1.0)).xyz;
          float passed = fxPassed();
          float pick = fxHash(vFx * 91.7);
          vLife = pick > 0.72 && passed > 0.0 ? 1.0 - passed / 0.4 : 0.0; // a spark lives just behind the edge
          vec3 fling = normalize(vec3(fxHash(vFx * 13.1) - 0.5, 0.6, fxHash(vFx * 37.3) - 0.5));
          vec4 eye = viewMatrix * vec4(vFx + fling * max(passed, 0.0) * fxSize * 0.35, 1.0);
          gl_Position = vLife > 0.0 ? projectionMatrix * eye : vec4(2.0, 2.0, 2.0, 1.0);
          gl_PointSize = 1.0 + 3.0 * vLife;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 fxGlow;
        varying float vLife;
        void main() {
          float r = length(gl_PointCoord - 0.5) * 2.0;
          gl_FragColor = vec4(fxGlow * 1.6, (1.0 - r) * vLife);
          if (r > 1.0) discard;
        }`,
    });
  }

  function extra(fx, object, node) {
    object.matrixAutoUpdate = false;
    object.matrix.copy(node.matrix);
    object.visible = node.visible;
    world.add(object);
    object.updateMatrixWorld(true);
    fx.extras.push(object);
  }

  /** The edge runs up through the part, or along it when the part is flat. */
  function edge(node) {
    const box = node.userData.box;
    const d = box.getSize(new THREE.Vector3());
    const longest = Math.max(d.x, d.y, d.z, 1e-6);
    const axis = d.y > longest * 0.12 ? "y" : d.x >= d.z ? "x" : "z";
    const glow = accent(node).clone();
    return {
      longest,
      uniforms: {
        fxAxis: { value: new THREE.Vector3(+(axis === "x"), +(axis === "y"), +(axis === "z")) },
        fxGlow: { value: glow }, fxLow: { value: box.min[axis] }, fxSpan: { value: Math.max(d[axis], 1e-6) },
        fxEdge: { value: -0.2 }, fxCell: { value: longest / 90 },
      },
    };
  }

  function build(node, { delay = 0, from = null } = {}) {
    if (still || running.length >= MAX_AT_ONCE) return;
    const { uniforms, longest } = edge(node);
    const fx = { node, uniforms, extras: [], clones: [], at: performance.now() + delay, ms: BUILD_MS };
    node.visible = false; // its turn comes in step(): the graphics card gets one part at a time
    const copy = (list, mode) => list.map((m) => {
      const c = sweeping(m, uniforms, mode);
      fx.clones.push(c);
      return c;
    });
    node.material = copy(node.userData.dress, NEW);
    if (from) extra(fx, new THREE.Mesh(from.geometry, copy(from.material, OLD)), node);
    const tris = node.geometry.index.count / 3;
    if (tris <= MAX_WIRE_TRIS) {
      const wire = new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.55, depthWrite: false });
      extra(fx, new THREE.Mesh(node.geometry, copy([wire], WIRE)[0]), node);
      wire.dispose();
      const dust = sparks(uniforms, longest);
      fx.clones.push(dust);
      extra(fx, new THREE.Points(node.geometry, dust), node);
    }
    running.push(fx);
  }

  function move(node, before) {
    if (still || running.length >= MAX_AT_ONCE) return;
    const part = (m) => {
      const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
      m.decompose(p, q, s);
      return { p, q, s };
    };
    running.push({ node, extras: [], clones: [], at: performance.now(), ms: MOVE_MS, a: part(before), b: part(node.matrix), end: node.matrix.clone() });
    place(node, before);
  }

  /** A deleted part dissolves. */
  function vanish(node) {
    if (still || running.length >= MAX_AT_ONCE) return;
    node.visible = true;
    const { uniforms } = edge(node);
    const fx = { node: null, uniforms, extras: [], clones: [], at: performance.now(), ms: BUILD_MS * 0.6 };
    fx.clones = node.userData.dress.map((m) => sweeping(m, uniforms, OLD));
    extra(fx, new THREE.Mesh(node.geometry, [...fx.clones]), node);
    running.push(fx);
  }

  /** A band of light keeps passing over the part an agent is on (null: none). */
  function work(id, node, now) {
    let fx = shimmers.get(id);
    if (fx && fx.on !== node) {
      end(fx);
      shimmers.delete(id);
      fx = null;
    }
    if (!node || still) return;
    if (!fx) {
      if (node.geometry.index.count / 3 > MAX_WIRE_TRIS) return;
      const { uniforms } = edge(node);
      const base = new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, opacity: 0.4, depthWrite: false });
      const band = sweeping(base, uniforms, WORK);
      base.dispose();
      fx = { node: null, on: node, uniforms, extras: [], clones: [band], at: now };
      extra(fx, new THREE.Mesh(node.geometry, band), node);
      fx.extras[0].layers.set(OVER);
      shimmers.set(id, fx);
    }
    fx.uniforms.fxEdge.value = -0.2 + (((now - fx.at) / WORK_MS) % 1) * 1.75;
  }

  function place(node, matrix) {
    node.matrix.copy(matrix);
    node.updateMatrixWorld(true);
  }

  function end(fx) {
    if (fx.end) place(fx.node, fx.end);
    if (fx.node) {
      fx.node.material = fx.node.userData.dress;
      fx.node.visible = true;
    }
    for (const o of fx.extras) world.remove(o); // geometry is shared: viewer.js owns it
    for (const m of fx.clones) retire(m);
  }

  function finish(node) {
    for (const [id, fx] of shimmers) {
      if (fx.on !== node) continue;
      end(fx);
      shimmers.delete(id);
    }
    running = running.filter((fx) => {
      if (fx.node !== node) return true;
      end(fx);
      return false;
    });
  }

  /** One frame; true while anything still plays. */
  function step(now) {
    running = running.filter((fx) => {
      const t = (now - fx.at) / fx.ms;
      if (t >= 1) {
        end(fx);
        return false;
      }
      if (t >= 0 && fx.node && !fx.node.visible) {
        fx.node.visible = true;
        for (const o of fx.extras) o.visible = true;
      }
      const k = ease(Math.max(t, 0));
      if (fx.uniforms) fx.uniforms.fxEdge.value = -0.2 + k * 1.75;
      else {
        fx.node.matrix.compose(fx.a.p.clone().lerp(fx.b.p, k), fx.a.q.clone().slerp(fx.b.q, k), fx.a.s.clone().lerp(fx.b.s, k));
        fx.node.updateMatrixWorld(true);
      }
      return true;
    });
    return running.length > 0;
  }

  return {
    build, move, vanish, finish, step, work,
    /** The part of this agent that is building or moving now, and how high its edge is. */
    active(id, now) {
      let found = null;
      for (const fx of running) if (fx.node && fx.node.userData.by === id && now >= fx.at && (!found || fx.at > found.at)) found = fx;
      if (!found) return null;
      const u = found.uniforms;
      return {
        node: found.node, axis: u ? u.fxAxis.value : new THREE.Vector3(0, 1, 0),
        level: u ? u.fxLow.value + Math.min(Math.max(u.fxEdge.value, 0), 1) * u.fxSpan.value : 0,
      };
    },
    /** The materials a part wears once no effect plays on it. */
    dress(node, list) {
      node.userData.dress = list;
      if (!running.some((fx) => fx.node === node && fx.uniforms)) node.material = list;
    },
    /** Whether one plays on this part. */
    on: (node) => running.some((fx) => fx.node === node),
    using: () => [...running, ...shimmers.values()].flatMap((fx) => fx.extras.map((o) => o.geometry)),
    count: () => running.length,
    /** One of every kind of material the effects use, to compile before the first part needs it. */
    samples() {
      const { uniforms } = edge({ userData: { box: new THREE.Box3(new THREE.Vector3(), new THREE.Vector3(1, 1, 1)) } });
      const group = new THREE.Group(), shape = new THREE.PlaneGeometry(1, 1), blank = new THREE.Texture(), own = [];
      const add = (material, mode) => {
        const m = sweeping(material, uniforms, mode);
        material.dispose();
        own.push(m);
        group.add(new THREE.Mesh(shape, m));
      };
      for (const map of [null, blank]) {
        for (const transparent of [false, true]) {
          for (const mode of [NEW, OLD]) add(new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, map, transparent }), mode);
        }
      }
      for (const mode of [WIRE, WORK]) add(new THREE.MeshBasicMaterial({ wireframe: true, transparent: true, depthWrite: false }), mode);
      own.push(sparks(uniforms, 1));
      group.add(new THREE.Points(shape, own.at(-1)));
      return { group, done() { shape.dispose(); blank.dispose(); for (const m of own) retire(m, true); } };
    },
    shining: () => shimmers.size > 0,
    dispose() {
      running.forEach(end);
      shimmers.forEach(end);
      running = [];
      shimmers.clear();
      kept.forEach((m) => m.dispose());
      kept.clear();
    },
  };
}
