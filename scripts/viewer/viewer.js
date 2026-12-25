/**
 * The live 3D view: draws Blender snapshots (backend/live_view.py) and lets the person fly
 * around like in Unreal and leave notes on it. Look only: nothing here can reach the scene.
 * Built into ui/viewer.min.js by build.mjs; ui/boot.js loads it when the view first opens.
 */
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { createBar } from "./bar.js";
import { createCrew } from "./crew.js";
import { createBuildEffects } from "./effects.js";
import { createNotes } from "./notes.js";

const MOVE = {
  KeyW: [0, 0, -1], ArrowUp: [0, 0, -1], KeyS: [0, 0, 1], ArrowDown: [0, 0, 1],
  KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0], KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
};
const LIFT = { KeyE: 1, KeyQ: -1 };
const TOOL_KEYS = { KeyV: "select", KeyH: "hand", KeyC: "comment" };
const CURSORS = { select: "default", hand: "grab", comment: "crosshair" };
const CLICK_PX = 5; // a press that moves less than this is a click on a part, not a drag
const LOOK = 0.0032;
const CALM_MS = 30; // with only cursors moving, about 30 pictures a second spare the PC
const IDENTITY = "1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1";

const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Blender's own starting cube, which nobody built. */
const untouched = ({ objects: [o, more] }) =>
  Boolean(o) && !more && o.id === "Cube" && o.materials[0] === "Material" && String(o.matrix) === IDENTITY;

/** ``chat()``: {id, name} of the chat notes go to at first. ``onSend(notes)`` delivers them.
 *  ``key``: views with the same key share their unsent notes. */
function createView(host, { onWork, onSend, chat, key = "" } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearAlpha(0);
  renderer.toneMapping = THREE.NeutralToneMapping;
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "3D view of the Blender scene. Hold the right mouse button and use W A S D to fly.");
  canvas.style.cssText = "display:block;width:100%;height:100%;outline:none;touch-action:none";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const room = new RoomEnvironment();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromScene(room, 0.04);
  scene.environment = env.texture;
  scene.environmentIntensity = 0.7;
  const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 1000);
  camera.rotation.order = "YXZ";
  scene.add(camera);
  const sun = new THREE.DirectionalLight(0xffffff, 1.6);
  sun.position.set(-1.5, 2.5, 2);
  camera.add(sun, sun.target); // follows the camera, so no side is ever black
  sun.target.position.set(0, 0, -1);

  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2; // Blender is Z up
  world.updateMatrixWorld(true);
  scene.add(world);

  const geometries = new Map();
  const textures = new Map();
  const materials = new Map(); // name -> {json, solid, wire}
  const nodes = new Map(); // object id -> THREE.Mesh
  const plain = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.6, side: THREE.DoubleSide });
  let grid = null;
  let accent = new THREE.Color(0xffffff);
  let glide = null; // where the camera is heading while the person hasn't taken it
  let born = 0;
  let size = 4; // of what is being built: speed, grid and framing follow it
  let reach = 4; // of everything, backdrop included: how far the camera must see
  let speed = 1;
  let touched = false; // the person moved: never take the camera from them again
  let placed = false; // the first scene is framed once; after that only the person moves the camera
  let disposed = false;

  let crewList = [];
  let crew = null;
  const effects = createBuildEffects(scene, world, (node) => crew?.color(node.userData.by) || accent);
  crew = createCrew(host, camera, effects, {
    onWork, onGo: goTo,
    made: (id) => [...nodes.values()].filter((n) => n.userData.by === id).length,
  });
  let tool = "select";
  const focus = () => canvas.focus({ preventScroll: true });
  const bar = createBar(host, {
    onTool: (id) => { setTool(id); focus(); },
    onFit: () => { frameAll(); focus(); },
    onReplay: () => { replay(); focus(); },
    onSpeed: setSpeed,
  });
  const notes = createNotes(host, bar, {
    camera, world, canvas, key, chat, wake, look, onSend,
    find: (id) => nodes.get(id),
    maker: (node) => crew.name(node.userData.by),
    people: () => crew.people(),
    draw: () => {
      camera.updateMatrixWorld();
      renderer.render(scene, camera);
    },
  });

  // ------------------------------------------------------------------ drawing
  let frame = 0;
  let last = 0;
  let calm = false;
  function wake() {
    calm = false;
    if (!frame && !disposed) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  function tick(now) {
    if (!host.clientWidth) { // hidden: the resizer wakes it up
      frame = 0;
      return;
    }
    if (calm && now - last < CALM_MS) {
      frame = requestAnimationFrame(tick);
      return;
    }
    frame = 0;
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    let moving = fly(dt);
    if (touched) glide = null;
    if (glide) {
      const k = 1 - Math.exp(-dt * 4);
      camera.position.lerp(glide.position, k);
      camera.quaternion.slerp(glide.quaternion, k);
      if (camera.position.distanceTo(glide.position) < size * 1e-3) {
        camera.position.copy(glide.position);
        camera.quaternion.copy(glide.quaternion);
        glide = null;
      }
      moving = true;
    }
    if (effects.step(now)) moving = true;
    const far = camera.position.length() + reach * 4;
    camera.near = Math.max(size / 4000, 0.0005);
    camera.far = Math.max(far, 10);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const crewed = crew.step(now, dt);
    notes.step();
    renderer.render(scene, camera);
    calm = crewed && !moving;
    if (moving || crewed) frame = requestAnimationFrame(tick);
  }

  const resizer = new ResizeObserver(() => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    wake();
  });
  resizer.observe(host);

  // ------------------------------------------------------------------- camera
  const keys = new Set();
  let drag = null; // {button, id, far}
  const step = new THREE.Vector3();

  function turn(dx, dy) {
    camera.rotation.y -= dx * LOOK;
    camera.rotation.x = clamp(camera.rotation.x - dy * LOOK, -1.55, 1.55);
  }

  function fly(dt) {
    if (!keys.size) return false;
    step.set(0, 0, 0);
    let lift = 0;
    for (const code of keys) {
      if (MOVE[code]) step.add(new THREE.Vector3(...MOVE[code]));
      lift += LIFT[code] || 0;
    }
    step.applyQuaternion(camera.quaternion);
    step.y += lift;
    if (step.lengthSq()) camera.position.addScaledVector(step.normalize(), dt * speed * size * 0.5 * (keys.has("Shift") ? 3 : 1));
    return true;
  }

  const trisOf = (node) => node.geometry.index.count / 3;

  /** The box of the model itself. A photo studio (a big plain floor, light strips) around a
   *  detailed model is left out, or the model would be a speck on it. */
  function subject() {
    const all = new THREE.Box3(), model = new THREE.Box3();
    for (const node of nodes.values()) {
      all.union(node.userData.box);
      if (trisOf(node) > 200) model.union(node.userData.box);
    }
    if (model.isEmpty()) return { all, model: all, backdrop: [] };
    const near = model.clone().expandByScalar(model.getSize(new THREE.Vector3()).length() * 0.35);
    const backdrop = [];
    for (const node of nodes.values()) {
      if (near.containsBox(node.userData.box)) model.union(node.userData.box);
      else if (trisOf(node) <= 200) backdrop.push(node);
    }
    return { all, model, backdrop };
  }

  function frameAll() {
    frameBox(subject().model);
  }

  function frameBox(box, smooth) {
    if (box.isEmpty()) return;
    const ball = box.getBoundingSphere(new THREE.Sphere());
    const radius = Math.max(ball.radius, 0.001);
    const half = Math.min(camera.fov / 2, THREE.MathUtils.radToDeg(Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect)));
    const away = (radius / Math.sin(THREE.MathUtils.degToRad(half))) * 0.8; // parts rarely fill their sphere
    const at = ball.center.clone().addScaledVector(new THREE.Vector3(0.6, 0.42, 1).normalize(), away);
    if (smooth) {
      const aim = new THREE.Matrix4().lookAt(at, ball.center, camera.up);
      glide = { position: at, quaternion: new THREE.Quaternion().setFromRotationMatrix(aim) };
    } else {
      glide = null;
      camera.position.copy(at);
      camera.lookAt(ball.center);
    }
    wake();
  }

  /** Flies to one part and builds it again, to show which one it is. */
  function showPart(id) {
    const node = nodes.get(id);
    if (!node) return;
    touched = false;
    frameBox(node.userData.box, true);
    effects.finish(node);
    effects.build(node);
    wake();
  }

  /** Puts the camera at the part an agent is on: only ever on the person's press. */
  function goTo(agent) {
    const node = crew.where(agent);
    if (!node) return;
    placed = true;
    frameBox(node.userData.box);
    canvas.focus({ preventScroll: true });
  }

  function setSpeed(next) {
    speed = clamp(next, 0.05, 20);
    bar.setSpeed(speed);
  }

  /** Puts the camera at a note: its part, or its spot when it is on no part. */
  function look(node, point) {
    placed = true;
    frameBox(node ? node.userData.box : new THREE.Box3().setFromCenterAndSize(point, new THREE.Vector3().setScalar(size * 0.2)));
  }

  function setTool(id) {
    tool = id;
    bar.setTool(id);
    if (!drag) canvas.style.cursor = CURSORS[id];
  }

  // -------------------------------------------------------------------- picking
  const ray = new THREE.Raycaster();

  /** Select lights up the part under the pointer; Comment also takes a click next to the model. */
  function click(e) {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), camera);
    const parts = [...nodes.values()].filter((n) => !n.userData.dress.includes(faint)); // not the studio around it
    const hit = ray.intersectObjects(parts, false)[0];
    if (hit) notes.place(hit.object, hit.point, tool === "comment");
    else if (tool === "comment" && nodes.size) {
      const middle = subject().model.getCenter(new THREE.Vector3());
      notes.place(null, ray.ray.at(Math.max(camera.position.distanceTo(middle), size * 0.1), new THREE.Vector3()), true);
    } else notes.close();
  }

  const on = {
    contextmenu: (e) => { e.preventDefault(); e.stopPropagation(); },
    pointerdown: (e) => {
      e.preventDefault();
      e.stopPropagation();
      canvas.focus({ preventScroll: true });
      if (drag) return;
      drag = { id: e.pointerId, button: e.button, far: 0 };
      canvas.setPointerCapture(e.pointerId);
      if (tool === "hand" || e.button !== 0) canvas.style.cursor = "grabbing";
    },
    pointermove: (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.movementX, dy = e.movementY;
      if (!dx && !dy) return;
      drag.far += Math.abs(dx) + Math.abs(dy);
      if (drag.button === 0 && tool !== "hand" && drag.far < CLICK_PX) return;
      canvas.style.cursor = "grabbing";
      touched = true;
      const reach = (size * speed) / 600;
      if (drag.button === 1 || (e.buttons & 3) === 3) {
        camera.translateX(-dx * reach);
        camera.translateY(dy * reach);
      } else if (drag.button === 0 && e.pointerType === "mouse") {
        // Unreal's left drag: walk forward and back, turn left and right.
        camera.rotation.y -= dx * LOOK;
        const yaw = camera.rotation.y;
        camera.position.x += Math.sin(yaw) * dy * reach;
        camera.position.z += Math.cos(yaw) * dy * reach;
      } else turn(dx, dy);
      wake();
    },
    pointerup: (e) => {
      if (drag?.id !== e.pointerId) return;
      const clicked = drag.button === 0 && tool !== "hand" && drag.far < CLICK_PX;
      release();
      if (clicked) click(e);
    },
    pointercancel: () => release(),
    wheel: (e) => {
      e.preventDefault();
      e.stopPropagation();
      const by = -Math.sign(e.deltaY);
      if (drag?.button === 2) return setSpeed(speed * (by > 0 ? 1.25 : 0.8));
      touched = true;
      camera.translateZ(-by * size * 0.08 * speed);
      wake();
    },
    keydown: (e) => {
      if (e.key === "Escape" && notes.escape()) {
        e.preventDefault();
        return e.stopPropagation();
      }
      if (e.key === "Escape" || e.key === "Tab" || e.ctrlKey || e.metaKey || e.altKey) return;
      e.stopPropagation(); // flying never types into the chat or fires the app's shortcuts
      if (e.code === "KeyF") frameAll();
      else if (TOOL_KEYS[e.code]) setTool(TOOL_KEYS[e.code]);
      else if (e.key === "Shift") keys.add("Shift");
      else if (MOVE[e.code] || LIFT[e.code]) {
        keys.add(e.code);
        touched = true;
      } else return;
      e.preventDefault();
      wake();
    },
    keyup: (e) => { keys.delete(e.key === "Shift" ? "Shift" : e.code); },
    blur: () => { keys.clear(); },
  };
  for (const [name, fn] of Object.entries(on)) canvas.addEventListener(name, fn, { passive: false });

  function release() {
    if (drag && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
    drag = null;
    canvas.style.cursor = CURSORS[tool];
  }

  // -------------------------------------------------------------------- scene
  function geometry(mesh) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(bytes(mesh.pos).buffer), 3));
    g.setAttribute("normal", new THREE.BufferAttribute(new Int8Array(bytes(mesh.nor).buffer), 4, true));
    if (mesh.uvs) g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(bytes(mesh.uvs).buffer), 2));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(bytes(mesh.idx).buffer), 1));
    for (const [start, count, slot] of mesh.groups) g.addGroup(start, count, slot);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  function texture(img) {
    const t = new THREE.DataTexture(bytes(img.rgba), img.w, img.h);
    t.colorSpace = img.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.needsUpdate = true;
    return t;
  }

  function setMaterial(name, m) {
    const map = m.image ? textures.get(m.image) || null : null;
    const json = JSON.stringify(m) + Boolean(map);
    let row = materials.get(name);
    if (row?.json === json) return;
    if (!row) {
      row = { solid: new THREE.MeshStandardMaterial({ side: THREE.DoubleSide }) };
      materials.set(name, row);
    }
    row.json = json;
    row.image = m.image;
    const s = row.solid;
    s.color.setRGB(...m.color);
    s.metalness = m.metal;
    s.roughness = m.rough;
    const glow = m.glow || [0, 0, 0];
    const most = Math.max(1, ...glow); // a strong light keeps its color instead of going white
    s.emissive.setRGB(...glow.map((c) => c / most));
    s.map = map;
    s.opacity = clamp(m.alpha, 0.05, 1);
    s.transparent = m.alpha < 0.999;
    s.depthWrite = !s.transparent;
    s.needsUpdate = true;
  }

  const wire = new THREE.MeshBasicMaterial({ color: 0x888888, wireframe: true, transparent: true, opacity: 0.35 });

  const faint = new THREE.MeshBasicMaterial({ color: 0x888888, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide });

  /** Shows one snapshot, and builds what is new or changed in front of the person. */
  function apply(snap) {
    if (untouched(snap)) snap = { ...snap, objects: [] };
    for (const [key, img] of Object.entries(snap.images)) textures.set(key, texture(img));
    for (const [key, mesh] of Object.entries(snap.meshes)) geometries.set(key, geometry(mesh));
    for (const [name, m] of Object.entries(snap.materials)) setMaterial(name, m);

    const first = nodes.size === 0;
    const added = [];
    const live = new Set();
    for (const o of snap.objects) {
      live.add(o.id);
      let node = nodes.get(o.id);
      const g = geometries.get(o.mesh) || node?.geometry;
      if (!g) continue; // its geometry comes with the next reply
      const stamp = String(o.matrix);
      const old = node && { geometry: node.geometry, material: node.material, matrix: node.matrix.clone() };
      if (!node) {
        node = new THREE.Mesh();
        node.matrixAutoUpdate = false;
        world.add(node);
        nodes.set(o.id, node);
        node.userData.born = born++;
        node.userData.id = o.id;
      }
      const reshaped = old && old.geometry !== g;
      if (reshaped) effects.finish(node);
      node.geometry = g;
      const list = o.materials.map((n) => (n && materials.get(n)?.solid) || plain);
      // Blender falls back to the last slot when a face names one that is gone.
      for (const { materialIndex: i } of g.groups) while (list.length <= i) list.push(list[list.length - 1] || plain);
      effects.dress(node, o.wire ? list.map(() => wire) : list);
      const moved = node.userData.stamp !== stamp;
      if (moved || reshaped) {
        node.userData.by = o.by ?? crew.owner(o.id, crewList);
        crew.worked(node.userData.by, node);
        if (moved) effects.finish(node);
        node.userData.stamp = stamp;
        node.matrix.fromArray(o.matrix);
        node.matrixWorldNeedsUpdate = true;
        node.updateMatrixWorld(true);
        node.userData.box = g.boundingBox.clone().applyMatrix4(node.matrixWorld);
        if (!old) added.push(node);
        else if (reshaped) effects.build(node, { from: old });
        else effects.move(node, old.matrix);
      }
    }
    if (first) added.sort((a, b) => a.userData.box.min.y - b.userData.box.min.y); // from the ground up
    assemble(added);
    for (const [id, node] of nodes) {
      if (live.has(id)) continue;
      effects.finish(node);
      crew.forget(node);
      effects.vanish(node);
      world.remove(node);
      nodes.delete(id);
    }
    sweep(snap);

    const { all, model, backdrop } = subject();
    // A studio floor must not hide parts laid out under or behind it.
    for (const node of backdrop) effects.dress(node, node.userData.dress.map(() => faint));
    if (!model.isEmpty()) {
      reach = Math.max(all.getSize(new THREE.Vector3()).length(), 0.01);
      const next = Math.max(model.getSize(new THREE.Vector3()).length(), 0.01);
      if (!grid || next > size * 1.5 || next < size / 1.5) setGrid(next);
      size = next;
    }
    if (!placed && !touched) frameAll();
    if (nodes.size && !snap.pending) placed = true;
    crew.drawList();
    notes.paint();
    wake();
  }

  /** Parts appear one after another; many parts share the same few seconds. */
  function assemble(parts) {
    const gap = Math.min(180, 3500 / Math.max(parts.length, 1));
    parts.forEach((node, i) => effects.build(node, { delay: i * gap }));
  }

  /** Builds the whole scene again, in the order the parts first showed up. */
  function replay() {
    const parts = [...nodes.values()].sort((a, b) => a.userData.born - b.userData.born);
    for (const node of parts) effects.finish(node);
    assemble(parts);
    wake();
  }

  /** Forgets geometry, textures and materials nothing uses any more. */
  function sweep(snap) {
    const usedMeshes = new Set(snap.objects.map((o) => o.mesh));
    const shown = new Set([...nodes.values()].map((n) => n.geometry));
    for (const g of effects.using()) shown.add(g);
    for (const [key, g] of geometries) {
      if (usedMeshes.has(key) || shown.has(g)) continue;
      g.dispose();
      geometries.delete(key);
    }
    for (const [name, row] of materials) {
      if (name in snap.materials) continue;
      row.solid.dispose();
      materials.delete(name);
    }
    const usedImages = new Set([...materials.values()].map((r) => r.image));
    for (const [key, t] of textures) {
      if (usedImages.has(key)) continue;
      t.dispose();
      textures.delete(key);
    }
  }

  let gridColor = new THREE.Color(0x808080);
  function setGrid(diagonal) {
    if (grid) {
      scene.remove(grid);
      grid.geometry.dispose();
      grid.material.dispose();
    }
    const cell = 10 ** Math.round(Math.log10(diagonal / 6));
    grid = new THREE.GridHelper(cell * 40, 40, gridColor, gridColor);
    grid.material.transparent = true;
    grid.material.opacity = 0.28;
    grid.material.depthWrite = false;
    scene.add(grid);
  }

  /** Grid and highlight colors, as CSS colors the browser already resolved to rgb(). */
  function setColors({ line, highlight, agents = [] }) {
    gridColor = new THREE.Color(line);
    accent = new THREE.Color(highlight);
    crew.setPalette([accent, ...agents.map((c) => new THREE.Color(c))]);
    notes.setAccent(accent);
    if (grid) setGrid(size);
    wake();
  }

  /** Who builds this scene: [{id, name, running, parts}], the one who worked last first. */
  function setAgents(list) {
    crewList = list;
    crew.set(list, (id) => nodes.get(id));
    notes.paint();
    wake();
  }

  function dispose() {
    disposed = true;
    cancelAnimationFrame(frame);
    resizer.disconnect();
    effects.dispose();
    notes.dispose();
    bar.dispose();
    crew.dispose();
    for (const g of geometries.values()) g.dispose();
    for (const t of textures.values()) t.dispose();
    for (const r of materials.values()) r.solid.dispose();
    plain.dispose();
    wire.dispose();
    faint.dispose();
    grid?.geometry.dispose();
    grid?.material.dispose();
    env.dispose();
    pmrem.dispose();
    room.dispose();
    renderer.dispose();
    renderer.forceContextLoss(); // browsers keep only a few WebGL contexts
    canvas.remove();
  }

  setTool(tool);
  return {
    apply, setAgents, setColors, dispose, replay, showPart,
    frameAll,
    parts: () => [...nodes].map(([id, node]) => ({ id, tris: trisOf(node) })),
    focus,
    known: () => [...geometries.keys(), ...textures.keys()],
    stats: () => ({ objects: nodes.size, building: effects.count(), cursors: crew.cursors(), ...notes.state(), camera: camera.position.toArray(), rotation: camera.rotation.toArray().slice(0, 3), speed }),
  };
}

window.__duckyBlenderView = { createView };
