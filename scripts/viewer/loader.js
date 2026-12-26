/**
 * Fetches the shapes and pictures of a headless scene by name (the plugin's ``live_shapes``): several
 * questions at once, many shapes in each reply, unpacked next to the drawing.
 */
import { bytes, safe } from "./dom.js";

const LANES = 4; // questions at once
const EACH = 48; // names in one; the reply holds as many of them as fit
const TRIES = 3;
const AGAIN_MS = 1000;

async function inflate(packed) {
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** ``get(keys)`` asks the plugin, ``take(rows)`` gets what came ({key, ...what it is, its arrays}),
 *  ``missing(keys)`` what isn't there (any more). */
export function createLoader({ get, take, missing }) {
  let queue = [], lanes = 0, over = false;
  const going = new Set(); // asked for right now
  const tries = new Map();

  async function lane() {
    lanes += 1;
    while (queue.length && !over) {
      const keys = queue.splice(0, EACH);
      for (const k of keys) going.add(k);
      try {
        const got = await get(keys);
        if (!got?.ok) throw new Error(got?.error || "No answer");
        const all = await inflate(bytes(got.pack));
        if (over) return;
        for (const k of keys) going.delete(k);
        queue.unshift(...got.left);
        take(got.rows.map(({ at, ...row }) => {
          for (const [name, [start, length]] of Object.entries(at || {})) row[name] = all.subarray(start, start + length);
          return row;
        }));
        if (got.gone.length) missing(got.gone);
      } catch {
        if (over) return;
        const lost = [];
        for (const k of keys) {
          going.delete(k);
          tries.set(k, (tries.get(k) || 0) + 1);
          (tries.get(k) < TRIES ? queue : lost).push(k);
        }
        if (lost.length) safe(missing)(lost);
        await new Promise((done) => setTimeout(done, AGAIN_MS));
      }
    }
    lanes -= 1;
  }

  return {
    /** These, in this order, instead of what still waits. What is on its way stays. */
    want(keys) {
      queue = keys.filter((k) => !going.has(k));
      tries.clear();
      for (let n = Math.min(LANES - lanes, Math.ceil(queue.length / EACH)); n > 0; n--) lane();
    },
    waiting: () => [...queue],
    left: () => queue.length + going.size,
    dispose() {
      over = true;
      queue = [];
    },
  };
}
