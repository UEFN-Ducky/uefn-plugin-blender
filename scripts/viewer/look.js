/**
 * How the picture ends up looking like Blender's viewport: the scene is drawn with its true light
 * values, then turned into screen colors with Blender's own conversion (assets/live_look.py), over
 * Blender's gray background with its grid and its red and green axis lines.
 */
import * as THREE from "three";
import { bytes } from "./dom.js";
import { OVER, overUniforms } from "./effects.js";
import { createLamps, lampUniforms } from "./lamps.js";
import { createRays } from "./rays.js";
import { hasSoftLight, softLight } from "./shader.js";
import { createWorld } from "./world.js";

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

const FRAGMENT = /* glsl */ `
precision highp sampler3D;
varying vec2 vUv;
uniform sampler2D tScene;
uniform float scale;
uniform sampler3D tCube;
uniform float cubeSize, cubeLow, cubeHigh, cell;
uniform bool hasCube;
uniform mat4 unproject;
uniform vec3 eye;
#define saturate(a) clamp(a, 0.0, 1.0)
${THREE.ShaderChunk.tonemapping_pars_fragment.replace("uniform float toneMappingExposure;", "const float toneMappingExposure = 1.0;")}

vec3 shown(vec3 c) {
  if (!hasCube) return pow(AgXToneMapping(max(c, 0.0)), vec3(1.0 / 2.2)); // until Blender's own is there
  vec3 t = (log2(max(c, 0.0) + exp2(cubeLow)) - cubeLow) / (cubeHigh - cubeLow);
  return texture(tCube, (clamp(t, 0.0, 1.0) * (cubeSize - 1.0) + 0.5) / cubeSize).rgb;
}
vec3 at(float depth) {
  vec4 p = unproject * vec4(vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}
float line(float v, float w, float every) {
  return 1.0 - smoothstep(0.0, 1.0, abs(fract(v / every - 0.5) - 0.5) * every / max(w, 1e-9) - 0.2);
}
void main() {
  vec3 back = vec3(0.2392);
  vec3 dir = normalize(at(1.0) - eye);
  float t = -eye.y / (abs(dir.y) < 1e-6 ? 1e-6 : dir.y);
  vec3 p = eye + dir * t;
  vec2 w = fwidth(p.xz);
  if (t > 0.0) {
    float wide = max(w.x, w.y), slope = smoothstep(0.0, 0.12, abs(dir.y));
    vec3 lines = back;
    for (int i = 0; i < 3; i++) { // finer lines fade out where they would turn into a gray mush
      float every = cell * pow(10.0, float(i));
      float on = max(line(p.x, w.x, every), line(p.z, w.y, every)) * smoothstep(2.0, 14.0, every / wide);
      lines = mix(lines, vec3(0.3294), on * (i == 0 ? 0.45 : 0.9) * slope);
    }
    float x = 1.0 - smoothstep(0.4, 1.4, abs(p.z) / w.y), y = 1.0 - smoothstep(0.4, 1.4, abs(p.x) / w.x);
    lines = mix(lines, vec3(0.70, 0.20, 0.28), x * max(slope, 0.35));
    lines = mix(lines, vec3(0.45, 0.65, 0.12), y * max(slope, 0.35));
    back = lines;
  }
  vec4 s = texture2D(tScene, vUv) * scale;
  gl_FragColor = vec4(back * (1.0 - min(s.a, 1.0)) + shown(s.rgb), 1.0);
}`;

/** How wide every light of a view is. Shaders are made for one size of the surroundings and one number of
 *  lamps: a light that differs in either makes all of them again. */
function around(renderer) {
  const gl = renderer.getContext(), info = gl.getExtension("WEBGL_debug_renderer_info");
  const card = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : "");
  return /SwiftShader|llvmpipe|Basic Render/i.test(card) ? 256 : 2048; // with no graphics card the big one takes 10 s
}

const PREPARE_MS = 5000;
const PASSES = 24; // pictures averaged into one while the view rests: smooth edges and patterns
const PASSES_RAYS = 64; // the rays need more of them

const COPY = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tScene;
void main() { gl_FragColor = min(texture2D(tScene, vUv), 1000.0); }`;

const halton = (i, base) => {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) r += (f /= base) * (i % base);
  return r - 0.5;
};

/** The world's brightest spot as a lamp of the scene, in Blender's axes. */
function sunLamp({ from, color }) {
  const x = new THREE.Vector3().crossVectors(Math.abs(from.z) < 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0), from).normalize();
  const matrix = new THREE.Matrix4().makeBasis(x, new THREE.Vector3().crossVectors(from, x), from).toArray();
  return { type: "SUN", power: color, matrix, angle: 0.00918, diffuse: 1, shine: 1, shadow: true };
}

/** ``casters()``: the parts of the model, for the lamps' shadows. */
export function createLook(renderer, scene, casters) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const early = [...(renderer.info.programs || [])]; // what the first light needs
  let light = null;
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  const from = new THREE.Vector3(0, 1, 0);
  const lamps = createLamps(renderer, scene), wide = around(renderer);
  const world = createWorld(renderer, pmrem, wide);
  scene.add(world.back);
  let preview = null; // Blender's preview light: {texture, soft, sun}
  let own = null; // the scene's own world and lamps, the same way
  let staged = false; // the scene is shown in its own light
  sun.intensity = 0; // out, but there: see ``around``
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  sun.shadow.radius = 1;
  sun.shadow.bias = -0.004; // measured against EEVEE on fine detail: closer to 0 puts dots on it
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // only when the model changes
  scene.add(sun, sun.target);
  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(4, 4, THREE.UnsignedIntType) });
  const sum = new THREE.WebGLRenderTarget(4, 4, {
    type: renderer.extensions.has("EXT_float_blend") ? THREE.FloatType : THREE.HalfFloatType, depthBuffer: false,
  });
  const copy = new THREE.ShaderMaterial({
    uniforms: { tScene: { value: null } }, vertexShader: VERTEX, fragmentShader: COPY,
    depthTest: false, depthWrite: false, toneMapped: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, transparent: true,
  });
  let passes = 0;
  const uniforms = {
    scale: { value: 1 },
    tScene: { value: target.texture }, tCube: { value: null }, hasCube: { value: false },
    cubeSize: { value: 2 }, cubeLow: { value: -12 }, cubeHigh: { value: 8 }, cell: { value: 1 },
    unproject: { value: new THREE.Matrix4() }, eye: { value: new THREE.Vector3() },
  };
  const material = new THREE.ShaderMaterial({ uniforms, vertexShader: VERTEX, fragmentShader: FRAGMENT, depthTest: false, depthWrite: false, toneMapped: false });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  quad.frustumCulled = false;
  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const size = new THREE.Vector2();
  const rays = createRays(renderer, quad, flat, VERTEX);
  const halves = (row) => new Uint16Array(bytes(row.data).buffer);
  const ball = new THREE.Sphere(new THREE.Vector3(), 1);

  function aim() {
    sun.target.position.copy(ball.center);
    sun.position.copy(ball.center).addScaledVector(from, ball.radius * 2);
    const c = sun.shadow.camera;
    c.left = c.bottom = -ball.radius;
    c.right = c.top = ball.radius;
    c.near = ball.radius * 0.5;
    c.far = ball.radius * 3.5;
    c.updateProjectionMatrix();
    renderer.shadowMap.needsUpdate = sun.intensity > 0;
  }

  /** The finished picture on the screen, with the shimmer over it. */
  function show(camera, shining) {
    quad.material = material;
    renderer.setRenderTarget(null);
    renderer.render(quad, flat);
    if (!shining) return;
    overUniforms.fxDepth.value = target.depthTexture;
    overUniforms.fxReach.value.set(camera.near, camera.far);
    const { mask } = camera.layers;
    camera.layers.set(OVER);
    renderer.autoClear = false;
    renderer.render(scene, camera);
    renderer.autoClear = true;
    camera.layers.mask = mask;
  }

  /** Puts the light that was picked on the scene. */
  function shine() {
    const now = staged && own ? own : preview;
    scene.environment = now?.texture || light?.texture || null;
    hasSoftLight.value = now ? 1 : 0;
    now?.soft.forEach((c, i) => softLight.value[i].fromArray(c));
    world.back.visible = now === own && Boolean(own);
    lamps.set(world.back.visible ? own.lamps : []);
    rays.use(world.back.visible ? own.rays : null);
    sun.intensity = now === preview && now?.sun ? 1 : 0;
    if (sun.intensity) {
      const [x, y, z] = now.sun.from;
      from.set(x, z, -y);
      sun.color.setRGB(...now.sun.color);
    }
    aim();
  }

  return {
    target,
    /** There is light to see by. Shaders made before would all be made again for it. */
    ready: () => Boolean(scene.environment),
    /** Waits, without holding up the page, until a light can be put on. */
    async prepared() {
      const end = performance.now() + PREPARE_MS;
      while (performance.now() < end && !early.every((p) => p.isReady())) await new Promise((done) => setTimeout(done, 15));
    },
    /** A plain bright room: until Blender made its own light, or when it can't. */
    plain() {
      const rows = 8, data = new Float32Array(wide * rows * 4);
      for (let i = 0; i < data.length; i++) data[i] = i % 4 === 3 ? 1 : 0.12 + 0.1 * Math.floor(i / 4 / wide);
      const map = new THREE.DataTexture(data, wide, rows, THREE.RGBAFormat, THREE.FloatType);
      map.mapping = THREE.EquirectangularReflectionMapping;
      map.needsUpdate = true;
      light?.dispose();
      light = pmrem.fromEquirectangular(map);
      map.dispose();
      shine();
    },
    /** The scene's own world and lamps (backend/live_view.py ``lighting``); null: Blender's preview light. */
    stage(set, picture) {
      staged = Boolean(set);
      if (set) {
        own = { ...world.set(set.world || { color: [0, 0, 0] }, picture), lamps: [...set.lamps], rays: set.rays };
        if (own.sun) own.lamps.push(sunLamp(own.sun));
      }
      shine();
    },
    hurry: (ms) => { if (rays.on()) rays.hurry(ms); },
    less: () => rays.less(),
    /** Shadows still to be taken. */
    owed: () => lamps.owed(),
    /** Draws one frame. ``resting``: nothing changed since the last one, so it adds to it instead.
     *  ``shining``: a shimmer goes over it. True while more frames would still make the picture smoother. */
    render(camera, resting, shining) {
      renderer.getDrawingBufferSize(size);
      if (target.width !== size.x || target.height !== size.y) {
        target.setSize(size.x, size.y);
        sum.setSize(size.x, size.y);
        resting = false;
      }
      if (lamps.step(casters())) resting = false;
      if (!resting) passes = 0;
      const all = rays.on() ? PASSES_RAYS : PASSES;
      if (passes >= all) {
        if (shining) show(camera, true);
        return false;
      }
      rays.aim(passes);
      lampUniforms.lampSeed.value = (passes * 0.618034) % 1;
      uniforms.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      uniforms.eye.value.setFromMatrixPosition(camera.matrixWorld);
      if (passes) camera.setViewOffset(size.x, size.y, halton(passes, 2), halton(passes, 3), size.x, size.y);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      if (passes) camera.clearViewOffset();
      renderer.autoClear = passes === 0;
      copy.uniforms.tScene.value = target.texture;
      quad.material = !passes && rays.on() ? rays.flow(target.texture, target.depthTexture, camera) : copy;
      renderer.setRenderTarget(sum);
      renderer.render(quad, flat);
      renderer.autoClear = true;
      passes += 1;
      uniforms.tScene.value = sum.texture;
      uniforms.scale.value = 1 / passes;
      rays.keep(sum.texture, target.depthTexture, 1 / passes, camera, size.x, size.y);
      show(camera, shining);
      return passes < all || lamps.owed() > 0;
    },
    /** The model's box, for the grid's cells and the sun's shadow. */
    fit(box) {
      const next = box.getBoundingSphere(new THREE.Sphere());
      if (next.equals(ball)) return;
      ball.copy(next);
      uniforms.cell.value = 10 ** Math.round(Math.log10(ball.radius / 30));
      aim();
      lamps.fit(ball);
    },
    shadows() {
      renderer.shadowMap.needsUpdate = sun.intensity > 0;
      lamps.stale();
    },
    /** Blender's preview light and screen colors, as the plugin's ``live_look`` gives them. */
    set({ light: l, colors: c }) {
      if (l) {
        const map = new THREE.DataTexture(halves(l), l.w, l.h, THREE.RGBAFormat, THREE.HalfFloatType);
        map.mapping = THREE.EquirectangularReflectionMapping;
        map.magFilter = map.minFilter = THREE.LinearFilter;
        map.wrapS = THREE.RepeatWrapping;
        map.needsUpdate = true;
        // Twice the size keeps mirror reflections as sharp as the picture itself.
        const large = new THREE.WebGLRenderTarget(wide, wide / 2, { type: THREE.HalfFloatType, depthBuffer: false });
        large.texture.mapping = THREE.EquirectangularReflectionMapping;
        copy.uniforms.tScene.value = map;
        quad.material = copy;
        renderer.setRenderTarget(large);
        renderer.render(quad, flat);
        renderer.setRenderTarget(null);
        const next = pmrem.fromEquirectangular(large.texture);
        large.dispose();
        map.dispose();
        light?.dispose();
        light = next;
        preview = { texture: next.texture, soft: l.soft, sun: l.sun };
        shine();
      }
      if (c) {
        uniforms.tCube.value?.dispose();
        const cube = new THREE.Data3DTexture(halves(c), c.size, c.size, c.size);
        cube.format = THREE.RGBAFormat;
        cube.type = THREE.HalfFloatType;
        cube.magFilter = cube.minFilter = THREE.LinearFilter;
        cube.needsUpdate = true;
        uniforms.tCube.value = cube;
        uniforms.cubeSize.value = c.size;
        uniforms.cubeLow.value = c.low;
        uniforms.cubeHigh.value = c.high;
        uniforms.hasCube.value = true;
      }
    },
    dispose() {
      light?.dispose();
      lamps.dispose();
      world.dispose();
      rays.dispose();
      target.depthTexture.dispose();
      pmrem.dispose();
      sun.dispose();
      target.dispose();
      sum.dispose();
      copy.dispose();
      uniforms.tCube.value?.dispose();
      quad.geometry.dispose();
      material.dispose();
    },
  };
}
