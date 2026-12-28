/**
 * The materials of the scene. Each has a simple stand-in in about its color, worn from the first
 * moment, and Blender's own nodes as a shader, which takes over as soon as it and its pictures are
 * ready. Shaders are made next to the drawing, a little with every picture, and one for all
 * materials with the same nodes.
 */
import * as THREE from "three";
import BRAND from "./brand.json";
import { report, safe } from "./dom.js";
import { plainColor } from "./plain.js";
import { graphMaterial } from "./shader.js";

const STEP_MS = 6; // of one picture, for making shaders
const AT_ONCE = 12; // materials that change with one picture: every first use costs a moment

/** Whether a material looks at the part itself: where it stands, how it is turned. Its parts can't be put
 *  together with others (crowd.js), whose points are all in the scene's own place. */
function looksAtPart({ graph }) {
  return Boolean(graph) && graph.nodes.some(({ t, p, i }) => t === "OBJECT_INFO" || (t === "TEX_IMAGE" && p.projection === "BOX") || (t === "NORMAL_MAP" && /OBJECT$/.test(p.space))
    || i.some((x) => "n" in x && graph.nodes[x.n].t === "TEX_COORD" && (x.s === "Object" || x.s === "Normal")));
}

export const imagesOf = (m) => m?.images || (m?.image ? [m.image] : []);

/** ``many()``: so many parts that see-through ones are drawn once instead of back and front.
 *  ``onChange()``: something is ready, ``step`` wants to be called. */
export function createPaints({ renderer, scene, camera, target, pictures, many, onChange }) {
  const rows = new Map(); // name -> {name, m, json, images, quick, exact, program, ready, gone}
  const quickOf = new WeakMap(); // an exact material -> its simple stand-in
  const programs = new Map(); // what tells two shaders apart -> {ready, rows that wear it}
  const fresh = new Set(); // names whose parts must put on something else
  const sheet = new THREE.PlaneGeometry(1, 1);
  const plain = new THREE.MeshStandardMaterial({ color: 0x777777, roughness: 0.6, side: THREE.DoubleSide });
  let waiting = [], known = null, over = false;
  let begun = false, usable = false;

  /** Makes shaders next to the drawing. */
  function compile(...materials) {
    const samples = new THREE.Group();
    for (const m of materials) samples.add(new THREE.Mesh(sheet, m));
    renderer.setRenderTarget(target);
    const done = renderer.compileAsync(samples, camera, scene);
    renderer.setRenderTarget(null);
    return done;
  }

  /** Whether the graphics card took the shader. */
  function works(material) {
    const gl = renderer.getContext(), made = renderer.properties.get(material).currentProgram;
    if (!made || gl.getProgramParameter(made.program, gl.LINK_STATUS)) return true;
    console.warn(`[${BRAND.id}] a material keeps its simple look`, gl.getProgramInfoLog(made.program));
    return false;
  }

  function tint({ m, quick }) {
    quick.color.setRGB(...plainColor(m, pictures.shade));
    if (!m.image || quick.map || !pictures.has(m.image)) return;
    quick.map = pictures.get(m.image);
    quick.needsUpdate = true;
  }

  function put(name, m) {
    const old = rows.get(name);
    if (old?.m === m) return;
    const json = JSON.stringify(m);
    if (old?.json === json) {
      old.m = m;
      return;
    }
    const quick = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
    const row = { name, m, json, images: imagesOf(m), alone: looksAtPart(m), quick, exact: null, program: null, ready: false, gone: false };
    const top = m.graph?.surface ? m.graph.nodes[m.graph.surface.n].i : [];
    const fixed = (k, other) => { const v = top.find((i) => i.k === k)?.v; return typeof v === "number" ? v : other; };
    quick.metalness = fixed("Metallic", m.metal);
    quick.roughness = fixed("Roughness", m.rough);
    if (m.glow) quick.emissive.setRGB(...m.glow);
    quick.opacity = Math.min(1, Math.max(0.05, m.alpha * fixed("Alpha", 1)));
    quick.transparent = quick.opacity < 0.999;
    quick.depthWrite = !quick.transparent;
    quick.forceSinglePass = many();
    tint(row);
    rows.set(name, row);
    if (old) forget(old);
    if (m.graph) waiting.push(row);
    fresh.add(name);
  }

  function forget(row) {
    row.gone = true;
    row.quick.dispose();
    row.exact?.dispose();
    row.program?.rows.delete(row);
    if (row.program && !row.program.rows.size) programs.delete(row.program.key);
  }

  function check(row) {
    if (row.ready || row.gone || !row.program?.ready || !row.images.every((k) => pictures.ready(k))) return;
    row.ready = true;
    fresh.add(row.name);
  }

  function make(row) {
    row.exact = graphMaterial(row.m, pictures.get, many());
    quickOf.set(row.exact, row.quick);
    const { side, transparent, forceSinglePass } = row.exact;
    const key = [side, transparent, forceSinglePass, row.exact.customProgramCacheKey()].join("|");
    let program = programs.get(key);
    if (!program) {
      programs.set(key, (program = { key, ready: false, rows: new Set() }));
      compile(row.exact).then(() => {
        if (over) return;
        program.ready = row.gone || works(row.exact);
        program.rows.forEach(check);
        onChange();
      }).catch(report); // its parts keep the simple look
    }
    row.program = program;
    program.rows.add(row);
    check(row);
  }

  return {
    /** The simple shader is ready, so the first picture holds nothing up. Asked once the light is on. */
    usable() {
      if (begun) return usable;
      begun = true;
      const clear = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide, transparent: true, forceSinglePass: true });
      const go = safe(() => {
        clear.dispose();
        usable = true;
        if (!over) onChange();
      });
      compile(plain, clear).then(go, go);
      return usable;
    },
    /** The materials of a snapshot: name -> what it says. */
    set(all) {
      if (all === known) return;
      for (const [name, m] of Object.entries(all)) put(name, m);
      known = all;
    },
    /** What parts with this material wear now. */
    of(name) {
      const row = name && rows.get(name);
      return row ? (row.ready ? row.exact : row.quick) : plain;
    },
    /** Parts with this material are always drawn by themselves. */
    alone: (name) => Boolean(rows.get(name)?.alone),
    simple: (material) => quickOf.get(material) || material,
    /** A picture is here. */
    arrived(key) {
      for (const row of rows.values()) {
        if (!row.images.includes(key)) continue;
        if (!row.ready) tint(row);
        check(row);
      }
    },
    /** One moment of work. The names of materials whose parts must be dressed again. */
    step() {
      const until = performance.now() + STEP_MS;
      while (waiting.length && performance.now() < until) {
        const row = waiting.shift();
        if (!row.gone) make(row);
      }
      const now = [...fresh].slice(0, AT_ONCE);
      for (const name of now) fresh.delete(name);
      return new Set(now);
    },
    busy: () => waiting.length > 0 || fresh.size > 0,
    /** Forgets the materials that are not in ``all`` any more; the pictures the others need. */
    sweep(all) {
      for (const [name, row] of rows) {
        if (name in all) continue;
        forget(row);
        rows.delete(name);
      }
      known = null;
      return [...rows.values()].flatMap((r) => r.images);
    },
    /** How many materials are worn as Blender has them. */
    ready: () => [...rows.values()].filter((r) => r.ready && !fresh.has(r.name)).length,
    /** Nodes the exact shaders could only approximate, per material. */
    unknown: () => Object.fromEntries([...rows.values()].filter((r) => r.exact?.userData.graph.unknown.length).map((r) => [r.name, r.exact.userData.graph.unknown])),
    dispose() {
      over = true;
      waiting = [];
      for (const row of rows.values()) forget(row);
      sheet.dispose();
      plain.dispose();
    },
  };
}
