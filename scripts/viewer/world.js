/**
 * The scene's own world: its nodes become a shader that draws the background, and the light and
 * reflections the model gets from it.
 */
import * as THREE from "three";
import { LIB } from "./nodes.glsl.js";
import { compile, declared, width } from "./shader.js";

const SUN = 10; // EEVEE's sun threshold: brighter spots become a lamp, so they cast a shadow

const VERTEX = /* glsl */ `
varying vec2 vUv;
void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 1.0, 1.0); }`;

function shaderOf(world, picture) {
  const graph = world.graph?.surface ? world.graph : null;
  const { uniforms, layers, body } = graph ? compile(graph, picture)
    : { uniforms: { flat_: { type: "vec3", value: new THREE.Vector3(...(world.graph ? [0, 0, 0] : world.color)) } }, layers: [], body: "Sh s = sh_new(N); s.emit = flat_; return s;" };
  const fragment = /* glsl */ `
    varying vec2 vUv;
    uniform mat4 unproject;
    uniform float cameraRay;
    ${declared(uniforms)}
    ${LIB}
    vec3 toWorld(vec3 v) { return v; }
    Sh surface(vec3 dir) {
      vec2 screen = vec2(1.0);
      vec3 P = dir, I = -dir, N = dir, vObj = dir, vObjN = dir, vLoc = vec3(0.0), vViewPosition = vec3(0.0, 0.0, 1.0);
      ${layers.map((l) => `${width(l)} v${l} = ${{ vec2: "dir.xy", vec3: "dir", vec4: "vec4(0.0)" }[width(l)]};`).join(" ")}
      ${body}
    }
    void main() {
      vec3 dir;
      if (cameraRay > 0.5) {
        vec4 far = unproject * vec4(vUv * 2.0 - 1.0, 1.0, 1.0), near = unproject * vec4(vUv * 2.0 - 1.0, -1.0, 1.0);
        dir = normalize(far.xyz / far.w - near.xyz / near.w);
      } else { // the whole world on one picture, as three.js reads it
        float around = (vUv.x - 0.5) * 6.2831853, up = (vUv.y - 0.5) * 3.14159265;
        dir = vec3(cos(around) * cos(up), sin(up), sin(around) * cos(up));
      }
      vec3 c = clamp(surface(vec3(dir.x, -dir.z, dir.y)).emit, 0.0, 60000.0);
      if (cameraRay == 0.0) c *= min(1.0, ${SUN}.0 / max(max(c.r, max(c.g, c.b)), 1e-9)); // the rest is the sun
      gl_FragColor = vec4(c, 1.0);
    }`;
  return new THREE.ShaderMaterial({
    uniforms: { ...uniforms, unproject: { value: new THREE.Matrix4() }, cameraRay: { value: 1 } },
    vertexShader: VERTEX, fragmentShader: fragment, depthWrite: false, toneMapped: false,
  });
}

/** What the world gives: its reflections, its soft light (4 colors) and its sun, if any. ``wide``: of the
 *  picture its reflections come from. */
export function createWorld(renderer, pmrem, wide) {
  const shape = new THREE.PlaneGeometry(2, 2);
  const back = new THREE.Mesh(shape);
  back.frustumCulled = false;
  back.renderOrder = -1e6;
  back.visible = false;
  back.onBeforeRender = (_r, _s, camera) => {
    back.material.uniforms.unproject.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse);
    back.material.uniformsNeedUpdate = true;
  };
  const quad = new THREE.Mesh(shape), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  quad.frustumCulled = false;
  let light = null;

  function paint(material, ray, w, h, type) {
    const to = new THREE.WebGLRenderTarget(w, h, { type, depthBuffer: false });
    material.uniforms.cameraRay.value = ray;
    material.uniformsNeedUpdate = true;
    quad.material = material;
    renderer.setRenderTarget(to);
    renderer.render(quad, flat);
    renderer.setRenderTarget(null);
    return to;
  }

  function measure(material) {
    const w = 256, h = 128, to = paint(material, -1, w, h, THREE.FloatType), a = new Float32Array(w * h * 4);
    renderer.readRenderTargetPixels(to, 0, 0, w, h, a);
    to.dispose();
    const soft = [0, 1, 2, 3].map(() => [0, 0, 0]), sun = [0, 0, 0], from = new THREE.Vector3();
    for (let y = 0; y < h; y++) {
      const up = ((y + 0.5) / h - 0.5) * Math.PI, part = Math.cos(up) * (Math.PI / h) * ((2 * Math.PI) / w);
      for (let x = 0; x < w; x++) {
        const around = ((x + 0.5) / w - 0.5) * 2 * Math.PI, i = (y * w + x) * 4;
        const way = [Math.cos(around) * Math.cos(up), -Math.sin(around) * Math.cos(up), Math.sin(up)]; // Blender's axes
        const most = Math.max(a[i], a[i + 1], a[i + 2]), keep = most > SUN ? SUN / most : 1;
        let more = 0;
        for (let c = 0; c < 3; c++) {
          const v = a[i + c] * keep * part;
          soft[0][c] += v / 4;
          for (let k = 0; k < 3; k++) soft[k + 1][c] += (v * way[k]) / 3;
          sun[c] += a[i + c] * (1 - keep) * part;
          more += a[i + c] * (1 - keep) * part;
        }
        if (more) from.add(new THREE.Vector3(...way).multiplyScalar(more));
      }
    }
    // Measured on white balls: the soft light leans as it should, up to 0.86 of its average.
    const all = (row) => row[0] + row[1] + row[2], lean = 1.5 * Math.hypot(...soft.slice(1).map(all));
    const scale = 1.5 * Math.min(1, 0.86 * all(soft[0]) / Math.max(lean, 1e-9));
    for (const row of soft.slice(1)) for (let c = 0; c < 3; c++) row[c] *= scale;
    const bright = Math.max(...sun);
    return { soft, sun: bright > 1e-3 ? { from: from.normalize(), color: sun } : null };
  }

  return {
    back,
    set(world, picture) {
      const material = shaderOf(world, picture);
      const map = paint(material, 0, wide, wide / 2, THREE.HalfFloatType);
      map.texture.mapping = THREE.EquirectangularReflectionMapping;
      const next = pmrem.fromEquirectangular(map.texture);
      map.dispose();
      const measured = measure(material);
      material.uniforms.cameraRay.value = 1;
      light?.dispose();
      light = next;
      if (back.material) back.material.dispose();
      back.material = material;
      return { texture: next.texture, ...measured };
    },
    dispose() {
      light?.dispose();
      back.material?.dispose();
      shape.dispose();
    },
  };
}
