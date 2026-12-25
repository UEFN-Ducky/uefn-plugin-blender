/**
 * How the picture ends up looking like Blender's viewport: the scene is drawn with its true light
 * values, then turned into screen colors with Blender's own conversion (assets/live_look.py), over
 * Blender's gray background with its grid and its red and green axis lines.
 */
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { bytes } from "./dom.js";
import { hasSoftLight, softLight } from "./shader.js";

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

const PASSES = 24; // pictures averaged into one while the view rests: smooth edges and patterns

const COPY = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tScene;
void main() { gl_FragColor = min(texture2D(tScene, vUv), 1000.0); }`;

const halton = (i, base) => {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) r += (f /= base) * (i % base);
  return r - 0.5;
};

export function createLook(renderer, scene) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  let light = pmrem.fromScene(room, 0.04);
  scene.environment = light.texture;
  room.dispose();
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  const from = new THREE.Vector3(0, 1, 0);
  sun.visible = false;
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  sun.shadow.radius = 1;
  sun.shadow.bias = -0.004; // measured against EEVEE on fine detail: closer to 0 puts dots on it
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = false; // only when the model changes
  scene.add(sun, sun.target);
  const target = new THREE.WebGLRenderTarget(4, 4, { type: THREE.HalfFloatType, samples: 4 });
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
    renderer.shadowMap.needsUpdate = true;
  }

  return {
    target,
    /** Draws one frame. ``resting``: nothing changed since the last one, so it adds to it instead.
     *  True while more frames would still make the picture smoother. */
    render(camera, resting) {
      renderer.getDrawingBufferSize(size);
      if (target.width !== size.x || target.height !== size.y) {
        target.setSize(size.x, size.y);
        sum.setSize(size.x, size.y);
        resting = false;
      }
      if (!resting) passes = 0;
      if (passes >= PASSES) return false;
      uniforms.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      uniforms.eye.value.setFromMatrixPosition(camera.matrixWorld);
      if (passes) camera.setViewOffset(size.x, size.y, halton(passes, 2), halton(passes, 3), size.x, size.y);
      renderer.setRenderTarget(target);
      renderer.render(scene, camera);
      if (passes) camera.clearViewOffset();
      renderer.autoClear = passes === 0;
      copy.uniforms.tScene.value = target.texture;
      quad.material = copy;
      renderer.setRenderTarget(sum);
      renderer.render(quad, flat);
      renderer.autoClear = true;
      passes += 1;
      uniforms.tScene.value = sum.texture;
      uniforms.scale.value = 1 / passes;
      quad.material = material;
      renderer.setRenderTarget(null);
      renderer.render(quad, flat);
      return passes < PASSES;
    },
    /** The model's box, for the grid's cells and the sun's shadow. */
    fit(box) {
      box.getBoundingSphere(ball);
      uniforms.cell.value = 10 ** Math.round(Math.log10(ball.radius / 30));
      aim();
    },
    shadows() { renderer.shadowMap.needsUpdate = sun.visible; },
    /** Blender's preview light and screen colors, as the plugin's ``live_look`` gives them. */
    set({ light: l, colors: c }) {
      if (l) {
        const map = new THREE.DataTexture(halves(l), l.w, l.h, THREE.RGBAFormat, THREE.HalfFloatType);
        map.mapping = THREE.EquirectangularReflectionMapping;
        map.magFilter = map.minFilter = THREE.LinearFilter;
        map.wrapS = THREE.RepeatWrapping;
        map.needsUpdate = true;
        // Twice the size keeps mirror reflections as sharp as the picture itself.
        const large = new THREE.WebGLRenderTarget(l.w * 2, l.h * 2, { type: THREE.HalfFloatType, depthBuffer: false });
        large.texture.mapping = THREE.EquirectangularReflectionMapping;
        copy.uniforms.tScene.value = map;
        quad.material = copy;
        renderer.setRenderTarget(large);
        renderer.render(quad, flat);
        renderer.setRenderTarget(null);
        const next = pmrem.fromEquirectangular(large.texture);
        large.dispose();
        map.dispose();
        scene.environment = next.texture;
        light.dispose();
        light = next;
        l.soft.forEach((c, i) => softLight.value[i].fromArray(c));
        hasSoftLight.value = 1;
        sun.visible = Boolean(l.sun);
        if (l.sun) {
          const [x, y, z] = l.sun.from;
          from.set(x, z, -y);
          sun.color.setRGB(...l.sun.color);
          aim();
        }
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
      light.dispose();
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
