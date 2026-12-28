/**
 * The live 3D view: draws Blender snapshots (backend/live_view.py) and lets the person fly
 * around like in Unreal and leave notes on it. Look only: nothing here can reach the scene.
 * Built into ui/viewer.min.js by build.mjs; ui/boot.js loads it when the view first opens.
 */
import * as THREE from "three";
import { createBar } from "./bar.js";
import BRAND from "./brand.json";
import { createCrew } from "./crew.js";
import { createCrowd } from "./crowd.js";
import { bytes, numbers, report, safe } from "./dom.js";
import { createBuildEffects } from "./effects.js";
import { createLoader } from "./loader.js";
import { createLook } from "./look.js";
import { createNotes } from "./notes.js";
import { createPaints, imagesOf } from "./paints.js";
import { createPictures } from "./pictures.js";
import { layerName } from "./shader.js";
import * as shelf from "./shelf.js";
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
const MANY = 400; // parts of a scene that several agents build together
const SETTLE_MS = 400;
const FAILS = 3; // pictures in a row that go wrong before the view gives up
const LOADING_MS = 120; // between two pictures while shapes come in and nothing moves: loading is what counts then
const IDENTITY = "1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Numbers of two bytes for the graphics card. three.js's own Float16BufferAttribute takes the values,
 *  not their bytes: it made 14336 of 0.5, and every part with a color attribute pure white. */
const halves = (raw) => (typeof Float16Array === "undefined"
  ? Float32Array.from(numbers(Uint16Array, raw), (v) => THREE.DataUtils.fromHalfFloat(v)) : numbers(Float16Array, raw));

/** Blender's own starting cube, which nobody built. */
const untouched = ({ objects: [o, more] }) =>
  Boolean(o) && !more && o.id === "Cube" && o.materials[0] === "Material" && String(o.matrix) === IDENTITY;

/** ``chat()``: {id, name} of the chat notes go to at first. ``onSend(notes)`` delivers them.
 *  ``key``: views with the same key share their unsent notes. ``getLook(settings)``: the plugin's
 *  ``live_look``, Blender's light and screen colors. ``getShapes(keys)``: its ``live_shapes``, what the
 *  list of a headless scene only names. ``getPiece(key, at)``: its ``live_piece``, the next bytes of a
 *  mesh or picture too big for one reply. ``getHistory()``: its ``live_history``. ``onParts()``: other
 *  parts are on screen than before. ``onError(err)``: it can't draw any more, and stands still. */
let light = ""; // the person's pick, which stays for the next view; none: the scene's own light when it has one

function createView(host, { onWork, onSend, onParts, onError, chat, getLook, getShapes, getPiece, getHistory, key = "" } = {}) {
  const renderer = new THREE.WebGLRenderer({ powerPreference: "high-performance" });
  renderer.setClearColor(0x000000, 0);
  renderer.debug.checkShaderErrors = false; // it waits for the graphics card every time; paints.js looks itself
  const canvas = renderer.domElement;
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", `3D view of the ${BRAND.label} scene. Hold the right mouse button and use W A S D to fly.`);
  canvas.style.cssText = "display:block;width:100%;height:100%;outline:none;touch-action:none";
  host.appendChild(canvas);

  const scene = new THREE.Scene();
  const looks = createLook(renderer, scene, () => world.children);
  const camera = new THREE.PerspectiveCamera(60, 1, 0.01, 1000);
  camera.rotation.order = "YXZ";
  scene.add(camera);

  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2; // Blender is Z up
  world.updateMatrixWorld(true);
  scene.add(world);

  const geometries = new Map();
  const nodes = new Map(); // object id -> THREE.Mesh
  const pictures = createPictures(renderer, (key) => {
    paints.arrived(key);
    stage(); // the world may have waited for it
    wake();
  });
  const paints = createPaints({
    renderer, scene, camera, target: looks.target, pictures, many: () => (latest?.objects.length || 0) > MANY, onChange: () => wake(),
  });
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
  const effects = createBuildEffects(scene, world, (node) => crew?.color(node.userData.by) || accent, paints.simple);
  const crowd = createCrowd(world, {
    fits(node) {
      const { names, wired, back } = node.userData.wears;
      return wired || back || names.some((n) => paints.alone(n)) ? "never" : effects.on(node) ? "later" : "now";
    },
    nameOf: (node, slot) => { const { names } = node.userData.wears; return names[slot] ?? names[names.length - 1] ?? null; },
    materialOf: (name) => paints.of(name),
  });
  let together = false; // so many parts that those at rest are drawn together
  /** The part has changed, or plays: it is drawn by itself until it rests. */
  const stir = (node) => {
    crowd.free(node);
    if (together) crowd.rest(node);
  };
  let top = null; // of the model: where agents without a part wait
  crew = createCrew(host, camera, effects, {
    onWork, onGo: goTo, home: () => top, made: (id) => made.get(id) || 0,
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
      if (!lighted()) return;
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

  let building = false; // effects played in the last picture
  let failed = 0; // pictures in a row that went wrong
  /** There is a light and a first shader: the first picture waits for them, everything else goes on. */
  const lighted = () => looks.ready() && paints.usable();

  function tick(now) {
    frame = 0;
    if (disposed || !host.clientWidth) return; // hidden: the resizer wakes it up
    try {
      draw(now);
      failed = 0;
    } catch (err) {
      report(err);
      failed += 1;
      if (failed < FAILS) wake();
      else onError?.(err);
    }
  }

  function draw(now) {
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    const visible = lighted();
    const fresh = visible && paints.step();
    if (fresh?.size) {
      for (const node of nodes.values()) if (node.userData.wears.names.some((n) => fresh.has(n))) dress(node);
      crowd.dress(fresh);
      changed = true;
    }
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
      moving = building = true;
      // Shadows draw the whole scene again: in a big one they follow a moment later.
      if (now - shaded > Math.min(nodes.size / 3, 1000)) {
        shaded = now;
        looks.shadows();
      }
    } else if (building) {
      building = false;
      shaded = now;
      looks.shadows();
    }
    if (together && crowd.step(moving ? 3 : 8, now)) changed = true;
    const far = camera.position.length() + reach * 4;
    camera.near = Math.max(size / 4000, 0.0005);
    camera.far = Math.max(far, 10);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const crewed = crew.step(now, dt); // HTML over the picture: a cursor on its way needs no new picture
    notes.step();
    if (!visible) { // ``wake`` comes with the light
      if (moving || crewed) frame = requestAnimationFrame(tick);
      return;
    }
    const shining = effects.shining();
    if (busy && moving) looks.hurry(dt * 1000);
    if (busy && !moving) changed = true; // what moved is still in the last picture
    let more = false;
    const loading = left() > 0;
    if (loading && !moving && now - drawn < LOADING_MS) more = true;
    else if (changed || moving || !shining || now - drawn >= CALM_MS) {
      more = looks.render(camera, !changed && !moving, shining);
      drawn = now;
      busy = moving;
      changed = false;
    }
    if (moving || crewed || more || shining || paints.busy() || (together && crowd.busy())) frame = requestAnimationFrame(tick);
  }

  const resizer = new ResizeObserver(safe(() => {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    wake();
  }));
  resizer.observe(host);

  // --------------------------------------------------------------------- look
  let settings = {}, asked = "", again = 0;
  let plainly = false; // Blender's light isn't there (yet)
  const meanwhile = safe(async () => {
    plainly = true;
    await looks.prepared();
    if (disposed || looks.ready()) return;
    looks.plain();
    wake();
  });
  /** Blender makes each look once per PC, in a few seconds: ask until it is there. */
  function askLook() {
    const want = JSON.stringify({ ...settings, light: light === "scene" ? "studio" : light || "studio" });
    if (disposed || want === asked) return;
    asked = want;
    clearTimeout(again);
    if (!getLook) return void meanwhile();
    const ask = async () => {
      try {
        const look = await getLook(JSON.parse(want));
        if (disposed || want !== asked) return;
        if (look?.pending) again = setTimeout(ask, 1000);
        if (!look?.ok || look.pending || !look.light) return await meanwhile();
        await looks.prepared();
        if (!disposed && want === asked) setLook(look);
      } catch {
        asked = ""; // the next change of the scene asks again
        await meanwhile();
      }
    };
    ask();
  }

  let lit = "", staged = false;
  /** Lights the model with the scene's own lamps and world, or with Blender's preview light. */
  function stage() {
    if (!latest) return;
    const has = Boolean(latest.lamps?.length || latest.world);
    bar.setScene(has);
    const on = has && (!light || light === "scene");
    bar.setLight(on ? "scene" : light && light !== "scene" ? light : "studio");
    const now = on ? JSON.stringify([latest.lamps, latest.world, latest.rays, imagesOf(latest.world).map((k) => pictures.ready(k))]) : "";
    if (now === lit) return;
    lit = now;
    looks.stage(on ? { lamps: latest.lamps || [], world: latest.world, rays: latest.rays } : null, pictures.get);
    if (plainly && !looks.ready()) meanwhile(); // out of the scene's own light, into one that was never made
    if (staged === on) return;
    staged = on;
    for (const node of nodes.values()) dress(node);
  }

  function setLook(look) {
    looks.set(look);
    wake();
  }

  let warmed = false;
  /** The effects' shaders, ready before the first part builds. */
  function warm() {
    if (warmed || !looks.ready()) return;
    warmed = true;
    const { group, done } = effects.samples();
    renderer.setRenderTarget(looks.target);
    const ready = renderer.compileAsync(group, camera, scene);
    renderer.setRenderTarget(null);
    ready.catch(report).then(() => { if (!disposed) done(); }).catch(report); // then the first part of its kind waits for it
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

  /** The box of the model itself. A big plain floor or wall behind a detailed model is left out, or the
   *  model would be a speck on it. Other plain parts belong to the model: a street has few detailed ones. */
  function subject() {
    const all = new THREE.Box3(), fine = new THREE.Box3();
    for (const node of nodes.values()) {
      all.union(node.userData.box);
      if (trisOf(node) > 200) fine.union(node.userData.box);
    }
    if (fine.isEmpty()) return { all, model: all, backdrop: [] };
    const near = fine.clone().expandByScalar(fine.getSize(new THREE.Vector3()).length() * 0.35);
    const behind = (box) => ["x", "y", "z"].filter((k) => box.min[k] <= near.min[k] && box.max[k] >= near.max[k]).length > 1;
    const model = fine.clone(), backdrop = [];
    for (const node of nodes.values()) {
      const { box } = node.userData;
      if (trisOf(node) <= 200 && !near.containsBox(box) && behind(box)) backdrop.push(node);
      else model.union(box);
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
    stir(node);
    effects.build(node);
    wake();
  }

  /** Puts the camera at the part an agent is on, or at all it made once it is done. Only ever on the
   *  person's press. */
  function goTo(agent) {
    const node = crew.where(agent);
    if (!node) return;
    placed = true;
    const box = node.userData.box.clone();
    if (!crew.works(agent)) for (const n of nodes.values()) if (n.userData.by === agent) box.union(n.userData.box);
    frameBox(box);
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
  for (const [name, fn] of Object.entries(on)) canvas.addEventListener(name, safe(fn), { passive: false });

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
    Promise.resolve(canvas.requestPointerLock?.()).then(safe(freePointer), () => { /* only hidden then */ });
  }

  function freePointer() {
    if (drag || document.pointerLockElement !== canvas) return;
    leaving = true;
    document.exitPointerLock();
  }

  /** The lock is gone while the button is still down: Escape, another window came up, or the last
   *  flight's end came after the next press. */
  const onLock = safe(() => {
    if (document.pointerLockElement === canvas) return freePointer();
    const late = leaving;
    leaving = false;
    if (!drag) return;
    if (drag.button === 2 && !late) return release();
    capture();
    if (drag.button === 2) hidePointer();
  });
  document.addEventListener("pointerlockchange", onLock);

  function release() {
    if (drag && canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
    drag = null;
    freePointer();
    canvas.style.cursor = CURSORS[tool];
  }

  // ------------------------------------------------- what comes after the list
  const coming = new Map(); // key -> what the plugin said about it
  let latest = null; // the scene as it is now, shown again with every shape that arrives
  const loader = getShapes ? createLoader({
    get: getShapes,
    take(rows) {
      for (const { key, ...it } of rows) {
        if (it.later) fetchBig(key, it);
        else if (key.startsWith("img:")) pictures.add(key, it);
        else geometries.set(key, geometry(it));
      }
      render(past || latest);
    },
    missing(keys) { // tidied away meanwhile: a shape comes with the next change of its part
      for (const k of keys) if (k.startsWith("img:")) pictures.gone(k);
      render(past || latest);
    },
  }) : null;
  const here = (key) => geometries.has(key) || pictures.has(key) || coming.has(key);
  /** How much is still on its way. */
  const left = () => coming.size + (loader?.left() || 0) + (latest?.pending || 0);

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
      if (key.startsWith("img:")) pictures.add(key, { ...about, raw: all });
      else {
        let at = 0;
        const cut = (length) => all.subarray(at, at += length);
        const mesh = { ...about, pos: cut(about.verts * 12), nor: cut(about.verts * (about.layers ? 8 : 4)), idx: cut(about.tris * 12) };
        if (!about.layers && about.uv) mesh.uvs = cut(about.verts * 8);
        about.layers?.forEach((l, i) => { mesh[`layer${i}`] = cut(about.verts * l.width * (l.half ? 2 : 4)); });
        geometries.set(key, geometry(mesh));
      }
    } catch { // gone meanwhile: the scene has moved on, and its next change brings the new one
      if (key.startsWith("img:")) pictures.gone(key);
    }
    coming.delete(key);
    if (past || latest) safe(render)(past || latest);
  }

  /** Asks for what the list names and is not here: pictures first, so no part waits long for its
   *  colors, then the shapes from the middle of the scene outwards. */
  function fetchMissing() {
    const { objects } = latest, keys = new Set([...Object.values(latest.materials).flatMap(imagesOf), ...imagesOf(latest.world)]);
    const middle = [12, 13, 14].map((i) => objects.map((o) => o.matrix[i]).sort((a, b) => a - b)[objects.length >> 1]);
    const far = new Map(objects.map((o) => [o, Math.hypot(...middle.map((m, i) => o.matrix[12 + i] - m))]));
    for (const o of objects.filter((o) => !geometries.has(o.mesh)).sort((a, b) => far.get(a) - far.get(b))) keys.add(o.mesh);
    for (const k of keys) {
      const shape = shelf.shape(k), picture = shelf.picture(k);
      if (shape) geometries.set(k, shape);
      else if (picture) pictures.add(k, picture);
      if (here(k)) keys.delete(k);
    }
    loader.want([...keys, ...loader.waiting().filter((k) => !keys.has(k))]);
  }

  // -------------------------------------------------------------------- scene
  function geometry(mesh) {
    const raw = (name) => (typeof mesh[name] === "string" ? bytes(mesh[name]) : mesh[name]);
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(numbers(Float32Array, raw("pos")), 3));
    // A run from before the plugin's update has coarser ones.
    g.setAttribute("normal", new THREE.BufferAttribute(numbers(mesh.layers ? Int16Array : Int8Array, raw("nor")), 4, true));
    if (mesh.uvs?.length) g.setAttribute("uv", new THREE.BufferAttribute(numbers(Float32Array, raw("uvs")), 2));
    (mesh.layers || []).forEach(({ names, width, half }, i) => {
      const data = new THREE.BufferAttribute(half ? halves(raw(`layer${i}`)) : numbers(Float32Array, raw(`layer${i}`)), width);
      for (const [kind, name] of names) g.setAttribute(layerName(kind, name), data);
    });
    g.setIndex(new THREE.BufferAttribute(numbers(Uint32Array, raw("idx")), 1));
    for (const [start, count, slot] of mesh.groups) g.addGroup(start, count, slot);
    g.computeBoundingBox();
    g.computeBoundingSphere();
    return g;
  }

  /** The materials a part wears now. Blender falls back to the last slot when a face names one that is gone. */
  function dress(node) {
    const { names, wired, back } = node.userData.wears;
    const list = names.map((n) => paints.of(n));
    for (const { materialIndex: i } of node.geometry.groups) while (list.length <= i) list.push(list[list.length - 1] || paints.of(null));
    effects.dress(node, back && !staged ? list.map(() => faint) : wired ? list.map(() => wire) : list);
  }

  const wire = new THREE.MeshBasicMaterial({ color: 0x888888, wireframe: true, transparent: true, opacity: 0.35 });

  const faint = new THREE.MeshBasicMaterial({ color: 0x888888, transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide });

  /** Shows one snapshot, and builds what is new or changed in front of the person. */
  function apply(snap) {
    if (snap.lean) {
      patch(snap);
      guess();
      fetchMissing();
    } else {
      if (untouched(snap)) snap = { ...snap, objects: [] };
      for (const [key, img] of Object.entries(snap.images)) if (img.later) fetchBig(key, img); else pictures.add(key, img);
      for (const [key, mesh] of Object.entries(snap.meshes)) if (mesh.later) fetchBig(key, mesh); else geometries.set(key, geometry(mesh));
      latest = { ...snap, images: {}, meshes: {} };
    }
    time.changed();
    if (!past) render(latest); // the time-lapse goes on; its end shows this
  }

  /** A headless scene comes as a list once, and after that only what is different from it. A part that
   *  is as it was stays the very same row, so ``render`` can pass it over. */
  function patch(snap) {
    const had = latest?.rows || new Map();
    let rows, { materials } = snap;
    if (snap.from) {
      rows = new Map(had);
      for (const id of snap.gone) rows.delete(id);
      for (const o of snap.set) rows.set(o.id, o);
      materials = { ...latest.materials, ...snap.materials };
      for (const name of snap.unused) delete materials[name];
    } else {
      const same = (a, b) => a && a.mesh === b.mesh && a.by === b.by && a.tool === b.tool && a.wire === b.wire && String(a.matrix) === String(b.matrix) && String(a.materials) === String(b.materials);
      rows = new Map(snap.objects.map((o) => [o.id, same(had.get(o.id), o) ? had.get(o.id) : o]));
    }
    latest = { ...snap, rows, objects: [...rows.values()], materials, set: null };
  }

  let past = null; // the moment of the time-lapse on screen, as a snapshot
  let caughtUp = false; // what was built before the person opened the view is all here
  const made = new Map(); // agent -> how many parts of it are on screen

  function credit(node, by) {
    const was = node.userData.by;
    if (was === by) return;
    if (was !== undefined) made.set(was, made.get(was) - 1);
    if (by !== undefined) made.set(by, (made.get(by) || 0) + 1);
    node.userData.by = by;
  }

  /** Puts a snapshot on screen whose geometry is here. ``quiet``: at once, without building anything.
   *  The view opens on the model as it is now: only what is made from then on builds itself. */
  function render(snap, quiet) {
    if (!past && !caughtUp) {
      quiet = true;
      caughtUp = !left();
    }
    paints.set(snap.materials);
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
      if (!g || (node?.userData.row === o && node.geometry === g)) continue; // its geometry is on its way, or it is as it was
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
      stir(node);
      const reshaped = old && old.geometry !== g;
      if (reshaped) effects.finish(node);
      node.geometry = g;
      node.userData.row = o;
      node.userData.wears = { names: o.materials, wired: o.wire, back: node.userData.wears?.back || false };
      dress(node);
      const moved = node.userData.stamp !== stamp;
      if (moved || reshaped) {
        credit(node, crew.idOf(o.by) ?? crew.owner(o.id, crewList));
        crew.worked(node.userData.by, node);
        if (moved) effects.finish(node);
        node.userData.stamp = stamp;
        node.matrix.fromArray(o.matrix);
        node.matrixWorldNeedsUpdate = true;
        node.updateMatrixWorld(true);
        node.userData.box = g.boundingBox.clone().applyMatrix4(node.matrixWorld);
        shaded = 0;
        if (!old) added.push(node);
        else if (quiet) continue;
        else if (reshaped) effects.build(node, { from: old });
        else effects.move(node, old.matrix);
      }
    }
    if (first) added.sort((a, b) => a.userData.box.min.y - b.userData.box.min.y); // from the ground up
    if (!quiet) assemble(added);
    for (const [id, node] of nodes) {
      if (live.has(id)) continue;
      shaded = 0;
      effects.finish(node);
      crew.forget(node);
      if (!quiet) effects.vanish(node);
      credit(node, undefined);
      crowd.forget(node);
      world.remove(node);
      nodes.delete(id);
    }
    if (!left() || !settled) settle();
    else due ||= setTimeout(safe(settle), SETTLE_MS);
    wake();
  }

  let due = 0; // the next ``settle`` while shapes keep coming
  let settled = false;
  let shaded = -1; // when the shadows were last taken; 0: they are out of date

  /** What depends on all parts together. It goes over the whole scene, so not with every shape. */
  function settle() {
    clearTimeout(due);
    due = 0;
    if (disposed) return;
    settled = nodes.size > 0;
    if (!left() && !past && !time.state().open) sweep(latest); // the time-lapse may start again
    const { all, model, backdrop } = subject();
    top = model.isEmpty() ? null : model.getCenter(new THREE.Vector3()).setY(model.max.y);
    // A studio floor must not hide parts laid out under or behind it.
    const behind = new Set(backdrop);
    for (const node of nodes.values()) {
      const { wears } = node.userData;
      if (wears.back === behind.has(node)) continue;
      wears.back = !wears.back;
      dress(node);
      stir(node);
    }
    if (!together && nodes.size > MANY) {
      together = true;
      for (const node of nodes.values()) crowd.rest(node);
    }
    if (!model.isEmpty()) {
      reach = Math.max(all.getSize(new THREE.Vector3()).length(), 0.01);
      size = Math.max(model.getSize(new THREE.Vector3()).length(), 0.01);
      looks.fit(model);
    }
    if (!shaded) {
      shaded = performance.now();
      looks.shadows();
    }
    if (!placed && !touched) arrive(model);
    if (nodes.size && !left()) placed = true;
    if (!left()) warm();
    crew.drawList();
    notes.paint();
    onParts?.();
    wake();
  }

  let guessed = null; // the ball around the places of all parts, which the camera looks at so far

  /** Where the parts will be is known before their shapes: the camera looks there from the start. */
  function guess() {
    if (placed || touched || guessed || latest.objects.length < 8) return;
    const box = new THREE.Box3(), p = new THREE.Vector3();
    for (const { matrix: m } of latest.objects) box.expandByPoint(p.set(m[12], m[14], -m[13]));
    const wide = box.getSize(p).length();
    if (wide < 1e-3) return;
    size = reach = wide;
    frameBox(box);
    guessed = box.getBoundingSphere(new THREE.Sphere());
  }

  function arrive(model) {
    if (!guessed) return frameAll();
    if (left() || model.isEmpty()) return;
    const ball = model.getBoundingSphere(new THREE.Sphere());
    if (ball.center.distanceTo(guessed.center) + Math.abs(ball.radius - guessed.radius) > ball.radius * 0.3) frameBox(model, true);
  }

  // --------------------------------------------------------------- time-lapse
  const time = createTimeline(bar.bottom, {
    async load() {
      const got = getHistory && latest ? await getHistory() : null;
      if (!got?.ok || !got.events || disposed) return [];
      const now = new Set(latest.objects.map((o) => o.id));
      const steps = stepsOf(got.events, (id) => now.has(id));
      story = got.materials;
      const wanted = new Set(steps.flatMap((s) => (s.o ? [s.o.mesh, ...s.o.materials.flatMap((n) => story[n]?.images || [])] : [])));
      const missing = [...wanted].filter((k) => got.blobs[k] && !here(k));
      // Old shapes come next to the playing, the first ones first.
      let all;
      if (latest.lean && loader) {
        loader.want([...new Set([...loader.waiting(), ...missing])]);
        all = new Promise((done) => {
          const look = setInterval(() => { if (disposed || !loader.left()) { clearInterval(look); done(); } }, 100);
        });
      } else {
        const mine = missing.length ? (fetching = {}) : fetching;
        const next = async () => {
          for (let k = missing.shift(); k && !disposed && mine === fetching; k = missing.shift()) await fetchBig(k, got.blobs[k]);
        };
        all = Promise.all([next(), next(), next(), next()]);
      }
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
    for (const node of parts) {
      effects.finish(node);
      stir(node);
    }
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
    pictures.sweep(new Set([...paints.sweep(snap.materials), ...imagesOf(latest?.world)]));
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
    clearTimeout(due);
    cancelAnimationFrame(frame);
    resizer.disconnect();
    loader?.dispose();
    time.dispose();
    effects.dispose();
    notes.dispose();
    bar.dispose();
    crew.dispose();
    if (latest?.lean) shelf.put(geometries, pictures.kept());
    for (const g of geometries.values()) g.dispose(); // on the graphics card; the shelf keeps the numbers
    crowd.dispose();
    pictures.dispose();
    paints.dispose();
    wire.dispose();
    faint.dispose();
    looks.dispose();
    renderer.dispose();
    renderer.forceContextLoss(); // browsers keep only a few WebGL contexts
    canvas.remove();
  }

  setTool(tool);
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
    unknown: () => paints.unknown(),
    /** ``tool``: what made the part ("Bob", "Blender"), when the scene says so. */
    parts: () => [...nodes].map(([id, node]) => {
      const { tool } = node.userData.row;
      return { id, tris: trisOf(node), ...(tool && { tool }) };
    }),
    focus,
    known: () => [...geometries.keys(), ...pictures.keys(), ...coming.keys()],
    /** How much of the scene is here, from 0 to 1. */
    loaded: () => (left() ? nodes.size / Math.max(latest?.objects.length || 0, nodes.size, 1) : 1),
    stats: () => ({ objects: nodes.size, coming: coming.size + (loader?.left() || 0), building: effects.count(), cursors: crew.cursors(), ...notes.state(), time: time.state(), light: staged ? "scene" : light || "studio", owed: looks.owed(), less: looks.less(), exact: paints.ready(), drawn: drawn > 0, ...crowd.count(), camera: camera.position.toArray(), rotation: camera.rotation.toArray().slice(0, 3), speed }),
  };
}

window[BRAND.global] = { createView };
