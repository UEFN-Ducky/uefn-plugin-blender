/**
 * Things mirror and shade each other the way EEVEE's raytracing does it: a ray goes over the last
 * picture and its depths; what it meets there is the reflection, and what it misses is the world.
 * Each picture sends other rays, and the pictures of a resting view add up to a clean one.
 */
import * as THREE from "three";
import { lampUniforms } from "./lamps.js";

const own = {
  rayOn: { value: 0 }, rayPass: { value: 0 }, rayThick: { value: 0.2 }, raySteps: { value: 16 },
  rayPast: { value: null }, rayView: { value: new THREE.Matrix4() },
};
Object.assign(lampUniforms, own);

THREE.ShaderChunk.envmap_physical_pars_fragment = `uniform float rayOn;\n${THREE.ShaderChunk.envmap_physical_pars_fragment}`; // comes first
THREE.ShaderChunk.lights_physical_pars_fragment += /* glsl */ `
uniform float rayPass, rayThick;
uniform int raySteps;
uniform highp sampler2D rayPast; // the last picture: light, and how far away
uniform mat4 rayView;
float rayDice(float k) {
  vec2 p = floor(gl_FragCoord.xy) + k * vec2(47.0, 17.0);
  vec3 step = vec3(0.81917251, 0.67104361, 0.54970048); // the three numbers of a ray never move in step
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))) + rayPass * step[int(k) % 3] + k * 0.38196601);
}
vec4 rayMeets(vec3 p, vec3 d, float dice) {
  vec4 a = rayView * vec4(p, 1.0), b = rayView * vec4(d, 0.0);
  if (a.w <= 0.0 || abs(a.x) >= a.w || abs(a.y) >= a.w) return vec4(0.0);
  float far = 1e4 * a.w;
  vec4 room = vec4(a.w - a.x, a.w + a.x, a.w - a.y, a.w + a.y), loss = vec4(b.x - b.w, -b.x - b.w, b.y - b.w, -b.y - b.w);
  for (int i = 0; i < 4; i++) if (loss[i] > 0.0) far = min(far, room[i] / loss[i]);
  if (b.w < 0.0) far = min(far, a.w * 0.98 / -b.w);
  vec4 e = a + b * far;
  vec2 size = vec2(textureSize(rayPast, 0));
  float last = 0.0, lastW = a.w;
  for (int i = 0; i < raySteps; i++) {
    float k = (float(i) + 0.15 + 0.85 * dice) / float(raySteps);
    k *= k; // closer together where things touch
    vec4 c = a + b * (k * a.w * far / (e.w + k * (a.w - e.w)));
    vec2 uv = c.xy / c.w * 0.5 + 0.5;
    float gap = c.w - texelFetch(rayPast, ivec2(uv * size), 0).a;
    if (gap > c.w * 0.0015 && gap < rayThick + abs(c.w - lastW)) {
      float low = last, high = k;
      for (int j = 0; j < 5; j++) {
        float m = (low + high) * 0.5;
        c = a + b * (m * a.w * far / (e.w + m * (a.w - e.w)));
        if (c.w > texelFetch(rayPast, ivec2((c.xy / c.w * 0.5 + 0.5) * size), 0).a) high = m; else low = m;
      }
      c = a + b * (high * a.w * far / (e.w + high * (a.w - e.w)));
      vec4 met = texelFetch(rayPast, ivec2((c.xy / c.w * 0.5 + 0.5) * size), 0);
      if (abs(c.w - met.a) < rayThick) return vec4(min(met.rgb, 10.0), 1.0);
    }
    last = k;
    lastW = c.w;
  }
  return vec4(0.0);
}
mat3 rayFrame(vec3 n) {
  vec3 x = normalize(cross(abs(n.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0), n));
  return mat3(x, cross(n, x), n);
}
/** One of the ways a rough mirror sends a look, picked as often as it matters. */
vec3 rayMirror(vec3 n, vec3 v, float rough, float dice) {
  float a = rough * rough, r = rayDice(dice), t = 6.2831853 * rayDice(dice + 1.0);
  mat3 f = rayFrame(n);
  vec3 w = v * f, s = normalize(vec3(a * w.xy, max(w.z, 1e-3)));
  float z = (1.0 - r * 0.95) * (1.0 + s.z) - s.z, q = sqrt(clamp(1.0 - z * z, 0.0, 1.0));
  vec3 h = vec3(q * cos(t), q * sin(t), z) + s;
  vec3 d = reflect(-v, f * normalize(vec3(a * h.xy, max(h.z, 0.0))));
  return dot(d, n) > 0.0 ? d : reflect(-v, n);
}
vec3 rayShine(vec3 other, vec3 p, vec3 n, vec3 v, float rough, float dice) {
  vec4 met = rayMeets(p, rayMirror(n, v, rough, dice), rayDice(dice + 2.0));
  return mix(other, met.rgb, met.a);
}
vec3 raySoft(vec3 other, vec3 p, vec3 n) {
  float r = rayDice(12.0), t = 6.2831853 * rayDice(13.0);
  vec4 met = rayMeets(p, rayFrame(n) * vec3(sqrt(r) * cos(t), sqrt(r) * sin(t), sqrt(1.0 - r)), rayDice(14.0));
  return mix(other, met.rgb * 3.14159265, met.a);
}
`;
THREE.ShaderChunk.lights_fragment_maps += /* glsl */ `
#ifdef STANDARD
  if (rayOn > 0.5) {
    mat3 rayTurn = mat3(viewMatrix);
    vec3 rayN = geometryNormal * rayTurn, rayV = geometryViewDir * rayTurn, rayP = cameraPosition + geometryPosition * rayTurn;
    rayP += rayN * length(geometryPosition) * 0.002;
    irradiance = raySoft(irradiance, rayP, rayN);
    radiance = rayShine(radiance, rayP, rayN, rayV, material.roughness, 0.0);
    #ifdef USE_CLEARCOAT
      clearcoatRadiance = rayShine(clearcoatRadiance, rayP, geometryClearcoatNormal * rayTurn, rayV, material.clearcoatRoughness, 6.0);
    #endif
  }
#endif
`;

const KEEP = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tLight;
uniform highp sampler2D tDepth;
uniform float scale, near, far;
void main() {
  float d = texture2D(tDepth, vUv).r;
  gl_FragColor = vec4(texture2D(tLight, vUv).rgb * scale, d >= 1.0 ? 1e9 : near * far / (far - d * (far - near)));
}`;

// While the view moves, a picture is mostly the last one, seen from the new place: no grain. What was
// hidden there, or looks unlike everything around it, is taken from the new picture alone.
const FLOW = /* glsl */ `
varying vec2 vUv;
uniform sampler2D tLight;
uniform highp sampler2D tDepth, tPast;
uniform mat4 back, then;
uniform bool some;
void main() {
  vec4 now = min(texture2D(tLight, vUv), 1000.0);
  gl_FragColor = now;
  float d = texture2D(tDepth, vUv).r;
  if (!some) return;
  vec4 p = back * vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec4 q = then * vec4(p.xyz / p.w, 1.0);
  vec2 uv = q.xy / q.w * 0.5 + 0.5;
  if (q.w <= 0.0 || uv != clamp(uv, 0.0, 1.0)) return;
  vec4 old = textureLod(tPast, uv, 0.0);
  if (d < 1.0 && abs(old.a - q.w) > q.w * 0.04) return;
  vec3 sum = vec3(0.0), squares = vec3(0.0);
  vec2 px = 1.0 / vec2(textureSize(tLight, 0));
  for (int x = -2; x <= 2; x += 2) for (int y = -2; y <= 2; y += 2) for (int k = 0; k < 2; k++) {
    vec3 c = log2(1.0 + min(texture2D(tLight, vUv + (vec2(x, y) + float(k) * 0.9) * px).rgb, 1000.0));
    sum += c; squares += c * c;
  }
  vec3 mean = sum / 18.0, wide = sqrt(max(squares / 18.0 - mean * mean, 0.0)) * 1.5 + 0.002;
  vec3 kept = clamp(log2(1.0 + old.rgb), mean - wide, mean + wide);
  gl_FragColor.rgb = exp2(mix(kept, log2(1.0 + now.rgb), 0.1)) - 1.0;
}`;

/** Keeps the last picture for the next one's rays. */
export function createRays(renderer, quad, flat, vertexShader) {
  const past = new THREE.WebGLRenderTarget(4, 4, { type: THREE.FloatType, depthBuffer: false });
  const keep = new THREE.ShaderMaterial({
    uniforms: { tLight: { value: null }, tDepth: { value: null }, scale: { value: 1 }, near: { value: 1 }, far: { value: 1 } },
    vertexShader, fragmentShader: KEEP, depthTest: false, depthWrite: false, toneMapped: false,
  });
  const flow = new THREE.ShaderMaterial({
    uniforms: { tLight: { value: null }, tDepth: { value: null }, tPast: { value: past.texture }, back: { value: new THREE.Matrix4() }, then: own.rayView, some: { value: false } },
    vertexShader, fragmentShader: FLOW, depthTest: false, depthWrite: false, toneMapped: false,
  });
  let count = 0, held = false; // held: a picture is kept to trace in
  let pace = 16, less = 0; // how long a picture of a moving view takes, and how much is left out for it
  own.rayPast.value = past.texture;
  let on = false;
  return {
    /** ``set``: how the scene traces ({thick}), or null when it doesn't. */
    use(set) {
      on = Boolean(set);
      if (set) own.rayThick.value = set.thick;
      if (!on) own.rayOn.value = 0;
      held = held && on;
    },
    on: () => on,
    /** Before a picture. ``pass``: how many the view rests already. */
    aim(pass) {
      own.rayPass.value = count = (count + 1) % 4096;
      own.raySteps.value = pass ? 32 : less ? 10 : 20;
      own.rayOn.value = on && held && (pass || less < 2) ? 1 : 0;
    },
    /** ``ms`` since the last picture while the view moves: a slow PC traces less, then only at rest. */
    hurry(ms) {
      pace += (Math.min(ms, 200) - pace) * 0.08;
      if (pace > 34 && less < 2) {
        less += 1;
        pace = 16;
      }
    },
    less: () => less,
    /** The new picture of a moving view, made calm with the last one. */
    flow(light, depth, camera) {
      flow.uniforms.tLight.value = light;
      flow.uniforms.tDepth.value = depth;
      flow.uniforms.some.value = held;
      flow.uniforms.back.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
      return flow;
    },
    /** After a picture: ``light`` times ``scale`` is what the view shows now. */
    keep(light, depth, scale, camera, width, height) {
      if (!on) return;
      past.setSize(width, height);
      keep.uniforms.tLight.value = light;
      keep.uniforms.tDepth.value = depth;
      keep.uniforms.scale.value = scale;
      keep.uniforms.near.value = camera.near;
      keep.uniforms.far.value = camera.far;
      quad.material = keep;
      renderer.setRenderTarget(past);
      renderer.render(quad, flat);
      own.rayView.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      held = true;
    },
    dispose() {
      own.rayOn.value = 0;
      past.dispose();
      keep.dispose();
      flow.dispose();
    },
  };
}
