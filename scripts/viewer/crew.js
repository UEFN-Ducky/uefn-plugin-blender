/**
 * The agents at work: each has a named cursor that goes to the part it is making, follows the
 * build edge up the part, and stays on that part while the agent goes on. Labels are HTML over
 * the canvas, so a name is sharp at any distance.
 */
import * as THREE from "three";

const LINGER_MS = 2500; // a cursor stays this long after its agent stopped
const ARROW = "M2 2l6.5 17 2.6-7 7-2.6z";

export function createCrew(host, camera, effects, { onWork } = {}) {
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const agents = new Map(); // id -> {name, running, color, el, node, ...}
  let palette = [new THREE.Color(0xffffff)];
  let told = "";
  const layer = document.createElement("div");
  layer.className = "dbl-crew";
  layer.setAttribute("aria-hidden", "true"); // the panel's status line says the same
  layer.style.cssText = "position:absolute;inset:0;overflow:hidden;pointer-events:none";
  host.appendChild(layer);

  function paint(a) {
    a.color = palette[a.index % palette.length];
    const css = `#${a.color.getHexString()}`;
    const { r, g, b } = a.color.clone().convertLinearToSRGB();
    a.arrow.setAttribute("fill", css);
    a.tag.style.background = css;
    a.tag.style.color = 0.299 * r + 0.587 * g + 0.114 * b > 0.55 ? "#111" : "#fff";
  }

  function make(id) {
    const el = document.createElement("div");
    el.className = "dbl-cursor";
    el.style.cssText = "position:absolute;left:0;top:0;display:none;will-change:transform";
    el.innerHTML = `<svg width="22" height="22" viewBox="0 0 20 20" style="display:block"><path d="${ARROW}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
    const tag = document.createElement("span");
    tag.style.cssText = "position:absolute;left:16px;top:16px;max-width:180px;padding:2px 8px;border-radius:999px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:600 12px/1.4 var(--font-ui,inherit)";
    el.appendChild(tag);
    layer.appendChild(el);
    const a = {
      id, el, tag, arrow: el.querySelector("path"), index: agents.size, name: "", running: false, node: null,
      on: null, spot: new THREE.Vector3(), at: null, next: 0, seen: 0,
    };
    agents.set(id, a);
    paint(a);
    return a;
  }

  /** Who works now: [{id, name, running, parts}]. ``find`` turns a part's name into its mesh. */
  function set(list, find) {
    const live = new Set();
    for (const row of list) {
      live.add(row.id);
      const a = agents.get(row.id) || make(row.id);
      a.name = row.name || "Agent";
      a.tag.textContent = a.name;
      a.running = Boolean(row.running);
      const node = (row.parts || []).map(find).filter(Boolean).pop();
      if (node) a.node = node;
    }
    for (const a of agents.values()) if (!live.has(a.id)) a.running = false;
  }

  /** A point on the part itself; while it builds, one close to the glowing edge. */
  function pickSpot(a, node, edge) {
    const pos = node.geometry.attributes.position, p = new THREE.Vector3();
    let best = Infinity;
    for (let i = 0; i < (edge ? 24 : 1); i++) {
      p.fromBufferAttribute(pos, Math.floor(Math.random() * pos.count));
      const off = edge ? Math.abs(p.clone().applyMatrix4(node.matrixWorld).dot(edge.axis) - edge.level) : 0;
      if (off < best) {
        best = off;
        a.spot.copy(p);
      }
    }
  }

  const goal = new THREE.Vector3(), flat = new THREE.Vector3();

  /** One frame; true while a cursor shows. */
  function step(now, dt) {
    let any = false;
    const work = [];
    for (const a of agents.values()) {
      const edge = effects.active(a.id, now);
      const node = edge?.node || a.node;
      if (a.running || edge) a.seen = now;
      const shown = node && now - a.seen < LINGER_MS;
      effects.work(a.id, shown && a.running && !edge ? node : null, now);
      if (!shown) {
        a.el.style.display = "none";
        a.at = a.on = null;
        continue;
      }
      any = true;
      if (a.running) work.push({ id: a.id, name: a.name, part: node.userData.id });
      if (node !== a.on || (!still && now > a.next)) {
        pickSpot(a, node, edge);
        a.on = node;
        a.next = now + (edge ? 200 : 600 + Math.random() * 700);
      }
      goal.copy(a.spot).applyMatrix4(node.matrixWorld);
      if (!a.at || still) a.at = goal.clone();
      else a.at.lerp(goal, 1 - Math.exp(-dt * (edge ? 12 : 5)));
      flat.copy(a.at).project(camera);
      const w = host.clientWidth, h = host.clientHeight;
      const behind = flat.z > 1;
      a.el.style.display = behind ? "none" : "block";
      if (behind) continue;
      // A part off screen keeps its cursor at the border: the person sees which way to look.
      const x = Math.min(Math.max((flat.x * 0.5 + 0.5) * w, 4), Math.max(w - 60, 4));
      const y = Math.min(Math.max((0.5 - flat.y * 0.5) * h, 4), Math.max(h - 44, 4));
      a.el.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
    }
    const key = JSON.stringify(work);
    if (key !== told) {
      told = key;
      onWork?.(work);
    }
    return any;
  }

  return {
    set, step,
    /** The agent a change belongs to when the snapshot doesn't say: who named the part, else who works. */
    owner(row, list) {
      const named = list.find((a) => (a.parts || []).includes(row));
      return (named || list.find((a) => a.running) || list[0])?.id;
    },
    worked(id, node) { const a = agents.get(id); if (a) a.node = node; },
    forget(node) { for (const a of agents.values()) if (a.node === node) a.node = null; },
    color: (id) => agents.get(id)?.color,
    setPalette(colors) {
      palette = colors;
      agents.forEach(paint);
    },
    cursors: () => [...agents.values()].filter((a) => a.el.style.display !== "none").map((a) => ({ id: a.id, name: a.name, part: a.on?.userData.id })),
    dispose: () => layer.remove(),
  };
}
