/**
 * The agents at work. Each has a named cursor on the part it is making, which follows the build
 * edge up the part and rests on it until the agent goes on. A part out of sight gets a marker at the border pointing to it, as in a game:
 * the camera itself only ever moves when the person moves it or presses Go. A list shows who
 * works on what, sub-agents and quick helpers under the agent they work for. Who works but has no
 * part yet has its cursor next to the one it works for.
 * All of it is HTML over the canvas, so a name is sharp at any distance.
 */
import * as THREE from "three";
import { el, safe } from "./dom.js";

const DOING = [[/^web_/, "Searching the web"], [/^skill_/, "Reading the skills"], [/^project_memory/, "Reading the notes"], [/_git$/, "Checking git"], [/./, "Reading files"]];
const ENDED = { done: "Done", partial: "Answered with what it had", stopped: "Stopped", failed: "Failed" };
const chatOf = (id) => id.split("#")[0]; // several runs of one chat are "chat#0", "chat#1"
const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const TOOLBAR = 50; // markers stay above the toolbar
const BIG = 8; // agents; in a bigger team only those at work have a cursor, and the list folds the others
const ARROW = "M2 2l6.5 17 2.6-7 7-2.6z";
const CSS = `
.dbl-crew{position:absolute;inset:0;overflow:hidden;pointer-events:none;font:12px/1.4 var(--font-ui,inherit);color:var(--fg)}
.dbl-crew button{font:inherit;color:inherit;cursor:pointer}
.dbl-crew button:focus-visible{outline:2px solid var(--border-focus);outline-offset:1px}
.dbl-crew [hidden]{display:none!important}
.dbl-cursor,.dbl-marker{position:absolute;left:0;top:0;will-change:transform}
.dbl-cursor span{position:absolute;left:16px;top:16px;max-width:180px;padding:2px 8px;border-radius:999px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.dbl-cursor.is-helper svg{width:16px;height:16px}
.dbl-cursor.is-helper span{left:12px;top:11px;padding:1px 7px;font-size:11px;font-weight:500}
.dbl-crew .dbl-marker{display:flex;align-items:center;gap:6px;max-width:220px;height:26px;padding:0 10px 0 8px;border:0;border-radius:999px;pointer-events:auto;font-weight:600;white-space:nowrap}
.dbl-marker svg{flex:none}
.dbl-marker span{overflow:hidden;text-overflow:ellipsis}
.dbl-agents{position:absolute;top:10px;right:10px;width:250px;max-width:60%;max-height:calc(100% - 20px);display:flex;flex-direction:column;pointer-events:auto;border:1px solid var(--border);border-radius:var(--radius-sm,8px);background:color-mix(in srgb,var(--card,var(--bg)) 90%,transparent)}
.dbl-agents__head{display:flex;justify-content:space-between;gap:8px;width:100%;padding:6px 10px;border:0;background:none;text-align:left;font-weight:600!important}
.dbl-agents__list{overflow:auto;padding:0 4px 4px}
.dbl-agent{display:flex;align-items:center;gap:8px;padding:4px 4px 4px 6px}
.dbl-agent i{flex:none;width:8px;height:8px;border-radius:50%}
.dbl-agent div{flex:1;min-width:0}
.dbl-agent b,.dbl-agent small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbl-agent b{font-weight:600}
.dbl-agent small{font-size:11px;color:var(--fg-dim)}
.dbl-agent.is-idle b{color:var(--fg-dim)}
.dbl-crew .dbl-rest{width:100%;padding:5px 6px;border:0;border-radius:6px;background:none;text-align:left;color:var(--fg-dim)}
.dbl-crew .dbl-rest:hover{background:var(--bg-hover,var(--border))}
.dbl-crew .dbl-go{flex:none;padding:3px 10px;border:1px solid var(--border);border-radius:999px;background:none}
.dbl-crew .dbl-go:hover{background:var(--bg-hover,var(--border))}`;

export function createCrew(host, camera, effects, { onWork, onGo, made, home } = {}) {
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const agents = new Map(); // id -> {name, lead, running, color, node, ...}
  let runs = [], find = () => null; // who builds, from the scene itself
  let team = [], helpers = []; // who else works on it, from the app
  let waiting = []; // those of them without a part
  let born = 0;
  let palette = [new THREE.Color(0xffffff)];
  let told = "";
  let listed = "";
  let folded = false, whole = false; // whole: the list also shows who is done
  const layer = el("div", "dbl-crew");
  layer.appendChild(el("style", "", CSS));
  const panel = el("div", "dbl-agents");
  panel.hidden = true;
  const head = el("button", "dbl-agents__head");
  head.type = "button";
  head.onclick = safe(() => {
    folded = !folded;
    list.hidden = folded;
    head.setAttribute("aria-expanded", String(!folded));
  });
  head.setAttribute("aria-expanded", "true");
  const title = el("span"), fold = el("span", "", "▾");
  fold.setAttribute("aria-hidden", "true");
  head.append(title, fold);
  const list = el("div", "dbl-agents__list");
  list.onclick = safe((e) => {
    if (e.target.closest(".dbl-rest")) {
      whole = !whole;
      drawList();
      return list.querySelector(".dbl-rest")?.focus({ preventScroll: true });
    }
    const go = e.target.closest("[data-agent]");
    if (go) onGo?.(go.dataset.agent);
  });
  panel.append(head, list);
  host.appendChild(layer);

  function paint(a) {
    const like = (a.helper && agents.get(a.lead)) || a; // a helper has its agent's color
    a.color = palette[like.index % palette.length];
    a.css = `#${a.color.getHexString()}`;
    const { r, g, b } = a.color.clone().convertLinearToSRGB();
    const ink = 0.299 * r + 0.587 * g + 0.114 * b > 0.55 ? "#111" : "#fff";
    a.arrow.setAttribute("fill", a.css);
    for (const n of [a.tag, a.mark]) {
      n.style.background = a.css;
      n.style.color = ink;
    }
  }

  /** ``ids``: everyone there now. An agent's first run takes the place and color it waited with. */
  function make(id, ids) {
    const before = [...agents.values()].find((o) => !ids.has(o.id) && chatOf(o.id) === chatOf(id));
    const cursor = el("div", "dbl-cursor");
    cursor.setAttribute("aria-hidden", "true"); // the list says the same
    cursor.hidden = true;
    cursor.innerHTML = `<svg width="22" height="22" viewBox="0 0 20 20" style="display:block"><path d="${ARROW}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
    const tag = el("span");
    cursor.appendChild(tag);
    const mark = el("button", "dbl-marker");
    mark.type = "button";
    mark.hidden = true;
    mark.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 1l10 5-10 5 3-5z" fill="currentColor"/></svg><span></span>';
    mark.onclick = safe(() => onGo?.(id));
    layer.append(cursor, mark, panel); // the list stays on top
    const a = {
      id, cursor, tag, mark, arrow: cursor.querySelector("path"), index: before ? before.index : born++, name: "", lead: "", running: false, active: false, helper: null, x: 0, y: 0,
      node: null, on: null, part: "", spot: new THREE.Vector3(), at: null, next: 0, listed: true, replaced: false,
    };
    agents.set(id, a);
    paint(a);
    return a;
  }

  /** Who works now: [{id, name, running, parts, lead: {id, name, lead}}]. ``find`` turns a part's
   *  name into its mesh. A lead that builds nothing itself still gets its row in the list. */
  function set(rows, finder) {
    runs = rows;
    find = finder;
    sync();
  }

  /** The whole team, also who has built nothing yet: ``team`` [{id, name, active, lead}] by chat, and
   *  their quick ``helpers`` [{id, chat, task, state, now}], which look things up and build nothing. */
  function setTeam(now) {
    team = now.team || [];
    helpers = now.helpers || [];
    sync();
  }

  function sync() {
    const rows = [...runs], known = new Set(runs.map((r) => r.id));
    for (const r of runs) for (let lead = r.lead; lead; lead = lead.lead) known.add(lead.id);
    const rowOf = (chat) => (known.has(chat) ? chat : [...known].find((id) => chatOf(id) === chat) || chat);
    const led = (lead) => lead && { ...lead, id: rowOf(lead.id), lead: led(lead.lead) };
    for (const t of team) {
      if (rowOf(t.id) !== t.id || known.has(t.id)) continue;
      rows.push({ id: t.id, name: t.name, running: false, lead: t.lead });
      known.add(t.id);
    }
    for (const r of rows.slice(runs.length)) r.lead = led(r.lead);
    for (const h of helpers) rows.push({ id: `helper:${h.id}`, name: h.task || "Looking something up", helper: h, lead: { id: rowOf(h.chat) } });
    const active = new Set(team.filter((t) => t.active).map((t) => rowOf(t.id)));
    const live = new Set(), ids = new Set([...known, ...rows.map((r) => r.id)]);
    for (const row of rows) {
      live.add(row.id);
      const a = agents.get(row.id) || make(row.id, ids);
      a.name = row.name || "Agent";
      a.running = Boolean(row.running);
      a.helper = row.helper || null;
      a.cursor.classList.toggle("is-helper", Boolean(a.helper));
      a.lead = row.lead?.id || "";
      const node = (row.parts || []).map(find).filter(Boolean).pop();
      if (node) a.node = node;
    }
    for (const row of rows) {
      for (let lead = row.lead; lead; lead = lead.lead) {
        if (live.has(lead.id) || row.helper) continue;
        live.add(lead.id);
        const a = agents.get(lead.id) || make(lead.id, ids);
        a.name = lead.name || "Lead";
        a.running = false;
        a.lead = lead.lead?.id || "";
      }
    }
    const chats = new Set([...live].map(chatOf));
    for (const a of agents.values()) {
      a.listed = live.has(a.id);
      a.replaced = !a.listed && chats.has(chatOf(a.id)); // another run of the same chat took over
      a.active = a.helper ? a.helper.state === "working" : active.has(a.id);
      if (!a.listed) a.running = a.active = false;
      a.tag.textContent = a.name;
      if (a.helper) paint(a);
      if (a.listed || made?.(a.id) || (a.at && !a.replaced)) continue;
      a.cursor.remove();
      a.mark.remove();
      agents.delete(a.id);
    }
    waiting = tree().map(([a]) => a).filter((a) => a.active);
    drawList();
  }

  /** Leads first, each with the agents that work for it right below. */
  function tree() {
    const out = [], done = new Set(), all = [...agents.values()].sort((a, b) => a.index - b.index);
    const add = (a, depth) => {
      if (done.has(a.id)) return;
      done.add(a.id);
      out.push([a, depth]);
      for (const b of all) if (b.lead === a.id) add(b, depth + 1);
    };
    const leads = new Set(all.map((a) => a.lead));
    const top = all.filter((a) => !agents.has(a.lead));
    for (const a of [...top.filter((t) => leads.has(t.id)), ...top.filter((t) => !leads.has(t.id))]) add(a, 0);
    for (const a of all) add(a, 0); // two that name each other as lead
    return out;
  }

  function drawList() {
    const rows = tree().map(([a, depth]) => {
      const parts = made?.(a.id) || 0;
      const leads = [...agents.values()].filter((b) => b.lead === a.id && !b.helper).length;
      const has = parts ? `made ${count(parts, "part")}` : leads ? `leads ${count(leads, "agent")}` : "";
      const tool = a.helper?.now?.tool;
      const text = a.helper ? `Quick helper · ${a.active ? (tool ? DOING.find(([is]) => is.test(tool))[1] : "Getting started") : ENDED[a.helper.state] || "Done"}`
        : a.running ? (a.node ? `Working on ${a.node.userData.id}` : "Starting")
          : a.active ? (has ? `Working · ${has}` : "Getting started")
            : has ? has[0].toUpperCase() + has.slice(1) : "Waiting";
      return { id: a.id, name: a.name, css: a.css, depth: Math.min(depth, 3), text, running: a.running || a.active, helper: Boolean(a.helper), go: Boolean(a.node) };
    });
    const key = JSON.stringify([rows, whole]);
    if (key === listed) return;
    listed = key;
    panel.hidden = !rows.length;
    const working = rows.filter((r) => r.running && !r.helper).length, helping = rows.filter((r) => r.running && r.helper).length;
    title.textContent = ["Agents", working ? `${working} working` : rows.filter((r) => !r.helper).length, helping && count(helping, "helper")].filter(Boolean).join(" · ");
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.agent : "";
    // Of a big team: who works, with those it works for, then one line for everybody else.
    const big = rows.length > BIG, keep = new Set();
    for (const r of rows) {
      if (big && !r.running) continue;
      for (let a = agents.get(r.id), n = 0; a && n < 8; a = agents.get(a.lead), n++) keep.add(a.id);
    }
    const done = rows.filter((r) => !keep.has(r.id));
    const line = (r) => {
      const row = el("div", `dbl-agent${r.running ? "" : " is-idle"}`);
      row.style.paddingLeft = `${6 + r.depth * 16}px`;
      const dot = el("i"), text = el("div"), go = el("button", "dbl-go", "Go");
      dot.style.background = r.css;
      const name = el("b", "", r.name), state = el("small", "", r.text);
      name.title = r.name;
      state.title = r.text;
      text.append(name, state);
      go.type = "button";
      go.dataset.agent = r.id;
      go.hidden = !r.go;
      go.title = `Go to ${r.name}`;
      go.setAttribute("aria-label", go.title);
      row.append(dot, text, go);
      return row;
    };
    list.replaceChildren(...rows.filter((r) => keep.has(r.id)).map(line));
    if (done.length) {
      const rest = el("button", "dbl-rest", `${whole ? "▾" : "▸"} ${done.length} not working now`);
      rest.type = "button";
      rest.setAttribute("aria-expanded", String(whole));
      list.append(rest, ...(whole ? done.map(line) : []));
    }
    if (focused) [...list.querySelectorAll("[data-agent]")].find((b) => b.dataset.agent === focused)?.focus({ preventScroll: true });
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

  const goal = new THREE.Vector3(), flat = new THREE.Vector3(), eye = new THREE.Vector3();

  /** The cursor on the part, or a marker at the border that points to where the part is. */
  function put(a) {
    const w = host.clientWidth, h = host.clientHeight;
    flat.copy(a.at).project(camera);
    eye.copy(a.at).applyMatrix4(camera.matrixWorldInverse);
    const out = eye.z > 0 || Math.abs(flat.x) > 1 || Math.abs(flat.y) > 1;
    a.cursor.hidden = out;
    a.mark.hidden = !out;
    if (!out) return point(a, (flat.x * 0.5 + 0.5) * w, (0.5 - flat.y * 0.5) * h);
    const text = `${a.name} · ${a.part}`;
    if (a.said !== text) {
      a.said = a.mark.lastChild.textContent = text;
      a.mark.title = `Go to ${text}`;
      a.wide = 0;
    }
    if (!a.wide) [a.wide, a.tall] = [a.mark.offsetWidth, a.mark.offsetHeight]; // asked once: the browser lays out the page for it
    const x = eye.x || 1e-6, y = -eye.y, { wide, tall } = a;
    const room = Math.min((w / 2 - wide / 2 - 8) / Math.abs(x), (h / 2 - tall / 2 - 8 - (y > 0 ? TOOLBAR : 0)) / Math.max(Math.abs(y), 1e-6));
    a.mark.firstChild.style.transform = `rotate(${Math.atan2(y, x).toFixed(3)}rad)`;
    a.mark.style.transform = `translate(${(w / 2 + x * room - wide / 2).toFixed(1)}px,${(h / 2 + y * room - tall / 2).toFixed(1)}px)`;
  }

  function point(a, x, y) {
    a.x = x;
    a.y = y;
    a.cursor.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
  }

  /** Who works without a part of its own, one below the other: next to the agent it works for, else
   *  at the model, else in the middle of the empty view. */
  function gather() {
    const rows = new Map(); // whose cursor they stand at -> how many already do
    for (const a of waiting) {
      if (a.at) continue;
      let by = agents.get(a.lead);
      for (let n = 0; by && !by.at && n < 8; n++) by = agents.get(by.lead);
      if (by && !by.at) by = undefined;
      const n = (rows.get(by) || 0) + 1;
      rows.set(by, n);
      let x = by?.x, y = by?.y, there = by && !by.cursor.hidden;
      if (!by) {
        const top = home?.();
        flat.set(0, 0.4, 0);
        if (top) flat.copy(top).project(camera);
        there = !top || (flat.z < 1 && Math.abs(flat.x) < 1 && Math.abs(flat.y) < 1);
        x = (flat.x * 0.5 + 0.5) * host.clientWidth;
        y = (0.5 - flat.y * 0.5) * host.clientHeight;
      }
      a.cursor.hidden = !there;
      if (there) point(a, x + 22, y + 12 + 24 * n);
    }
  }

  /** One frame; true while a cursor moves. Between two runs an agent thinks for minutes: its cursor
   *  rests where it was, also when the next run starts over and the part is gone for a moment. */
  function step(now, dt) {
    let any = false;
    const work = [];
    for (const a of agents.values()) {
      const edge = effects.active(a.id, now);
      const node = edge?.node || a.node;
      const busy = a.running || Boolean(edge);
      effects.work(a.id, node && a.running && !edge ? node : null, now);
      if (a.replaced || (!node && !(a.at && a.listed))) {
        a.cursor.hidden = a.mark.hidden = true;
        a.at = a.on = null;
        continue;
      }
      if (a.running && node) work.push({ id: a.id, name: a.name, part: node.userData.id });
      if (agents.size > BIG && !busy && !a.active) { // done: no name tag, and nothing to move with every picture
        if (!a.cursor.hidden) a.cursor.hidden = true;
        if (!a.mark.hidden) a.mark.hidden = true;
        a.at = a.on = null;
        continue;
      }
      if (node && (node !== a.on || (busy && !still && now > a.next))) {
        pickSpot(a, node, edge);
        a.on = node;
        a.part = node.userData.id;
        a.next = now + (edge ? 200 : 600 + Math.random() * 700);
      }
      if (node) goal.copy(a.spot).applyMatrix4(node.matrixWorld);
      else goal.copy(a.at);
      if (!a.at || still) a.at = goal.clone();
      else a.at.lerp(goal, 1 - Math.exp(-dt * (edge ? 12 : 5)));
      const there = a.at.distanceTo(goal) < camera.position.distanceTo(goal) * 1e-3;
      if (there && !busy) a.at.copy(goal);
      if (busy || !there) any = true;
      put(a);
    }
    gather();
    const key = JSON.stringify(work);
    if (key !== told) {
      told = key;
      onWork?.(work);
    }
    return any;
  }

  return {
    set, setTeam, step, drawList,
    /** The agent a change belongs to when the snapshot doesn't say: who named the part, else who works. */
    owner(row, rows) {
      const named = rows.find((a) => (a.parts || []).includes(row));
      return (named || rows.find((a) => a.running) || rows[0])?.id;
    },
    worked(id, node) { const a = agents.get(id); if (a) a.node = node; },
    where: (id) => agents.get(id)?.node,
    works: (id) => Boolean(agents.get(id)?.running),
    forget(node) { for (const a of agents.values()) if (a.node === node) a.node = null; },
    color: (id) => agents.get(id)?.color,
    name: (id) => agents.get(id)?.name || "",
    /** The time-lapse knows only the chat that made a part: its row in the list. */
    idOf: (id) => (!id || agents.has(id) ? id : [...agents.keys()].find((k) => chatOf(k) === id) || id),
    /** The chats behind the list, leads first: several runs of one chat ("id#0", "id#1") are one. */
    people() {
      const out = new Map();
      for (const [a] of tree()) {
        if (a.helper) continue; // it answers its agent only
        const id = chatOf(a.id), known = out.get(id), running = a.running || a.active;
        if (known) known.running ||= running;
        else if (id) out.set(id, { id, name: a.name, running });
      }
      return [...out.values()];
    },
    setPalette(colors) {
      palette = colors;
      agents.forEach(paint);
      drawList();
    },
    cursors: () => [...agents.values()].filter((a) => a.at || !a.cursor.hidden).map((a) => ({ id: a.id, name: a.name, part: a.part, away: !a.mark.hidden })),
    dispose: () => layer.remove(),
  };
}
