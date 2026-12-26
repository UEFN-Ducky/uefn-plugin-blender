/**
 * The pictures of the scene. A material gets its texture at once and the pixels fill it later, so no
 * shader is built twice. The unpacked pixels stay on the graphics card only: here the small file is kept.
 */
import * as THREE from "three";
import { bytes, numbers, report } from "./dom.js";

const HOLD_MS = 4000; // an unpacked picture waits this long for another texture that needs it

/** ``onReady(key)``: a picture is on the graphics card. */
export function createPictures(renderer, onReady) {
  const all = new Map(); // key -> {key, img, raw, kinds, bitmap, timer, shade}
  const pen = new OffscreenCanvas(8, 8).getContext("2d", { willReadFrequently: true });
  let over = false;

  const rowOf = (key) => all.get(key) || all.set(key, { key, img: null, raw: null, kinds: new Map(), bitmap: null, timer: 0, shade: null }).get(key);

  function unpacked(pic) {
    clearTimeout(pic.timer);
    pic.timer = setTimeout(() => close(pic), HOLD_MS);
    pic.bitmap ||= createImageBitmap(new Blob([pic.raw]), { imageOrientation: "flipY", premultiplyAlpha: "none", colorSpaceConversion: "none" });
    return pic.bitmap;
  }

  function close(pic) {
    clearTimeout(pic.timer);
    pic.bitmap?.then((b) => b.close(), () => {});
    pic.bitmap = null;
  }

  async function fill(pic, t) {
    const { img } = pic;
    if (img.file && !img.half) {
      try {
        t.image = await unpacked(pic);
      } catch { // a broken picture
        lose(pic);
        return fill(pic, t);
      }
      if (over || all.get(pic.key) !== pic) return;
      shade(pic, t.image);
    } else {
      t.isDataTexture = true;
      t.type = img.half ? THREE.HalfFloatType : THREE.UnsignedByteType;
      t.image = { data: img.half ? numbers(Uint16Array, pic.raw) : pic.raw, width: img.w, height: img.h };
    }
    t.colorSpace = img.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.needsUpdate = true;
    renderer.initTexture(t);
    if (ready(pic.key)) onReady(pic.key);
  }

  /** Its average color, for parts that wait for their shader. */
  function shade(pic, bitmap) {
    if (pic.shade || !pic.img.srgb) return;
    pen.clearRect(0, 0, 8, 8);
    pen.drawImage(bitmap, 0, 0, 8, 8);
    const d = pen.getImageData(0, 0, 8, 8).data, sum = [0, 0, 0];
    for (let i = 0; i < d.length; i++) if (i % 4 < 3) sum[i % 4] += d[i] / 255 / 64;
    pic.shade = new THREE.Color().setRGB(...sum, THREE.SRGBColorSpace).toArray();
  }

  /** Blender's pink for a picture that is gone. */
  function lose(pic) {
    pic.img = { w: 1, h: 1 };
    pic.raw = new Uint8Array([255, 0, 255, 255]);
    pic.shade = [1, 0, 1];
  }

  function start(pic) {
    if (!pic.kinds.size) return onReady(pic.key);
    for (const t of pic.kinds.values()) fill(pic, t).catch(report);
  }

  function ready(key) {
    const pic = all.get(key);
    return Boolean(pic?.img) && [...pic.kinds.values()].every((t) => t.version > 0);
  }

  return {
    /** The texture of a picture with the wrapping and filter a node asks for. */
    get(key, wrapping = THREE.RepeatWrapping, nearest = false) {
      const pic = rowOf(key), kind = `${wrapping}|${nearest}`;
      let t = pic.kinds.get(kind);
      if (t) return t;
      t = new THREE.Texture();
      t.wrapS = t.wrapT = wrapping;
      t.magFilter = nearest ? THREE.NearestFilter : THREE.LinearFilter;
      t.minFilter = THREE.LinearMipmapLinearFilter;
      t.anisotropy = 16;
      t.flipY = false;
      pic.kinds.set(kind, t);
      if (pic.img) fill(pic, t).catch(report);
      return t;
    },
    /** What the plugin sent: a picture file, half floats or plain pixels. */
    add(key, img) {
      const pic = rowOf(key);
      if (pic.img) return;
      pic.raw = img.raw || (typeof (img.data ?? img.rgba) === "string" ? bytes(img.data ?? img.rgba) : img.data ?? img.rgba);
      pic.img = { w: img.w, h: img.h, srgb: img.srgb, file: img.file, half: img.half };
      start(pic);
    },
    gone(key) {
      const pic = rowOf(key);
      if (pic.img) return;
      lose(pic);
      start(pic);
    },
    has: (key) => Boolean(all.get(key)?.img),
    ready,
    shade: (key) => all.get(key)?.shade,
    keys: () => [...all.values()].filter((p) => p.img).map((p) => p.key),
    /** [key, picture] of what is here, for the next view. */
    kept: () => [...all.values()].filter((p) => p.img?.w > 1).map((p) => [p.key, { ...p.img, raw: p.raw }]),
    /** Lets go of all but these. */
    sweep(used) {
      for (const [key, pic] of all) {
        if (used.has(key)) continue;
        for (const t of pic.kinds.values()) t.dispose();
        close(pic);
        all.delete(key);
      }
    },
    dispose() {
      over = true;
      this.sweep(new Set());
    },
  };
}
