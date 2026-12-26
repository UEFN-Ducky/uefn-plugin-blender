/**
 * The shapes and pictures of the last view, kept for a few minutes after it closed: opened again, the
 * scene is there at once instead of being fetched from the first part on. Their names say what is in
 * them, so any view may take them.
 */
const KEEP_MS = 5 * 60 * 1000;
const MOST = 700e6; // bytes

const shapes = new Map(), pictures = new Map();
let timer = 0;

const weight = (g) => Object.values(g.attributes).reduce((n, a) => n + a.array.byteLength, g.index.array.byteLength);

function clear() {
  shapes.clear();
  pictures.clear();
}

export function put(moreShapes, morePictures) {
  for (const [k, g] of moreShapes) shapes.set(k, g);
  for (const [k, p] of morePictures) pictures.set(k, p);
  let all = 0;
  for (const g of shapes.values()) all += weight(g);
  if (all > MOST) clear();
  clearTimeout(timer);
  timer = setTimeout(clear, KEEP_MS);
}

function take(from, key) {
  const it = from.get(key);
  from.delete(key);
  return it;
}

export const shape = (key) => take(shapes, key);
export const picture = (key) => take(pictures, key);
