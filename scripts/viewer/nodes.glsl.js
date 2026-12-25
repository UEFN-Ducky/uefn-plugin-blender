/**
 * Blender's shader nodes as GLSL. Formulas follow Blender's own node definitions so a pattern
 * lands in the same place; noise and hashing follow Cycles (Apache-2.0).
 * Everything works in Blender's world space (Z up).
 */
export const LIB = /* glsl */ `
struct Sh {
  vec3 color; float metal, rough, ior, spec; vec3 specTint;
  float coat, coatRough, coatIor; vec3 coatTint, N, coatN, emit;
  float w, alpha, trans; vec3 sheen; float sheenRough;
};
Sh sh_new(vec3 n) {
  return Sh(vec3(0.0), 0.0, 1.0, 1.5, 0.0, vec3(1.0), 0.0, 0.03, 1.5, vec3(1.0), n, n, vec3(0.0),
    0.0, 1.0, 0.0, vec3(0.0), 0.5);
}
// What two surfaces have in common is blended by how much each of them scatters.
Sh sh_blend(Sh a, Sh b, float wa, float wb, float ea, float eb) {
  float t = wa + wb > 0.0 ? wb / (wa + wb) : 0.0;
  Sh o;
  o.color = mix(a.color, b.color, t); o.metal = mix(a.metal, b.metal, t); o.rough = mix(a.rough, b.rough, t);
  o.ior = mix(a.ior, b.ior, t); o.spec = mix(a.spec, b.spec, t); o.specTint = mix(a.specTint, b.specTint, t);
  o.coat = mix(a.coat, b.coat, t); o.coatRough = mix(a.coatRough, b.coatRough, t); o.coatIor = mix(a.coatIor, b.coatIor, t);
  o.coatTint = mix(a.coatTint, b.coatTint, t); o.N = normalize(mix(a.N, b.N, t)); o.coatN = normalize(mix(a.coatN, b.coatN, t));
  o.emit = a.emit * ea + b.emit * eb; o.trans = mix(a.trans, b.trans, t); o.sheen = mix(a.sheen, b.sheen, t);
  o.sheenRough = mix(a.sheenRough, b.sheenRough, t);
  return o;
}
Sh sh_mix(Sh a, Sh b, float f) {
  f = clamp(f, 0.0, 1.0);
  Sh o = sh_blend(a, b, a.w * (1.0 - f), b.w * f, 1.0 - f, f);
  o.w = mix(a.w, b.w, f); o.alpha = mix(a.alpha, b.alpha, f);
  return o;
}
Sh sh_add(Sh a, Sh b) {
  Sh o = sh_blend(a, b, a.w, b.w, 1.0, 1.0);
  o.w = min(a.w + b.w, 1.0); o.alpha = clamp(a.alpha + b.alpha - 1.0, 0.0, 1.0);
  return o;
}

float bw(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float avg(vec3 v) { return (v.x + v.y + v.z) / 3.0; }
float sdiv(float a, float b) { return b != 0.0 ? a / b : 0.0; }
vec3 sdiv(vec3 a, vec3 b) { return vec3(sdiv(a.x, b.x), sdiv(a.y, b.y), sdiv(a.z, b.z)); }
float spow(float a, float b) {
  if (a >= 0.0) return a == 0.0 && b == 0.0 ? 1.0 : pow(a, b);
  float r = floor(b + 0.5);
  if (abs(b - r) > 1e-6) return 0.0;
  return mod(abs(r), 2.0) == 1.0 ? -pow(-a, b) : pow(-a, b);
}
float fmod_(float a, float b) { return b != 0.0 ? a - b * trunc(a / b) : 0.0; }
float wrap_(float a, float hi, float lo) { float r = hi - lo; return r != 0.0 ? a - r * floor((a - lo) / r) : lo; }
float ping(float a, float s) { return s != 0.0 ? abs(fract((a - s) / (s * 2.0)) * s * 2.0 - s) : 0.0; }
float smin(float a, float b, float c) {
  if (c == 0.0) return min(a, b);
  float h = max(c - abs(a - b), 0.0) / c;
  return min(a, b) - h * h * h * c / 6.0;
}

vec2 equirect(vec3 d) { return vec2(-atan(d.y, d.x) / 6.2831853 + 0.5, atan(d.z, length(d.xy)) / 3.14159265 + 0.5); }
vec2 mirror_ball(vec3 d) {
  d.y -= 1.0;
  float a = 2.0 * sqrt(max(-0.5 * d.y, 0.0));
  return (a > 0.0 ? d.xz / a : d.xz) * 0.5 + 0.5;
}

vec3 rotE(vec3 v, vec3 r) { // Euler XYZ
  vec3 c = cos(r), s = sin(r);
  v = vec3(v.x, c.x * v.y - s.x * v.z, s.x * v.y + c.x * v.z);
  v = vec3(c.y * v.x + s.y * v.z, v.y, -s.y * v.x + c.y * v.z);
  return vec3(c.z * v.x - s.z * v.y, s.z * v.x + c.z * v.y, v.z);
}
vec3 rotEi(vec3 v, vec3 r) {
  vec3 c = cos(r), s = sin(r);
  v = vec3(c.z * v.x + s.z * v.y, -s.z * v.x + c.z * v.y, v.z);
  v = vec3(c.y * v.x - s.y * v.z, v.y, s.y * v.x + c.y * v.z);
  return vec3(v.x, c.x * v.y + s.x * v.z, -s.x * v.y + c.x * v.z);
}
vec3 rotA(vec3 v, vec3 axis, float a) {
  axis = normalize(axis);
  return v * cos(a) + cross(axis, v) * sin(a) + axis * dot(axis, v) * (1.0 - cos(a));
}

vec3 rgb2hsv(vec3 c) {
  vec4 p = mix(vec4(c.bg, -1.0, 2.0 / 3.0), vec4(c.gb, 0.0, -1.0 / 3.0), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  return vec3(d == 0.0 ? 0.0 : abs(q.z + (q.w - q.y) / (6.0 * d)), q.x == 0.0 ? 0.0 : d / q.x, q.x);
}
vec3 hsv2rgb(vec3 c) { return c.z * mix(vec3(1.0), clamp(abs(fract(c.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0) - 1.0, 0.0, 1.0), c.y); }
vec3 rgb2hsl(vec3 c) {
  float hi = max(c.r, max(c.g, c.b)), lo = min(c.r, min(c.g, c.b)), l = 0.5 * (hi + lo), d = hi - lo;
  return vec3(rgb2hsv(c).x, d == 0.0 ? 0.0 : d / (1.0 - abs(2.0 * l - 1.0)), l);
}
vec3 hsl2rgb(vec3 c) { return (hsv2rgb(vec3(c.x, 1.0, 1.0)) - 0.5) * (1.0 - abs(2.0 * c.z - 1.0)) * c.y + c.z; }

vec3 blend_MIX(vec3 a, vec3 b, float f) { return mix(a, b, f); }
vec3 blend_DARKEN(vec3 a, vec3 b, float f) { return mix(a, min(a, b), f); }
vec3 blend_MULTIPLY(vec3 a, vec3 b, float f) { return mix(a, a * b, f); }
vec3 blend_LIGHTEN(vec3 a, vec3 b, float f) { return mix(a, max(a, b), f); }
vec3 blend_SCREEN(vec3 a, vec3 b, float f) { return 1.0 - (1.0 - f + f * (1.0 - b)) * (1.0 - a); }
vec3 blend_ADD(vec3 a, vec3 b, float f) { return mix(a, a + b, f); }
vec3 blend_SUBTRACT(vec3 a, vec3 b, float f) { return mix(a, a - b, f); }
vec3 blend_DIFFERENCE(vec3 a, vec3 b, float f) { return mix(a, abs(a - b), f); }
vec3 blend_EXCLUSION(vec3 a, vec3 b, float f) { return max(mix(a, a + b - 2.0 * a * b, f), 0.0); }
vec3 blend_DIVIDE(vec3 a, vec3 b, float f) { return mix(a, sdiv(a, b), f * vec3(notEqual(b, vec3(0.0)))); }
vec3 blend_OVERLAY(vec3 a, vec3 b, float f) {
  return mix((1.0 - f + 2.0 * f * b) * a, 1.0 - (1.0 - f + 2.0 * f * (1.0 - b)) * (1.0 - a), step(0.5, a));
}
vec3 blend_SOFT_LIGHT(vec3 a, vec3 b, float f) { vec3 s = 1.0 - (1.0 - b) * (1.0 - a); return (1.0 - f) * a + f * ((1.0 - a) * b * a + a * s); }
vec3 blend_LINEAR_LIGHT(vec3 a, vec3 b, float f) { return a + f * (2.0 * (b - 0.5)); }
float dodge(float a, float b, float f) { if (a == 0.0) return 0.0; float t = 1.0 - f * b; return t <= 0.0 ? 1.0 : min(a / t, 1.0); }
float burn(float a, float b, float f) { float t = 1.0 - f + f * b; return t <= 0.0 ? 0.0 : clamp(1.0 - (1.0 - a) / t, 0.0, 1.0); }
vec3 blend_DODGE(vec3 a, vec3 b, float f) { return vec3(dodge(a.r, b.r, f), dodge(a.g, b.g, f), dodge(a.b, b.b, f)); }
vec3 blend_BURN(vec3 a, vec3 b, float f) { return vec3(burn(a.r, b.r, f), burn(a.g, b.g, f), burn(a.b, b.b, f)); }
vec3 blend_HUE(vec3 a, vec3 b, float f) { vec3 h = rgb2hsv(b), s = rgb2hsv(a); return h.y == 0.0 ? a : mix(a, hsv2rgb(vec3(h.x, s.yz)), f); }
vec3 blend_SATURATION(vec3 a, vec3 b, float f) { vec3 s = rgb2hsv(a); return s.y == 0.0 ? a : hsv2rgb(vec3(s.x, mix(s.y, rgb2hsv(b).y, f), s.z)); }
vec3 blend_VALUE(vec3 a, vec3 b, float f) { vec3 s = rgb2hsv(a); return hsv2rgb(vec3(s.xy, mix(s.z, rgb2hsv(b).z, f))); }
vec3 blend_COLOR(vec3 a, vec3 b, float f) { vec3 h = rgb2hsv(b); return h.y == 0.0 ? a : mix(a, hsv2rgb(vec3(h.xy, rgb2hsv(a).z)), f); }

vec3 blackbody(float t) {
  t = clamp(t, 800.0, 12000.0) / 100.0;
  vec3 c = vec3(t <= 66.0 ? 1.0 : 1.292936 * pow(t - 60.0, -0.1332047592),
    t <= 66.0 ? 0.390081579 * log(t) - 0.631841444 : 1.129890861 * pow(t - 60.0, -0.0755148492),
    t >= 66.0 ? 1.0 : t <= 19.0 ? 0.0 : 0.543206789 * log(t - 10.0) - 1.196254089);
  c = pow(clamp(c, 0.0, 1.0), vec3(2.2));
  return c / max(bw(c), 1e-4);
}

float fresnel(float c, float eta) {
  c = abs(c);
  float g = eta * eta - 1.0 + c * c;
  if (g <= 0.0) return 1.0;
  g = sqrt(g);
  float a = (g - c) / (g + c), b = (c * (g + c) - 1.0) / (c * (g - c) + 1.0);
  return 0.5 * a * a * (1.0 + b * b);
}

// ------------------------------------------------------------------ hashing and noise
#define ROT(x, k) (((x) << (k)) | ((x) >> (32 - (k))))
uvec3 hfin(uvec3 v) {
  v.z ^= v.y; v.z -= ROT(v.y, 14); v.x ^= v.z; v.x -= ROT(v.z, 11); v.y ^= v.x; v.y -= ROT(v.x, 25);
  v.z ^= v.y; v.z -= ROT(v.y, 16); v.x ^= v.z; v.x -= ROT(v.z, 4); v.y ^= v.x; v.y -= ROT(v.x, 14); v.z ^= v.y; v.z -= ROT(v.y, 24);
  return v;
}
uint hash1u(uint x) { return hfin(uvec3(0xdeadbeefu + 17u) + uvec3(x, 0u, 0u)).z; }
uint hash2u(uint x, uint y) { return hfin(uvec3(0xdeadbeefu + 21u) + uvec3(x, y, 0u)).z; }
uint hash3u(uint x, uint y, uint z) { return hfin(uvec3(0xdeadbeefu + 25u) + uvec3(x, y, z)).z; }
uint hash4u(uint x, uint y, uint z, uint w) {
  uvec3 v = uvec3(0xdeadbeefu + 29u) + uvec3(x, y, z);
  v.x -= v.z; v.x ^= ROT(v.z, 4); v.z += v.y; v.y -= v.x; v.y ^= ROT(v.x, 6); v.x += v.z; v.z -= v.y; v.z ^= ROT(v.y, 8); v.y += v.x;
  v.x -= v.z; v.x ^= ROT(v.z, 16); v.z += v.y; v.y -= v.x; v.y ^= ROT(v.x, 19); v.x += v.z; v.z -= v.y; v.z ^= ROT(v.y, 4); v.y += v.x;
  v.x += w;
  return hfin(v).z;
}
float u2f(uint h) { return float(h) / 4294967295.0; }
float hash2f(vec2 k) { return u2f(hash2u(floatBitsToUint(k.x), floatBitsToUint(k.y))); }
float hash3f(vec3 k) { return u2f(hash3u(floatBitsToUint(k.x), floatBitsToUint(k.y), floatBitsToUint(k.z))); }
float hash4f(vec4 k) { return u2f(hash4u(floatBitsToUint(k.x), floatBitsToUint(k.y), floatBitsToUint(k.z), floatBitsToUint(k.w))); }
vec3 white(vec3 p) { return vec3(hash3f(p), hash4f(vec4(p, 1.0)), hash4f(vec4(p, 2.0))); }
vec3 hash3i(ivec3 i) {
  i = i * 1664525 + 1013904223;
  i.x += i.y * i.z; i.y += i.z * i.x; i.z += i.x * i.y;
  i ^= i >> 16;
  i.x += i.y * i.z; i.y += i.z * i.x; i.z += i.x * i.y;
  return vec3(i & 0x7fffffff) / float(0x7fffffff);
}
vec3 fade(vec3 t) { return t * t * t * (t * (t * 6.0 - 15.0) + 10.0); }
float ngrad(uint h, vec3 p) {
  h &= 15u;
  float u = h < 8u ? p.x : p.y, vt = h == 12u || h == 14u ? p.x : p.z, v = h < 4u ? p.y : vt;
  return ((h & 1u) != 0u ? -u : u) + ((h & 2u) != 0u ? -v : v);
}
float snoise(vec3 p) {
  p = mod(p, 100000.0);
  vec3 f = floor(p), r = p - f, k = fade(r);
  ivec3 i = ivec3(f);
  float n[8];
  for (int c = 0; c < 8; c++) {
    ivec3 o = ivec3(c & 1, (c >> 1) & 1, c >> 2);
    uvec3 h = uvec3(i + o);
    n[c] = ngrad(hash3u(h.x, h.y, h.z), r - vec3(o));
  }
  return 0.982 * mix(mix(mix(n[0], n[1], k.x), mix(n[2], n[3], k.x), k.y), mix(mix(n[4], n[5], k.x), mix(n[6], n[7], k.x), k.y), k.z);
}
float fbm(vec3 p, float detail, float rough, float lac, bool norm) {
  detail = clamp(detail, 0.0, 15.0); rough = max(rough, 0.0);
  float scale = 1.0, amp = 1.0, most = 0.0, sum = 0.0;
  int n = int(detail);
  for (int i = 0; i <= 15; i++) {
    if (i > n) break;
    sum += snoise(scale * p) * amp; most += amp; amp *= rough; scale *= lac;
  }
  float rest = detail - floor(detail);
  if (rest == 0.0) return norm ? 0.5 * sum / most + 0.5 : sum;
  float more = sum + snoise(scale * p) * amp;
  return norm ? mix(0.5 * sum / most + 0.5, 0.5 * more / (most + amp) + 0.5, rest) : mix(sum, more, rest);
}
vec3 far(float seed) { return 100.0 + 100.0 * vec3(hash2f(vec2(seed, 0.0)), hash2f(vec2(seed, 1.0)), hash2f(vec2(seed, 2.0))); }
vec3 bent(vec3 p, float d) { return d == 0.0 ? p : p + vec3(snoise(p + far(0.0)), snoise(p + far(1.0)), snoise(p + far(2.0))) * d; }

float vdist(vec3 a, vec3 b, int metric) {
  vec3 d = abs(a - b);
  return metric == 1 ? d.x + d.y + d.z : metric == 2 ? max(d.x, max(d.y, d.z)) : length(d);
}
// x: distance, yzw: the cell's color; "at" its point.
vec4 voronoi(vec3 p, float jitter, int metric, bool second, out vec3 at) {
  vec3 cell = floor(p), local = p - cell;
  float a = 1e9, b = 1e9; ivec3 ca = ivec3(0), cb = ivec3(0); vec3 pa = vec3(0.0), pb = vec3(0.0);
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec3 o = ivec3(x, y, z);
    vec3 q = vec3(o) + hash3i(ivec3(cell) + o) * jitter;
    float d = vdist(q, local, metric);
    if (d < a) { b = a; cb = ca; pb = pa; a = d; ca = o; pa = q; } else if (d < b) { b = d; cb = o; pb = q; }
  }
  at = cell + (second ? pb : pa);
  return vec4(second ? b : a, hash3i(ivec3(cell) + (second ? cb : ca)));
}
float voronoi_edge(vec3 p, float jitter) {
  vec3 cell = floor(p), local = p - cell, near = vec3(0.0);
  float best = 1e9;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec3 o = ivec3(x, y, z);
    vec3 q = vec3(o) + hash3i(ivec3(cell) + o) * jitter - local;
    if (dot(q, q) < best) { best = dot(q, q); near = q; }
  }
  best = 1e9;
  for (int z = -1; z <= 1; z++) for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    ivec3 o = ivec3(x, y, z);
    vec3 q = vec3(o) + hash3i(ivec3(cell) + o) * jitter - local, d = q - near;
    if (dot(d, d) > 0.0001) best = min(best, dot((near + q) * 0.5, normalize(d)));
  }
  return best;
}
float brick_noise(int n) {
  n = (n + 1013) & 0x7fffffff; n = (n >> 13) ^ n;
  return 0.5 * (float((n * (n * n * 60493 + 19990303) + 1376312589) & 0x7fffffff) / 1073741824.0);
}
vec2 brick(vec3 p, float mortar, float smooth_, float bias, float width, float height, float off, int offN, float sq, int sqN) {
  int row = int(floor(p.y / height));
  float shift = 0.0;
  if (offN != 0 && sqN != 0) { width *= row % sqN != 0 ? 1.0 : sq; shift = row % offN != 0 ? 0.0 : width * off; }
  int n = int(floor((p.x + shift) / width));
  float x = p.x + shift - width * float(n), y = p.y - height * float(row);
  float tint = clamp(brick_noise((row << 16) + (n & 0xffff)) + bias, 0.0, 1.0), d = min(min(x, y), min(width - x, height - y));
  return vec2(tint, d >= mortar ? 0.0 : smooth_ == 0.0 ? 1.0 : smoothstep(0.0, smooth_, 1.0 - d / mortar));
}
float wave(vec3 p, int kind, int profile, float dist, float detail, float dscale, float drough, float phase) {
  p = (p + 0.000001) * 0.999999;
  float n = kind == 0 ? p.x * 20.0 : kind == 1 ? p.y * 20.0 : kind == 2 ? p.z * 20.0 : kind == 3 ? (p.x + p.y + p.z) * 10.0
    : length(kind == 4 ? p * vec3(0, 1, 1) : kind == 5 ? p * vec3(1, 0, 1) : kind == 6 ? p * vec3(1, 1, 0) : p) * 20.0;
  n += phase;
  if (dist != 0.0) n += dist * (fbm(p * dscale, detail, drough, 2.0, true) * 2.0 - 1.0);
  if (profile == 0) return 0.5 + 0.5 * sin(n - 1.5707963);
  n /= 6.2831853;
  return profile == 1 ? n - floor(n) : abs(n - floor(n + 0.5)) * 2.0;
}
vec3 magic(vec3 p, float dist, int depth) {
  p = mod(p, 6.2831853);
  float x = sin((p.x + p.y + p.z) * 5.0), y = cos((-p.x + p.y - p.z) * 5.0), z = -cos((-p.x - p.y + p.z) * 5.0);
  if (depth > 0) { x *= dist; y *= dist; z *= dist; y = -cos(x - y + z) * dist; }
  if (depth > 1) x = cos(x - y - z) * dist;
  if (depth > 2) z = sin(-x - y - z) * dist;
  if (depth > 3) x = -cos(-x + y - z) * dist;
  if (depth > 4) y = -sin(-x + y + z) * dist;
  if (depth > 5) y = -cos(-x + y + z) * dist;
  if (depth > 6) x = cos(x + y + z) * dist;
  if (depth > 7) z = sin(x + y - z) * dist;
  if (depth > 8) x = -cos(-x - y + z) * dist;
  if (depth > 9) y = -sin(x - y + z) * dist;
  if (dist != 0.0) { dist *= 2.0; x /= dist; y /= dist; z /= dist; }
  return 0.5 - vec3(x, y, z);
}

// ------------------------------------------------------------------------- normals
vec3 tangent_normal(vec3 c, float strength, vec2 uv, vec3 P, vec3 N) {
  vec3 p1 = dFdx(P), p2 = dFdy(P);
  vec2 t1 = dFdx(uv), t2 = dFdy(uv);
  vec3 a = cross(p2, N), b = cross(N, p1), T = a * t1.x + b * t2.x, B = a * t1.y + b * t2.y;
  if (dot(T, T) == 0.0 || dot(B, B) == 0.0) return N;
  T = normalize(T - N * dot(T, N));
  vec3 side = cross(N, T);
  B = dot(side, B) < 0.0 ? -side : side;
  vec3 n = c * 2.0 - 1.0;
  n = vec3(n.xy * max(strength, 0.0), mix(1.0, n.z, clamp(strength, 0.0, 1.0)));
  return normalize(n.x * T + n.y * B + n.z * N);
}
vec3 bump(float h, float strength, float dist, vec3 P, vec3 N) {
  vec3 p1 = dFdx(P), p2 = dFdy(P), a = cross(p2, N), b = cross(N, p1);
  float det = dot(p1, a);
  vec3 n = normalize(abs(det) * N - dist * sign(det) * (dFdx(h) * a + dFdy(h) * b) + 1e-20);
  return normalize(mix(N, n, max(strength, 0.0)));
}
`;
