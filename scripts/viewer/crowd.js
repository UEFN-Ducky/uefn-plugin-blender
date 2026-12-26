/**
 * Draws a scene of thousands of parts in a few hundred steps. Every part with every material is a step
 * of its own for the graphics card, and with 80 agents' parts those steps were what made flying slow
 * (Dec 26 2026: 9600 of them). Parts at rest are put together here, all faces of one material that are
 * near each other in one mesh, a "page". A part that builds, moves or changes is taken out and drawn
 * by itself again until it rests.
 */
import * as THREE from "three";

const POINTS = 65535; // of one page: its faces then need two bytes per corner
const BATCH = 1_200_000; // points put together before they are shown: more at once would hold a picture up
const FEW = 30; // so many parts are fine by themselves, however long they rest
const LOTS = 600; // so many are not, even while more keep coming
const REST_MS = 1500; // nothing new for this long: what waits is put together too

const cutter = new THREE.Vector3(), turn = new THREE.Matrix3();

/** ``fits(node)``: whether it may be drawn with others: "now", "later" or "never". ``nameOf(node, slot)``:
 *  the material of a slot. */
export function createCrowd(world, { fits, nameOf, materialOf }) {
  const pages = new Set(); // {mesh, name, parts, corners, gone}
  const where = new Map(); // node -> [{page, start, count}]
  const waiting = new Set(); // nodes drawn by themselves that may join
  let job = null; // the batch being put together
  let since = 0; // when a part last came or changed

  /** The attributes of a shape, each with every name it goes by. */
  function layersOf(g) {
    const rows = new Map();
    for (const [name, a] of Object.entries(g.attributes)) {
      if (rows.has(a)) rows.get(a).push(name);
      else rows.set(a, [name]);
    }
    return rows;
  }
  const kinds = new WeakMap(); // shape -> what a page must hold for it
  function kindOf(g) {
    if (!kinds.has(g)) kinds.set(g, [...layersOf(g)].map(([a, names]) => `${names}:${a.itemSize}${a.array.constructor.name}`).join(";"));
    return kinds.get(g);
  }

  /** Parts that are near each other come one after another. */
  function place({ userData: { box } }) {
    let code = 0;
    const x = Math.floor(box.min.x / 16) + 4096, z = Math.floor(box.min.z / 16) + 4096;
    for (let i = 12; i >= 0; i--) code = code * 4 + ((x >> i) & 1) * 2 + ((z >> i) & 1);
    return code;
  }

  function begin(all) {
    const ready = [];
    for (const node of waiting) {
      const when = fits(node);
      if (when === "never") waiting.delete(node);
      else if (when === "now") ready.push([place(node), node]);
    }
    ready.sort((a, b) => a[0] - b[0]);
    const nodes = [], piles = new Map();
    let points = 0;
    for (const [, node] of ready) {
      const g = node.geometry, size = g.attributes.position.count;
      if (nodes.length && points + size > BATCH) break;
      points += size;
      nodes.push(node);
      for (const group of g.groups) {
        if (!group.count) continue;
        const name = nameOf(node, group.materialIndex), key = `${name}|${kindOf(g)}`;
        if (!piles.has(key)) piles.set(key, { name, rows: [] });
        piles.get(key).rows.push({ node, group });
      }
    }
    if (!nodes.length || (!all && points < BATCH && ready.length < LOTS)) return;
    const work = [];
    for (const { name, rows } of piles.values()) {
      let page = null;
      for (const row of rows) {
        const most = Math.min(row.group.count, row.node.geometry.attributes.position.count);
        if (!page || (page.most + most > POINTS && page.rows.length)) work.push((page = { name, rows: [], most: 0 }));
        page.most += most;
        page.rows.push(row);
      }
    }
    job = { nodes: new Set(nodes), work, made: [] };
  }

  let spot = new Int32Array(0); // point of a shape -> its point in the page

  function bake({ name, rows, most }) {
    const first = rows[0].node.geometry, corners = rows.reduce((n, r) => n + r.group.count, 0);
    const Index = most > POINTS ? Uint32Array : Uint16Array;
    const index = new Index(corners), layers = [...layersOf(first)].map(([a, names]) => ({
      names, size: a.itemSize, normalized: a.normalized, data: new a.array.constructor(most * a.itemSize),
    }));
    const box = new THREE.Box3(), parts = new Map();
    let points = 0, at = 0;
    for (const { node, group } of rows) {
      const g = node.geometry, from = g.index.array, own = [...layersOf(g).keys()], count = g.attributes.position.count;
      if (spot.length < count) spot = new Int32Array(count * 2);
      spot.fill(-1, 0, count);
      const start = at, low = points;
      const flip = node.matrix.determinant() < 0; // mirrored: its faces would look inwards
      for (let i = 0; i < group.count; i++) {
        const corner = flip && i % 3 ? group.start + i + (i % 3 === 1 ? 1 : -1) : group.start + i, p = from[corner];
        if (spot[p] < 0) {
          spot[p] = points;
          for (let l = 0; l < layers.length; l++) {
            const { size, data } = layers[l], source = own[l].array;
            for (let k = 0; k < size; k++) data[points * size + k] = source[p * size + k];
          }
          points += 1;
        }
        index[at++] = spot[p];
      }
      const m = node.matrix.elements, position = layers.find((l) => l.names.includes("position")).data;
      for (let i = low * 3; i < points * 3; i += 3) {
        const x = position[i], y = position[i + 1], z = position[i + 2];
        cutter.set(m[0] * x + m[4] * y + m[8] * z + m[12], m[1] * x + m[5] * y + m[9] * z + m[13], m[2] * x + m[6] * y + m[10] * z + m[14]);
        cutter.toArray(position, i);
        box.expandByPoint(cutter);
      }
      const normal = layers.find((l) => l.names.includes("normal")), whole = normal.data instanceof Int16Array ? 32767 : 127, n = normal.data;
      turn.getNormalMatrix(node.matrix);
      for (let i = low * normal.size; i < points * normal.size; i += normal.size) {
        cutter.set(n[i], n[i + 1], n[i + 2]).applyMatrix3(turn).normalize();
        n[i] = cutter.x * whole;
        n[i + 1] = cutter.y * whole;
        n[i + 2] = cutter.z * whole;
      }
      (parts.get(node) || parts.set(node, []).get(node)).push([start, group.count]);
    }
    const g = new THREE.BufferGeometry();
    for (const { names, size, normalized, data } of layers) {
      const a = new THREE.BufferAttribute(points === most ? data : data.slice(0, points * size), size, normalized);
      a.onUpload(function drop() { this.array = null; }); // the graphics card has it now
      for (const n of names) g.setAttribute(n, a);
    }
    g.setIndex(new THREE.BufferAttribute(index, 1));
    g.boundingBox = box;
    g.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(g, materialOf(name));
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = mesh.receiveShadow = true;
    return { mesh, name, parts, corners, gone: 0 };
  }

  /** The batch is ready: from this picture on its pages are drawn instead of its parts. */
  function swap() {
    const { nodes, made } = job;
    job = null;
    const shapes = new Set(), changed = new Set();
    for (const page of made) {
      page.mesh.material = materialOf(page.name);
      pages.add(page);
      world.add(page.mesh);
      page.mesh.updateMatrixWorld(true);
      for (const [node, ranges] of page.parts) {
        if (!nodes.has(node)) changed.add(node);
        const rows = where.get(node) || [];
        for (const [start, count] of ranges) rows.push({ page, start, count });
        where.set(node, rows);
      }
    }
    for (const node of nodes) {
      waiting.delete(node);
      world.remove(node);
      shapes.add(node.geometry);
    }
    for (const node of changed) cut(node); // while its batch was in the making: it stays by itself
    for (const o of world.children) shapes.delete(o.geometry); // still drawn by itself somewhere
    for (const g of shapes) g.dispose(); // off the graphics card; a part that is taken out again brings it back
  }

  function cut(node) {
    for (const { page, start, count } of where.get(node) || []) {
      const { index } = page.mesh.geometry;
      index.array.fill(0, start, start + count);
      index.addUpdateRange(start, count);
      index.needsUpdate = true;
      page.gone += count;
      if (page.gone >= page.corners) drop(page);
    }
    where.delete(node);
  }

  function drop(page) {
    pages.delete(page);
    world.remove(page.mesh);
    page.mesh.geometry.dispose();
  }

  return {
    /** A part is drawn by itself from now on, before it changes or plays. True when it was in a page. */
    free(node) {
      since = performance.now();
      job?.nodes.delete(node);
      if (!where.has(node)) return false;
      cut(node);
      world.add(node);
      return true;
    },
    /** A part may join the others as soon as it rests. */
    rest(node) {
      since = performance.now();
      waiting.add(node);
    },
    /** A part is gone from the scene. */
    forget(node) {
      job?.nodes.delete(node);
      waiting.delete(node);
      cut(node);
    },
    /** One moment of work: puts parts together for about ``ms``. True when the picture changed. */
    step(ms, now) {
      if (!job) {
        if (!waiting.size) return false;
        begin(now - since > REST_MS && waiting.size > FEW);
        if (!job) return false;
      }
      const until = performance.now() + ms;
      while (job.work.length && performance.now() < until) job.made.push(bake(job.work.pop()));
      if (job.work.length) return false;
      swap();
      return true;
    },
    /** Parts still to be put together. */
    busy: () => Boolean(job) || waiting.size > FEW,
    /** Materials that look different now. */
    dress(names) {
      for (const page of pages) if (names.has(page.name)) page.mesh.material = materialOf(page.name);
    },
    count: () => ({ pages: pages.size, together: where.size }),
    dispose() {
      for (const page of [...pages]) drop(page);
      where.clear();
      waiting.clear();
      job = null;
    },
  };
}
