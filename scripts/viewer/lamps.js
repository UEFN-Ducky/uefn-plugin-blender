/**
 * The scene's own lamps, lit the way EEVEE does it: every lamp is a shining rectangle or disk, so
 * it shows as a strip on glossy paint, and its shadows get softer with distance. Works in every
 * material of the view, through three's own light code.
 */
import * as THREE from "three";
import { RectAreaLightTexturesLib } from "three/examples/jsm/lights/RectAreaLightTexturesLib.js";

const MAX = 12; // lamps drawn; the strongest ones
const TILES = 64; // shadow pictures, shared by all lamps
const POINTS = 16; // of one lamp: each is the shadow from another point of it
const ATLAS = 4096;
const BALL = 0, SPOT = 1, SUN = 2, FLAT = 3, ROUND = 4;

const rows = () => ({ value: Array.from({ length: MAX }, () => new THREE.Vector4()) });

/** Every lit material reads these. ``lampData``: how light spreads over rough surfaces, and where each shadow was taken from. */
export const lampUniforms = {
  lampCount: { value: 0 }, lampGrid: { value: 1 }, lampSeed: { value: 0 },
  lampAt: rows(), lampX: rows(), lampY: rows(), lampWay: rows(), lampColor: rows(), lampMore: rows(),
  lampData: { value: null }, lampShadow: { value: null },
};

const PARS = /* glsl */ `
#define LAMPS ${MAX}
uniform int lampCount;
uniform float lampGrid, lampSeed;
uniform vec4 lampAt[LAMPS]; // place, kind
uniform vec4 lampX[LAMPS]; // half its width, a spot's edge
uniform vec4 lampY[LAMPS]; // half its height, how sharp that edge is
uniform vec4 lampWay[LAMPS]; // where it shines, size of a shadow pixel
uniform vec4 lampColor[LAMPS]; // brightness, for reflections only
uniform vec4 lampMore[LAMPS]; // for surfaces, first shadow, how many, 1 / how far it reaches squared
uniform highp sampler2D lampData;
uniform highp sampler2DShadow lampShadow;
const vec2 LAMP_RING[8] = vec2[8](vec2(0.70710678, -0.70710678), vec2(0.0, -1.0), vec2(-0.70710678, -0.70710678), vec2(-1.0, 0.0),
  vec2(-0.70710678, 0.70710678), vec2(0.0, 1.0), vec2(0.70710678, 0.70710678), vec2(1.0, 0.0));

// How much of a round light of this size and height is above the horizon (Snyder's area light integral).
float lampAbove(float size, float up) {
  size = clamp(size, 0.0, 0.9999);
  float s = sqrt(size), low = sqrt(1.0 - size), side = sqrt(max(1.0 - up * up, 1e-9));
  if (up >= s) return size * up;
  if (up <= -s) return 0.0;
  float g = asin(min(low / side, 1.0)), c = cos(g);
  float a = -2.0 * side * low * c + 1.57079633 - g + sin(g) * c;
  float b = up * (c * sqrt(max(size - c * c, 0.0)) + size * asin(min(c / s, 1.0)));
  return max(up >= 0.0 ? size * up + (a - b) / 3.14159265 : (a + b) / 3.14159265, 0.0);
}
float lampFills(mat3 m, vec3 c, vec3 x, vec3 y, bool ring) {
  int by = ring ? 1 : 2;
  float s = ring ? 1.0539 : 1.41421356;
  vec3 sum = vec3(0.0), last = normalize(m * (c + (x * LAMP_RING[8 - by].x + y * LAMP_RING[8 - by].y) * s));
  for (int i = 0; i < 8; i += by) {
    vec3 next = normalize(m * (c + (x * LAMP_RING[i].x + y * LAMP_RING[i].y) * s));
    sum += LTC_EdgeVectorFormFactor(last, next);
    last = next;
  }
  float size = length(sum);
  return size > 0.0 ? lampAbove(size, sum.z / size) : 0.0;
}
mat3 lampTurn(vec3 n, vec3 v) {
  vec3 a = v - n * dot(v, n);
  a = dot(a, a) > 1e-8 ? normalize(a) : normalize(cross(n, abs(n.x) < 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0)));
  return transpose(mat3(a, -cross(n, a), n));
}
void lampRough(vec3 n, vec3 v, float rough, out mat3 m, out vec2 f) {
  vec2 uv = LTC_Uv(n, v, rough) * vec2(0.5, 64.0 / 66.0);
  vec4 t = textureLod(lampData, uv, 0.0);
  f = textureLod(lampData, uv + vec2(0.5, 0.0), 0.0).xy;
  m = mat3(vec3(t.x, 0.0, t.y), vec3(0.0, 1.0, 0.0), vec3(t.z, 0.0, t.w));
}
float lampLit(int i, vec3 p, vec3 n) {
  int first = int(lampMore[i].y), many = int(lampMore[i].z);
  if (many == 0) return 1.0;
  float sum = 0.0, cell = 1.0 / lampGrid, edge = 1.5 / ${ATLAS}.0 * lampGrid;
  float turn = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + lampSeed) * 6.2831853;
  float c = cos(turn), s = sin(turn);
  for (int k = 0; k < many; k++) {
    int t = first + k;
    ivec2 at = ivec2((t % 32) * 4, 64 + t / 32);
    mat4 m = mat4(texelFetch(lampData, at, 0), texelFetch(lampData, at + ivec2(1, 0), 0), texelFetch(lampData, at + ivec2(2, 0), 0), texelFetch(lampData, at + ivec2(3, 0), 0));
    float far = lampAt[i].w == ${SUN}.0 ? 1.0 : (m * vec4(p, 1.0)).w;
    vec4 q = m * vec4(p + n * far * lampWay[i].w * 1.6, 1.0);
    vec3 e = q.xyz / q.w;
    if (q.w <= 0.0 || e.x < 0.0 || e.y < 0.0 || e.x > 1.0 || e.y > 1.0) { sum += 1.0; continue; }
    float r = (0.35 + float(k) / float(many)) * edge, a = float(k) * 2.3999632;
    vec2 o = vec2(cos(a), sin(a)) * r, u = clamp(e.xy + vec2(o.x * c - o.y * s, o.x * s + o.y * c), edge, 1.0 - edge);
    int g = int(lampGrid);
    sum += texture(lampShadow, vec3((vec2(t % g, t / g) + u) * cell, min(e.z, 1.0)));
  }
  return sum / float(many);
}
void lampsShine(vec3 p, vec3 n, vec3 v, vec3 coatN, PhysicalMaterial material, inout ReflectedLight light) {
  mat3 turn = lampTurn(n, v), m;
  vec2 f;
  lampRough(n, v, material.roughness, m, f);
  vec3 shine = material.specularColorBlended * f.x + (material.specularF90 - material.specularColorBlended) * f.y;
  mat3 rough = m * turn;
  #ifdef USE_CLEARCOAT
    lampRough(coatN, v, material.clearcoatRoughness, m, f);
    vec3 coat = material.clearcoatF0 * f.x + (material.clearcoatF90 - material.clearcoatF0) * f.y;
    mat3 coated = m * lampTurn(coatN, v);
  #endif
  for (int i = 0; i < lampCount; i++) {
    float kind = lampAt[i].w;
    vec3 c = kind == ${SUN}.0 ? -lampWay[i].xyz : lampAt[i].xyz - p, x = lampX[i].xyz, y = lampY[i].xyz;
    float on = 1.0;
    if (kind >= ${FLAT}.0) { if (dot(c, lampWay[i].xyz) >= 0.0) continue; }
    else if (kind < ${SUN}.0) { // a ball looks like a disk from everywhere
      vec3 z = normalize(c), up = abs(z.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      if (kind == ${SPOT}.0) {
        on = clamp((dot(-z, lampWay[i].xyz) - lampX[i].w) * lampY[i].w, 0.0, 1.0);
        on = on * on * (3.0 - 2.0 * on);
        if (on == 0.0) continue;
      }
      float r = max(lampX[i].x, length(c) * 0.004);
      on *= lampX[i].x * lampX[i].x / (r * r);
      x = normalize(cross(up, z)) * r;
      y = cross(z, x);
    }
    if (kind != ${SUN}.0) { // EEVEE lets a lamp end where it is too weak to matter
      float past = dot(c, c) * lampMore[i].w, left = clamp(1.0 - past * past, 0.0, 1.0);
      if (left == 0.0) continue;
      on *= left * left;
    }
    bool ring = kind != ${FLAT}.0;
    float surface = lampFills(turn, c, x, y, ring), mirror = lampFills(rough, c, x, y, ring);
    #ifdef USE_CLEARCOAT
      float glaze = lampFills(coated, c, x, y, ring);
      if (surface + mirror + glaze <= 0.0) continue;
    #else
      if (surface + mirror <= 0.0) continue;
    #endif
    vec3 got = lampColor[i].rgb * (on * lampLit(i, p, n));
    light.directDiffuse += got * lampMore[i].x * surface * material.diffuseContribution;
    light.directSpecular += got * lampColor[i].w * mirror * shine;
    #ifdef USE_CLEARCOAT
      clearcoatSpecularDirect += got * lampColor[i].w * glaze * coat;
    #endif
  }
}
`;

const chunk = THREE.ShaderChunk;
chunk.lights_physical_pars_fragment += PARS;
chunk.lights_fragment_begin += /* glsl */ `
#ifdef STANDARD
  if (lampCount > 0) {
    mat3 toWorldAgain = mat3(viewMatrix);
    #ifdef USE_CLEARCOAT
      vec3 lampCoatN = geometryClearcoatNormal * toWorldAgain;
    #else
      vec3 lampCoatN = vec3(0.0);
    #endif
    lampsShine(cameraPosition + geometryPosition * toWorldAgain, geometryNormal * toWorldAgain, geometryViewDir * toWorldAgain, lampCoatN, material, reflectedLight);
  }
#endif
`;
THREE.Material.prototype.onBeforeCompile = function join(shader) {
  if (this.isMeshStandardMaterial) Object.assign(shader.uniforms, lampUniforms);
};

const halton = (i, base) => {
  let f = 1, r = 0;
  for (; i > 0; i = Math.floor(i / base)) r += (f /= base) * (i % base);
  return r;
};

export function createLamps(renderer, scene) {
  RectAreaLightTexturesLib.init();
  const { LTC_FLOAT_1: one, LTC_FLOAT_2: two } = RectAreaLightTexturesLib;
  const table = new Float32Array(128 * 66 * 4);
  for (let y = 0; y < 64; y++) {
    table.set(one.image.data.subarray(y * 256, y * 256 + 256), y * 512);
    table.set(two.image.data.subarray(y * 256, y * 256 + 256), y * 512 + 256);
  }
  renderer.extensions.has("OES_texture_float_linear");
  const data = new THREE.DataTexture(table, 128, 66, THREE.RGBAFormat, THREE.FloatType);
  data.magFilter = data.minFilter = THREE.LinearFilter;
  data.needsUpdate = true;
  let atlas = null;
  /** The shadows' own memory: 64 MB while the scene has lamps, next to nothing without. */
  function room(size) {
    if (atlas?.width === size) return;
    drop();
    const depth = new THREE.DepthTexture(size, size, THREE.UnsignedIntType);
    depth.compareFunction = THREE.LessEqualCompare;
    depth.magFilter = depth.minFilter = THREE.LinearFilter;
    atlas = new THREE.WebGLRenderTarget(size, size, { depthTexture: depth, format: THREE.RedFormat });
    lampUniforms.lampShadow.value = depth;
    renderer.setRenderTarget(atlas);
    renderer.clear();
    renderer.setRenderTarget(null);
  }
  function drop() {
    atlas?.depthTexture.dispose();
    atlas?.dispose();
    atlas = null;
  }
  const casting = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, colorWrite: false, polygonOffset: true, polygonOffsetFactor: 1.5, polygonOffsetUnits: 2 });
  lampUniforms.lampData.value = data;
  room(4);
  const eye = { wide: new THREE.PerspectiveCamera(), flat: new THREE.OrthographicCamera() };
  for (const c of Object.values(eye)) c.layers.set(1);
  const ball = new THREE.Sphere(new THREE.Vector3(), 1);
  const half = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  let lamps = [], owed = [], order = [];

  /** One lamp of a snapshot in the view's own space (Y up). */
  function read(l) {
    const m = new THREE.Matrix4().makeRotationX(-Math.PI / 2).multiply(new THREE.Matrix4().fromArray(l.matrix));
    const x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3(), at = new THREE.Vector3().setFromMatrixPosition(m);
    m.extractBasis(x, y, z);
    const scale = [x.length(), y.length()];
    const way = z.clone().normalize().negate();
    x.normalize();
    y.normalize();
    const out = { at, way, x, y, shadow: l.shadow, diffuse: l.diffuse, shine: l.shine, reach: 1 / Math.max(l.reach || 1e12, 1e-9), edge: 0, sharp: 0 };
    let bright = 1;
    if (l.type === "AREA") {
      const w = Math.max(l.size[0] * scale[0], 1e-3), h = Math.max(l.size[1] * scale[1], 1e-3), area = w * h * (l.round ? Math.PI / 4 : 1);
      Object.assign(out, { kind: l.round ? ROUND : FLAT, w: w / 2, h: h / 2 });
      bright = 1 / (Math.PI * (l.even === false ? 1 : area));
    } else if (l.type === "SUN") {
      const r = Math.max(Math.tan(Math.min(l.angle, 3) / 2), 0.004);
      Object.assign(out, { kind: SUN, w: r, h: r });
      bright = 1 / (Math.PI * r * r);
    } else {
      const r = Math.max(l.radius, 1e-3);
      Object.assign(out, { kind: l.type === "SPOT" ? SPOT : BALL, w: r, h: r });
      bright = 1 / (4 * Math.PI ** 2 * r * r);
      if (l.type === "SPOT") {
        out.edge = Math.cos(l.cone / 2);
        out.sharp = 1 / Math.max((1 - out.edge) * l.blend, 1e-4);
      }
    }
    out.color = l.power.map((p) => p * bright);
    out.power = Math.max(...l.power);
    return out;
  }

  function place() {
    const u = lampUniforms;
    let next = 0;
    const share = Math.max(1, Math.min(POINTS, Math.floor(TILES / Math.max(lamps.filter((l) => l.shadow).length, 1))));
    lamps.forEach((l, i) => {
      const far = l.kind === SUN ? 1 : Math.max(l.at.distanceTo(ball.center), 1e-6);
      const wide = Math.max(l.w, l.h) / far;
      l.first = next;
      l.many = !l.shadow ? 0 : Math.min(share, wide < 0.01 ? 1 : wide < 0.06 ? 6 : POINTS);
      next += l.many;
      u.lampAt.value[i].set(l.at.x, l.at.y, l.at.z, l.kind);
      const x = l.kind < SUN ? new THREE.Vector3(l.w, 0, 0) : l.x.clone().multiplyScalar(l.w), y = l.y.clone().multiplyScalar(l.h);
      u.lampX.value[i].set(x.x, x.y, x.z, l.edge);
      u.lampY.value[i].set(y.x, y.y, y.z, l.sharp);
      u.lampColor.value[i].set(...l.color, l.shine);
      u.lampMore.value[i].set(l.diffuse, l.first, l.many, l.reach);
    });
    u.lampGrid.value = Math.ceil(Math.sqrt(Math.max(next, 1)));
    order = [];
    for (let k = 0; k < POINTS; k++) lamps.forEach((l, i) => { if (k < l.many) order.push([i, k]); });
    lamps.forEach((l, i) => u.lampWay.value[i].set(l.way.x, l.way.y, l.way.z, aim(l, 0).pixel));
  }

  /** The camera at one point of a lamp, looking at the model. */
  function aim(l, k) {
    const tile = Math.floor(ATLAS / lampUniforms.lampGrid.value);
    let a = halton(k + 1, 2) * 2 - 1, b = halton(k + 1, 3) * 2 - 1;
    if (l.many === 1) a = b = 0;
    else if (l.kind !== FLAT) {
      const r = Math.sqrt((k + 0.5) / l.many), t = k * 2.3999632;
      a = Math.cos(t) * r;
      b = Math.sin(t) * r;
    }
    const reach = ball.radius * 1.02;
    if (l.kind === SUN) {
      const c = eye.flat, from = l.way.clone().negate().addScaledVector(l.x, a * l.w).addScaledVector(l.y, b * l.h).normalize();
      c.position.copy(ball.center).addScaledVector(from, reach * 2);
      c.up.set(0, 1, 0);
      if (Math.abs(from.y) > 0.99) c.up.set(1, 0, 0);
      c.lookAt(ball.center);
      c.left = c.bottom = -reach;
      c.right = c.top = reach;
      c.near = reach * 0.5;
      c.far = reach * 3.5;
      c.updateProjectionMatrix();
      c.updateMatrixWorld(true);
      return { camera: c, pixel: (2 * reach) / tile };
    }
    const c = eye.wide, at = l.at.clone(), toward = ball.center.clone().sub(at), far = toward.length();
    let x = l.x, y = l.y;
    if (l.kind < SUN) {
      const z = toward.clone().normalize();
      x = new THREE.Vector3().crossVectors(Math.abs(z.y) < 0.99 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0), z).normalize();
      y = new THREE.Vector3().crossVectors(z, x);
    }
    at.addScaledVector(x, a * l.w).addScaledVector(y, b * l.h);
    const inside = far < reach * 1.05;
    const way = inside && l.kind !== BALL ? l.way.clone() : inside ? new THREE.Vector3(0, -1, 0) : ball.center.clone().sub(at);
    const from = at.distanceTo(ball.center);
    c.position.copy(at);
    c.up.set(0, 1, 0);
    if (Math.abs(way.clone().normalize().y) > 0.99) c.up.set(1, 0, 0);
    c.lookAt(at.clone().add(way));
    c.fov = inside ? 150 : Math.min(THREE.MathUtils.radToDeg(2 * Math.asin(Math.min(reach / from, 1))), 150);
    c.aspect = 1;
    c.near = inside ? reach * 0.01 : Math.max(from - reach, reach * 0.01);
    c.far = from + reach;
    c.updateProjectionMatrix();
    c.updateMatrixWorld(true);
    return { camera: c, pixel: (2 * Math.tan(THREE.MathUtils.degToRad(c.fov / 2))) / tile };
  }

  const matrix = new THREE.Matrix4();
  function draw([i, k]) {
    const l = lamps[i], t = l.first + k, grid = lampUniforms.lampGrid.value, tile = ATLAS / grid;
    const { camera } = aim(l, k);
    matrix.copy(half).multiply(camera.projectionMatrix).multiply(camera.matrixWorldInverse);
    matrix.toArray(table, 64 * 512 + t * 16);
    atlas.viewport.set((t % grid) * tile, Math.floor(t / grid) * tile, tile, tile);
    atlas.scissor.copy(atlas.viewport);
    atlas.scissorTest = true;
    renderer.setRenderTarget(atlas);
    renderer.clear(false, true, false);
    renderer.render(scene, camera);
  }

  return {
    set(list) {
      const all = list.map(read).filter((l) => l.power > 0).sort((a, b) => b.power - a.power);
      lamps = all.slice(0, MAX);
      lampUniforms.lampCount.value = lamps.length;
      room(lamps.length ? ATLAS : 4);
      place();
      owed = [...order];
    },
    fit(sphere) {
      if (ball.equals(sphere)) return;
      ball.copy(sphere);
      place();
      owed = [...order];
    },
    /** The model changed: its shadows are taken again, a few with every picture. */
    stale() { owed = [...order]; },
    /** Takes some of the shadows that are owed; true when the picture changed with it. */
    step(casters) {
      if (!owed.length) return false;
      let tris = 0;
      for (const o of casters) {
        const list = Array.isArray(o.material) ? o.material : [o.material];
        if (o.castShadow && list.some((m) => !m.transparent && !m.wireframe)) {
          o.layers.enable(1);
          tris += o.geometry.index ? o.geometry.index.count / 3 : 0;
        } else o.layers.disable(1);
      }
      const { autoClear } = renderer, dress = scene.overrideMaterial, start = performance.now();
      renderer.autoClear = false;
      scene.overrideMaterial = casting;
      let drawn = 0;
      do {
        draw(owed.shift());
        drawn += tris;
      } while (owed.length && drawn < 12e6 && performance.now() - start < 5);
      scene.overrideMaterial = dress;
      renderer.autoClear = autoClear;
      renderer.setRenderTarget(null);
      data.needsUpdate = true;
      return true;
    },
    owed: () => owed.length,
    dispose() {
      lampUniforms.lampCount.value = 0;
      lampUniforms.lampData.value = lampUniforms.lampShadow.value = null;
      drop();
      data.dispose();
      casting.dispose();
    },
  };
}
