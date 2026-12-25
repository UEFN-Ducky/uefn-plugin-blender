/**
 * The live 3D view: draws Blender snapshots (backend/live_view.py) and lets the person fly
 * around like in Unreal and leave notes on it. Look only: nothing here can reach the scene.
 * Built into ui/viewer.min.js by build.mjs; ui/boot.js loads it when the view first opens.
 */
import * as THREE from "three";
import { createBar } from "./bar.js";
import { createCrew } from "./crew.js";
import { bytes } from "./dom.js";
import { createBuildEffects } from "./effects.js";
import { createLook } from "./look.js";
import { createNotes } from "./notes.js";
import { graphMaterial, layerName } from "./shader.js";
import { createTimeline, stepsOf } from "./timeline.js";

const MOVE = {
  KeyW: [0, 0, -1], ArrowUp: [0, 0, -1], KeyS: [0, 0, 1], ArrowDown: [0, 0, 1],
  KeyA: [-1, 0, 0], ArrowLeft: [-1, 0, 0], KeyD: [1, 0, 0], ArrowRight: [1, 0, 0],
};
const LIFT = { KeyE: 1, KeyQ: -1 };
const TOOL_KEYS = { KeyV: "select", KeyH: "hand", KeyC: "comment" };
const CURSORS = { select: "default", hand: "grab", comment: "crosshair" };
const CLICK_PX = 5; // a press that moves less than this is a click on a part, not a drag
const LOOK = 0.0032;
const CALM_MS = 30; // with only a shimmer going on, about 30 pictures a second spare the PC
const IDENTITY = "1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Blender's own starting cube, which nobody built. */
const untouched = ({ objects: [o, more] }) =>
  Boolean(o) && !more && o.id === "Cube" && o.materials[0] === "Material" && String(o.matrix) === IDENTITY;

/** ``chat()``: {id, name} of the chat notes go to at first. ``onSend(notes)`` delivers them.
 *  ``key``: views with the same key share their unsent notes. ``getLook(settings)``: the plugin's
 *  ``live_look``, Blender's light and screen colors. ``getPiece(key, at)``: its ``live_piece``, the
 *  next bytes of a mesh or picture too big for one reply. ``getHistory()``: its ``live_history``. */
let light = ""; // the person's pick, which stays for the next view; none: the scene's own light when it has one

function createView(host, { onWork, onSend, chat, getLook, getPiece, getHistory, key = "" } = {}) {
  const renderer = new THREE.WebGLRenderer({ powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "3D view of the Blender scene. Hold the right mouse button and use W A S D to fly.");
  canvas.style.cssText = "display:block;width:100%;height:100%;outline:none;touch-action:none";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const looks = createLook(renderer, scene, () => nodes.values());
  const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 1000);
  camera.rotation.order = "YXZ";
  scene.add(camera);

  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2; // Blender is Z up
  world.updateMatrixWorld(true);
  scene.add(world);

  const geometries = new Map();
  const textures = new Map();
  const copies = new WeakMap(); // texture -> the same picture with other wrapping
  const materials = new Map(); // name -> {json, quick, exact, ready}
  const quickOf = new WeakMap(); // an exact material -> its simple stand-in
  const nodes = new Map(); // object id -> THREE.Mesh
  const plain = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.6, side: THREE.DoubleSide });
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
  const effects = createBuildEffects(scene, world, (node) => crew?.color(node.userData.by) || accent, (m) => quickOf.get(m) || m);
  let top = null; // of the model: where agents without a part wait
  crew = createCrew(host, camera, effects, {
    onWork, onGo: goTo, home: () => top,
    made: (id) => [...nodes.values()].filter((n) => n.userData.by === id).length,
  });
  let tool = "select";
  const focus = () => canvas.focus({ preventScroll: true });
  const bar = createBar(host, {
    onTool: (id) => { setTool(id); focus(); },
    onFit: () => { frameAll(); focus(); },
    onReplay: () => time.open(),
    onSpeed: setSpeed,
    light: light || "studio",
    onLight: (name) => { light = name; stage(); askLook(); wake(); },
  });
  const notes = createNotes(host, bar, {
    camera, world, canvas, key, chat, wake, look, onSend,
    find: (id) => nodes.get(id),
    maker: (node) => crew.name(node.userData.by),
    people: () => crew.people(),
    draw: () => {
      camera.updateMatrixWorld();
      looks.render(camera);
    },
  });

  // ------------------------------------------------------------------ drawing
  let frame = 0;
  let last = 0;
  let drawn = 0;
  let busy = false; // the last picture had something moving in it
  let changed = true; // since the last frame: the picture starts over instead of getting smoother
  function wake() {
    changed = true;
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
    if (effects.step(now)) {
      moving = true;
      looks.shadows();
    }
    const far = camera.position.length() + reach * 4;
    camera.near = Math.max(size / 4000, 0.0005);
    camera.far = Math.max(far, 10);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const crewed = crew.step(now, dt); // HTML over the picture: a cursor on its way needs no new picture
    notes.step();
    const shining = effects.shining();
    if (busy && moving) looks.hurry(dt * 1000);
    if (busy && !moving) changed = true; // what moved is still in the last picture
    let more = false;
    if (changed || moving || !shining || now - drawn >= CALM_MS) {
      more = looks.render(camera, !changed && !moving, shining);
      drawn = now;
      busy = moving;
      changed = false;
    }
    if (moving || crewed || more || shining) frame = requestAnimationFrame(tick);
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

  // --------------------------------------------------------------------- look
  let settings = {}, asked = "", again = 0;
  /** Blender makes each look once per PC, in a few seconds: ask until it is there. */
  function askLook() {
    const want = JSON.stringify({ ...settings, light: light === "scene" ? "studio" : light || "studio" });
    if (!getLook || disposed || want === asked) return;
    asked = want;
    clearTimeout(again);
    const ask = () => getLook(JSON.parse(want)).then((look) => {
      if (disposed || want !== asked) return;
      if (look?.pending) again = setTimeout(ask, 1000);
      else if (look?.ok) {
        setLook(look);
      }
    }, () => { asked = ""; }); // the next change of the scene asks again
    ask();
  }

  let lit = "", staged = false;
  /** Lights the model with the scene's own lamps and world, or with Blender's preview light. */
  function stage() {
    const has = Boolean(latest?.lamps?.length || latest?.world);
    bar.setScene(has);
    const on = has && (!light || light === "scene");
    bar.setLight(on ? "scene" : light && light !== "scene" ? light : "studio");
    const images = latest?.world?.images || [];
    const now = on ? JSON.stringify([latest.lamps, latest.world, latest.rays, images.map((k) => textures.get(k)?.version)]) : "";
    if (now === lit) return;
    lit = now;
    looks.stage(on ? { lamps: latest.lamps || [], world: latest.world, rays: latest.rays } : null, picture);
    if (staged === on) return;
    staged = on;
    for (const node of nodes.values()) dress(node);
  }

  function setLook(look) {
    looks.set(look);
    warm();
    wake();
  }

  /** The effects' shaders, ready before the first part builds. They depend on the light. */
  function warm() {
    const { group, done } = effects.samples();
    renderer.setRenderTarget(looks.target);
    const ready = renderer.compileAsync(group, camera, scene);
    renderer.setRenderTarget(null);
    ready.finally(() => { if (!disposed) done(); });
  }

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
    const parts = [...nodes.values()].filter((n) => !n.userData.wears.back); // not the studio around it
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
      capture();
      if (e.button === 2) hidePointer();
      else if (tool === "hand" || e.button !== 0) canvas.style.cursor = "grabbing";
    },
    pointermove: (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.movementX, dy = e.movementY;
      if (!dx && !dy) return;
      drag.far += Math.abs(dx) + Math.abs(dy);
      if (drag.button === 0 && tool !== "hand" && drag.far < CLICK_PX) return;
      if (drag.button !== 2) canvas.style.cursor = "grabbing";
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

  /** Keeps a drag that leaves the canvas. A locked pointer can't be captured (the browser throws),
   *  and stays on the canvas by itself. */
  function capture() {
    if (document.pointerLockElement) return;
    try { canvas.setPointerCapture(drag.id); } catch { /* let go already */ }
  }

  let leaving = false; // the browser takes a moment to give the pointer back

  /** Flying: the pointer is gone, can't hit a screen edge, and is back where it was pressed after. */
  function hidePointer() {
    canvas.style.cursor = "none";
    Promise.resolve(canvas.requestPointerLock?.()).then(freePointer, () => { /* only hidden then */ });
  }

  function freePointer() {
    if (drag || document.pointerLockElement !== canvas) return;
    leaving = true;
    document.exitPointerLock();
  }

  /** The lock is gone while the button is still down: Escape, another window came up, or the last
   *  flight's end came after the next press. */
  function onLock() {
    if (document.pointerLockElement === canvas) return freePointer();
    const late = leaving;
    leaving = false;
    if (!drag) return;
    if (drag.button === 2 && !late) return release();
    capture();
    if (drag.button === 2) hidePointer();
  }
  document.addEventListener("pointerlockchange", onLock);

  function release() {
    if (drag && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
    drag = null;
    freePointer();
    canvas.style.cursor = CURSORS[tool];
  }

  // ------------------------------------------------------- what comes in pieces
  const coming = new Map(); // key -> what the plugin said about it
  let latest = null; // the last snapshot, shown again once a big part of it is here

  /** Fetches a mesh of millions of triangles, or a huge picture, next to everything else. */
  async function fetchBig(key, about) {
    if (coming.has(key) || !getPiece) return;
    coming.set(key, about);
    try {
      const all = new Uint8Array(about.size);
      for (let at = 0; at < about.size;) {
        const got = await getPiece(key, at);
        if (disposed) return;
        if (!got?.ok || !got.data) throw new Error(got?.error || "That part is gone");
        const part = bytes(got.data);
        all.set(part, at);
        at += part.length;
      }
      if (key.startsWith("img:")) textures.set(key, texture({ ...about, raw: all }));
      else {
        let at = 0;
        const cut = (length) => all.buffer.slice(at, at += length);
        const mesh = { ...about, pos: cut(about.verts * 12), nor: cut(about.verts * (about.layers ? 8 : 4)), idx: cut(about.tris * 12) };
        if (!about.layers && about.uv) mesh.uvs = cut(about.verts * 8);
        about.layers?.forEach((l, i) => { mesh[`layer${i}`] = cut(about.verts * l.width * (l.half ? 2 : 4)); });
        geometries.set(key, geometry(mesh));
      }
      coming.delete(key);
      worn = null; // a material may have waited for this picture
      if (past || latest) render(past || latest);
    } catch {
      coming.delete(key); // gone meanwhile: the scene has moved on, and its next change brings the new one
    }
  }
  const buffer = (data) => (typeof data === "string" ? bytes(data).buffer : data);

  // -------------------------------------------------------------------- scene
  function geometry(mesh) {
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(new Float32Array(buffer(mesh.pos)), 3));
    const nor = buffer(mesh.nor); // a run from before the plugin's update has coarser ones
    g.setAttribute("normal", new THREE.BufferAttribute(mesh.layers ? new Int16Array(nor) : new Int8Array(nor), 4, true));
    if (mesh.uvs) g.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(buffer(mesh.uvs)), 2));
    (mesh.layers || []).forEach(({ names, width, half }, i) => {
      const raw = buffer(mesh[`layer${i}`]);
      const data = half ? new THREE.Float16BufferAttribute(new Uint16Array(raw), width) : new THREE.BufferAttribute(new Float32Array(raw), width);
      for (const [kind, name] of names) g.setAttribute(layerName(kind, name), data);
    });
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(buffer(mesh.idx)), 1));
    for (const [start, count, slot] of mesh.groups) g.addGroup(start, count, slot);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  function texture(img) {
    const t = img.half ? new THREE.DataTexture(new Uint16Array((img.raw || bytes(img.data)).slice().buffer), img.w, img.h, THREE.RGBAFormat, THREE.HalfFloatType)
      : img.file ? new THREE.Texture() : new THREE.DataTexture(bytes(img.rgba), img.w, img.h);
    if (img.file && !img.half) {
      createImageBitmap(new Blob([img.raw || bytes(img.data)]), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" }).then((bitmap) => {
        if (disposed) return bitmap.close();
        t.image = bitmap; // its copies share the same source
        for (const c of [t, ...(copies.get(t) || [])]) c.needsUpdate = true;
        stage();
        wake();
      }, () => { /* a broken picture stays black */ });
      t.flipY = false;
      t.premultiplyAlpha = false;
    }
    t.colorSpace = img.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 16;
    if (!img.file || img.half) t.needsUpdate = true;
    return t;
  }

  /** One picture with the wrapping and filter a node asks for; all of them share the pixels. */
  function picture(key, wrapping, nearest) {
    const base = textures.get(key);
    if (!base) return null;
    const known = [base, ...(copies.get(base) || [])].find((c) => c.wrapS === wrapping && (c.magFilter === THREE.NearestFilter) === nearest);
    if (known) return known;
    const loaded = base.version > 0, t = base.clone();
    if (!loaded) t.version = 0; // nothing to upload before the picture is there
    t.wrapS = t.wrapT = wrapping;
    if (nearest) t.magFilter = THREE.NearestFilter;
    copies.set(base, [...(copies.get(base) || []), t]);
    return t;
  }

  function setMaterial(name, m) {
    const images = m.images || (m.image ? [m.image] : []);
    const json = JSON.stringify(m) + images.map((k) => textures.has(k));
    const old = materials.get(name);
    if (old?.json === json) return;
    const quick = new THREE.MeshStandardMaterial({ side: THREE.DoubleSide });
    const row = { json, images, quick, exact: null, ready: false };
    materials.set(name, row);
    const top = m.graph?.surface ? m.graph.nodes[m.graph.surface.n].i : [];
    const fixed = (k, other) => { const v = top.find((i) => i.k === k)?.v; return typeof v === "number" ? v : other; };
    quick.color.setRGB(...m.color);
    quick.metalness = fixed("Metallic", m.metal);
    quick.roughness = fixed("Roughness", m.rough);
    if (m.glow) quick.emissive.setRGB(...m.glow);
    quick.map = m.image ? textures.get(m.image) || null : null;
    quick.opacity = clamp(m.alpha * fixed("Alpha", 1), 0.05, 1);
    quick.transparent = quick.opacity < 0.999;
    quick.depthWrite = !quick.transparent;
    if (old) forget(old);
    if (!m.graph || images.some((k) => coming.has(k))) return; // a big picture is still on its way
    row.exact = graphMaterial(m, picture);
    quickOf.set(row.exact, quick);
    compiling.push(row);
  }

  function forget(row) {
    row.gone = true;
    row.quick.dispose();
    row.exact?.dispose();
  }

  /** Exact shaders compile next to the drawing; until one is ready its simple stand-in shows. */
  const compiling = [];
  function compile() {
    const rows = compiling.splice(0).filter((r) => !r.gone);
    if (!rows.length) return;
    const samples = new THREE.Group(), shape = new THREE.PlaneGeometry(1, 1);
    for (const r of rows) samples.add(new THREE.Mesh(shape, r.exact));
    renderer.setRenderTarget(looks.target);
    const done = renderer.compileAsync(samples, camera, scene);
    renderer.setRenderTarget(null);
    done.then(() => {
      if (disposed) return;
      for (const r of rows) r.ready = true;
      for (const node of nodes.values()) dress(node);
      wake();
    }).finally(() => shape.dispose());
  }

  /** The materials a part wears now. Blender falls back to the last slot when a face names one that is gone. */
  function dress(node) {
    const { names, wired, back } = node.userData.wears;
    const list = names.map((n) => {
      const row = n && materials.get(n);
      return row ? (row.ready ? row.exact : row.quick) : plain;
    });
    for (const { materialIndex: i } of node.geometry.groups) while (list.length <= i) list.push(list[list.length - 1] || plain);
    effects.dress(node, back && !staged ? list.map(() => faint) : wired ? list.map(() => wire) : list);
  }

  const wire = new THREE.MeshBasicMaterial({ color: 0x888888, wireframe: true, transparent: true, opacity: 0.35 });

  const faint = new THREE.MeshBasicMaterial({ color: 0x888888, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide });

  /** Shows one snapshot, and builds what is new or changed in front of the person. */
  function apply(snap) {
    if (untouched(snap)) snap = { ...snap, objects: [] };
    time.changed();
    for (const [key, img] of Object.entries(snap.images)) if (img.later) fetchBig(key, img); else textures.set(key, texture(img));
    for (const [key, mesh] of Object.entries(snap.meshes)) if (mesh.later) fetchBig(key, mesh); else geometries.set(key, geometry(mesh));
    latest = { ...snap, images: {}, meshes: {} };
    if (!past) render(latest); // the time-lapse goes on; its end shows this
  }

  let past = null; // the moment of the time-lapse on screen, as a snapshot
  let worn = null; // the materials that are set up
  let caughtUp = false; // what was built before the person opened the view is all here

  /** Puts a snapshot on screen whose geometry is here. ``quiet``: at once, without building anything.
   *  The view opens on the model as it is now: only what is made from then on builds itself. */
  function render(snap, quiet) {
    if (!past && !caughtUp) {
      quiet = true;
      caughtUp = !snap.pending && !coming.size;
    }
    if (worn !== snap.materials) for (const [name, m] of Object.entries(snap.materials)) setMaterial(name, m);
    worn = snap.materials;
    if (snap.view) settings = snap.view;
    stage();
    askLook();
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
        node.castShadow = node.receiveShadow = true;
        world.add(node);
        nodes.set(o.id, node);
        node.userData.born = born++;
        node.userData.id = o.id;
      }
      const reshaped = old && old.geometry !== g;
      if (reshaped) effects.finish(node);
      node.geometry = g;
      node.userData.wears = { names: o.materials, wired: o.wire, back: false };
      dress(node);
      const moved = node.userData.stamp !== stamp;
      if (moved || reshaped) {
        node.userData.by = crew.idOf(o.by) ?? crew.owner(o.id, crewList);
        crew.worked(node.userData.by, node);
        if (moved) effects.finish(node);
        node.userData.stamp = stamp;
        node.matrix.fromArray(o.matrix);
        node.matrixWorldNeedsUpdate = true;
        node.updateMatrixWorld(true);
        node.userData.box = g.boundingBox.clone().applyMatrix4(node.matrixWorld);
        if (!old) added.push(node);
        else if (quiet) continue;
        else if (reshaped) effects.build(node, { from: old });
        else effects.move(node, old.matrix);
      }
    }
    if (first) added.sort((a, b) => a.userData.box.min.y - b.userData.box.min.y); // from the ground up
    if (!quiet) assemble(added);
    let gone = false;
    for (const [id, node] of nodes) {
      if (live.has(id)) continue;
      gone = true;
      effects.finish(node);
      crew.forget(node);
      if (!quiet) effects.vanish(node);
      world.remove(node);
      nodes.delete(id);
    }
    if (!past && !time.state().open) sweep(snap); // the time-lapse may start again

    const { all, model, backdrop } = subject();
    top = model.isEmpty() ? null : model.getCenter(new THREE.Vector3()).setY(model.max.y);
    // A studio floor must not hide parts laid out under or behind it.
    for (const node of backdrop) {
      node.userData.wears.back = true;
      dress(node);
    }
    if (added.length || gone) looks.shadows();
    if (!model.isEmpty()) {
      reach = Math.max(all.getSize(new THREE.Vector3()).length(), 0.01);
      const next = Math.max(model.getSize(new THREE.Vector3()).length(), 0.01);
      size = next;
      looks.fit(model);
    }
    if (!placed && !touched) frameAll();
    if (nodes.size && !snap.pending && !coming.size) placed = true;
    crew.drawList();
    notes.paint();
    compile();
    wake();
  }

  // --------------------------------------------------------------- time-lapse
  const time = createTimeline(bar.bottom, {
    async load() {
      const got = getHistory && latest ? await getHistory() : null;
      if (!got?.ok || !got.events) return [];
      const now = new Set(latest.objects.map((o) => o.id));
      const steps = stepsOf(got.events, (id) => now.has(id));
      story = got.materials;
      const wanted = new Set(steps.flatMap((s) => (s.o ? [s.o.mesh, ...s.o.materials.flatMap((n) => story[n]?.images || [])] : [])));
      const missing = [...wanted].filter((k) => got.blobs[k] && !geometries.has(k) && !textures.has(k));
      // Old shapes come next to the playing, the first ones first, a few at a time.
      const mine = missing.length ? (fetching = {}) : fetching;
      const next = async () => {
        for (let k = missing.shift(); k && !disposed && mine === fetching; k = missing.shift()) await fetchBig(k, got.blobs[k]);
      };
      const all = Promise.all([next(), next(), next(), next()]);
      await Promise.race([all, new Promise((done) => setTimeout(done, 4000))]);
      return steps;
    },
    show(objects, quiet) {
      past = { objects, materials: story, images: {}, meshes: {}, view: latest?.view };
      render(past, quiet);
    },
    live(quiet) {
      past = null;
      if (!time.state().open) fetching = null;
      if (latest) render(latest, quiet);
    },
    onEmpty: () => replay(),
  });
  let story = {}; // the materials of the time-lapse
  let fetching = null; // the load that may still fetch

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
      forget(row);
      materials.delete(name);
    }
    const usedImages = new Set([...materials.values()].flatMap((r) => r.images).concat(latest?.world?.images || []));
    for (const [key, t] of textures) {
      if (usedImages.has(key)) continue;
      drop(t);
      textures.delete(key);
    }
  }

  function drop(t) {
    for (const c of [t, ...(copies.get(t) || [])]) c.dispose();
    t.image?.close?.();
  }

  /** Highlight and agent colors, as CSS colors the browser already resolved to rgb(). */
  function setColors({ highlight, agents = [] }) {
    accent = new THREE.Color(highlight);
    crew.setPalette([accent, ...agents.map((c) => new THREE.Color(c))]);
    notes.setAccent(accent);
    wake();
  }

  /** Who builds this scene: [{id, name, running, parts}], the one who worked last first. */
  function setAgents(list) {
    crewList = list;
    crew.set(list, (id) => nodes.get(id));
    notes.paint();
    wake();
  }

  /** Everyone on this build, from the app: {team, helpers} as crew.js takes them. */
  function setTeam(now) {
    crew.setTeam(now);
    wake();
  }

  function dispose() {
    disposed = true;
    drag = null;
    freePointer();
    document.removeEventListener("pointerlockchange", onLock);
    clearTimeout(again);
    cancelAnimationFrame(frame);
    resizer.disconnect();
    time.dispose();
    effects.dispose();
    notes.dispose();
    bar.dispose();
    crew.dispose();
    for (const g of geometries.values()) g.dispose();
    for (const t of textures.values()) drop(t);
    for (const r of materials.values()) forget(r);
    plain.dispose();
    wire.dispose();
    faint.dispose();
    looks.dispose();
    renderer.dispose();
    renderer.forceContextLoss(); // browsers keep only a few WebGL contexts
    canvas.remove();
  }

  setTool(tool);
  warm();
  return {
    apply, setAgents, setTeam, setColors, dispose, replay, showPart,
    frameAll,
    setLook,
    /** Where the person is in the scene, to come back to with a new view (null: they never moved). */
    spot: () => (touched ? { at: camera.position.toArray(), turn: camera.rotation.toArray().slice(0, 3), speed } : null),
    goBack(spot) {
      if (!spot) return;
      placed = touched = true;
      camera.position.fromArray(spot.at);
      camera.rotation.set(...spot.turn);
      setSpeed(spot.speed);
    },
    /** Puts the camera at a place, looking at another (for checks against Blender's own pictures). */
    camera(at, target) {
      placed = touched = true;
      camera.position.fromArray(at);
      camera.lookAt(...target);
      wake();
    },
    /** Nodes the exact shaders could only approximate, per material. */
    unknown: () => Object.fromEntries([...materials].filter(([, r]) => r.exact?.userData.graph.unknown.length).map(([n, r]) => [n, r.exact.userData.graph.unknown])),
    parts: () => [...nodes].map(([id, node]) => ({ id, tris: trisOf(node) })),
    focus,
    known: () => [...geometries.keys(), ...textures.keys(), ...coming.keys()],
    stats: () => ({ objects: nodes.size, coming: coming.size, building: effects.count(), cursors: crew.cursors(), ...notes.state(), time: time.state(), light: staged ? "scene" : light || "studio", owed: looks.owed(), less: looks.less(), exact: [...materials.values()].filter((r) => r.ready).length, camera: camera.position.toArray(), rotation: camera.rotation.toArray().slice(0, 3), speed }),
  };
}

window.__duckyBlenderView = { createView };
