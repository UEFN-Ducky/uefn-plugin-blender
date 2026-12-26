/**
 * The person's notes on the model. A click lights a part up and opens a small box next to it; what
 * they write (and the files they add) stays as a numbered pin on that spot while they fly on. As
 * soon as there is a note, a bar above the toolbar sends all of them to an agent they pick.
 * Notes only leave through ``onSend``; Blender is never touched.
 */
import * as THREE from "three";
import { el, iconButton, safe } from "./dom.js";

const MAX_FILE = 50 * 1024 * 1024;
const SHOT_WIDTH = 1280;
const SENT_MS = 6000;
const CLOSE = '<path d="M18 6L6 18M6 6l12 12"/>';
const TRASH = '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>';
const CLIP = '<path d="M21 11l-9 9a5.500 5.500 0 01-8-8l9-9a3.700 3.700 0 015.300 5.300l-9 9a1.800 1.800 0 01-2.600-2.600l8.300-8.300"/>';

const CSS = `
.dbl-notes{position:absolute;inset:0;overflow:hidden;pointer-events:none;font:13px/1.4 var(--font-ui,inherit);color:var(--fg)}
.dbl-notes [hidden]{display:none!important}
.dbl-pin{position:absolute;left:0;top:0;width:24px;height:24px;margin:-26px 0 0 -2px;padding:0;border:2px solid var(--card);border-radius:12px 12px 12px 2px;background:var(--accent);color:var(--fg-inverse);font:600 11px/1 var(--font-ui,inherit);pointer-events:auto;cursor:pointer;will-change:transform}
.dbl-pin.is-open{outline:2px solid var(--accent);outline-offset:1px}
.dbl-notebox{position:absolute;left:0;top:0;width:280px;max-width:calc(100% - 16px);max-height:calc(100% - 16px);overflow:auto;box-sizing:border-box;padding:8px;pointer-events:auto;will-change:transform}
.dbl-notebox__head{display:flex;align-items:center;gap:6px;padding-left:4px}
.dbl-notebox__head div{flex:1;min-width:0}
.dbl-notebox b,.dbl-notebox small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbl-notebox b{font-weight:600}
.dbl-notebox small{font-size:11px;color:var(--fg-dim)}
.dbl-notebox textarea{display:block;width:100%;min-height:58px;max-height:160px;margin:6px 0;padding:7px 9px;box-sizing:border-box;resize:vertical;border:1px solid var(--border);border-radius:var(--radius-sm,8px);background:var(--input-bg,var(--bg));color:var(--fg);font:inherit}
.dbl-notebox textarea:focus{outline:none;border-color:var(--border-focus)}
.dbl-files{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}
.dbl-files:empty{display:none}
.dbl-file{display:flex;align-items:center;gap:4px;max-width:100%;padding:2px 2px 2px 4px;box-sizing:border-box;border:1px solid var(--border);border-radius:6px;font-size:11px}
.dbl-file img{width:30px;height:22px;object-fit:cover;border-radius:3px}
.dbl-file span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbl-error{margin:0 4px 6px;color:var(--red);font-size:12px}
.dbl-row{display:flex;align-items:center;gap:6px}
.dbl-row>i{flex:1}
.dbl-ghost{flex:none;display:inline-grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:6px;background:none;color:var(--fg-dim);cursor:pointer}
.dbl-ghost svg{width:15px;height:15px}
.dbl-file .dbl-ghost{width:18px;height:18px}
.dbl-file .dbl-ghost svg{width:11px;height:11px}
.dbl-ghost:hover{background:var(--bg-hover);color:var(--fg)}
.dbl-text{min-height:28px;padding:0 10px;border:1px solid var(--border);border-radius:var(--radius-sm,8px);background:none;color:var(--fg);font:inherit;cursor:pointer;white-space:nowrap}
.dbl-text:hover{background:var(--bg-hover)}
.dbl-text.is-main{border-color:var(--accent);background:var(--accent);color:var(--fg-inverse);font-weight:600}
.dbl-text:disabled{opacity:.5;cursor:default}
.dbl-notes button:focus-visible,.dbl-send button:focus-visible{outline:2px solid var(--border-focus);outline-offset:1px}
.dbl-send{display:flex;align-items:center;gap:6px;padding:4px}
.dbl-send .dbl-text{border-color:transparent}
.dbl-send .dbl-to{min-width:0;overflow:hidden;text-overflow:ellipsis;border-color:var(--border)}
.dbl-said{padding:6px 12px}
.dbl-list{width:340px;max-height:200px;overflow:auto;padding:4px}
.dbl-list>div{display:flex;align-items:center;gap:4px}
.dbl-pick{flex:1;min-width:0;display:flex;align-items:center;gap:8px;min-height:32px;padding:3px 8px;border:0;border-radius:6px;background:none;color:var(--fg);font:inherit;text-align:left;cursor:pointer}
.dbl-pick:hover,.dbl-pick:focus-visible{background:var(--bg-hover)}
.dbl-pick span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbl-pick em{margin-left:auto;font-style:normal;color:var(--fg-dim);font-size:11px;white-space:nowrap}
@media (prefers-reduced-motion:no-preference){
.dbl-notebox>*,.dbl-send,.dbl-said{animation:dbl-in 160ms cubic-bezier(.2,.8,.2,1)}
@keyframes dbl-in{from{opacity:0;transform:translateY(6px)}}}`;

/** Unsent notes of a chat outlive closing the view, until the app itself is closed. */
const kept = new Map();

const empty = (n) => !n.text.trim() && !n.files.length;
const plural = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`;

function readFile(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`${file.name} couldn't be read`));
    r.readAsDataURL(file);
  });
}

/**
 * ``find(id)`` a part's mesh, ``maker(node)`` who made it, ``people()`` the agents of this build,
 * ``chat()`` the agent notes go to unless the person picks another, ``draw()`` one frame now.
 */
export function createNotes(host, bar, { camera, world, canvas, key, find, maker, people, chat, draw, wake, look, onSend }) {
  let notes = [];
  let open = null; // the note in the box
  let to = null; // the agent the person picked
  let sending = false;
  let said = "", saidTimer = 0;
  let menu = ""; // "list" or "people": which one is open over the send bar

  // ------------------------------------------------------------ the lit part
  const glow = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.38, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  const through = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.14, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
  let lit = null, shells = [];

  function light(node) {
    for (const s of shells) world.remove(s); // the geometry is the part's own
    shells = [];
    lit = node;
    if (!node) return;
    shells = [glow, through].map((m) => {
      const s = new THREE.Mesh(node.geometry, m);
      s.matrixAutoUpdate = false;
      s.renderOrder = 5;
      world.add(s);
      return s;
    });
    follow();
  }

  function follow() {
    for (const s of shells) {
      s.geometry = lit.geometry;
      s.matrix.copy(lit.matrix);
      s.updateMatrixWorld(true);
    }
  }

  // --------------------------------------------------------------- elements
  const layer = el("div", "dbl-notes");
  layer.appendChild(el("style", "", CSS));
  const box = el("div", "dbl-float dbl-notebox");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", "Note");
  box.hidden = true;
  const part = el("b"), by = el("small"), text = el("textarea"), files = el("div", "dbl-files");
  const problem = el("p", "dbl-error"), picker = el("input");
  text.setAttribute("aria-label", "Your note");
  text.placeholder = "Write a note";
  problem.setAttribute("role", "alert");
  picker.type = "file";
  picker.multiple = true;
  picker.hidden = true;
  const names = el("div"), top = el("div", "dbl-notebox__head"), row = el("div", "dbl-row");
  names.append(part, by);
  top.append(names, iconButton("dbl-ghost dbl-close-note", "Close (Esc)", CLOSE, () => { close(); canvas.focus({ preventScroll: true }); }));
  const done = el("button", "dbl-text is-main dbl-done", "Add note");
  done.type = "button";
  done.onclick = safe(() => { close(); canvas.focus({ preventScroll: true }); });
  const bin = iconButton("dbl-ghost dbl-delete", "Delete this note", TRASH, () => drop(open));
  row.append(iconButton("dbl-ghost dbl-attach", "Attach pictures or files", CLIP, () => picker.click()), bin, el("i"), done);
  box.append(top, text, files, problem, row, picker);
  layer.appendChild(box);
  const pins = el("div", "dbl-notes");
  host.insertBefore(pins, bar.bottom); // under the toolbar and its menus; the box goes over them
  host.appendChild(layer);

  const list = el("div", "dbl-float dbl-list"), send = el("div", "dbl-float dbl-send"), told = el("div", "dbl-float dbl-said");
  told.setAttribute("role", "status");
  const count = el("button", "dbl-text dbl-count"), who = el("button", "dbl-text dbl-to"), go = el("button", "dbl-text is-main dbl-go-send", "Send notes");
  for (const b of [count, who, go]) b.type = "button";
  count.onclick = safe(() => showMenu(menu === "list" ? "" : "list"));
  who.onclick = safe(() => showMenu(menu === "people" ? "" : "people"));
  go.onclick = safe(submit);
  send.append(count, who, go);
  bar.bottom.insertBefore(list, bar.bar);
  bar.bottom.insertBefore(told, bar.bar);
  bar.bottom.insertBefore(send, bar.bar);

  // Typing here never flies, never reaches the chat box and never fires the app's shortcuts.
  const keys = safe((e) => {
    if (e.key === "Escape") {
      if (!escape()) return;
      e.preventDefault();
      canvas.focus({ preventScroll: true });
    } else if (e.target === text && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      done.click();
    } else if (menu && (e.key === "ArrowDown" || e.key === "ArrowUp") && list.contains(e.target)) {
      const rows = [...list.querySelectorAll(".dbl-pick")];
      e.preventDefault();
      rows[(rows.indexOf(e.target) + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length]?.focus();
    }
    e.stopPropagation();
  });
  layer.addEventListener("keydown", keys);
  bar.bottom.addEventListener("keydown", keys);
  text.addEventListener("input", safe(() => {
    if (!open) return;
    open.text = text.value;
    paint();
  }));
  picker.addEventListener("change", safe(() => {
    const got = [...picker.files];
    picker.value = "";
    return add(got);
  }));
  layer.addEventListener("paste", safe((e) => {
    e.stopPropagation();
    const got = [...(e.clipboardData?.files || [])];
    if (!got.length) return;
    e.preventDefault();
    return add(got);
  }));
  for (const type of ["dragenter", "dragover", "drop"]) {
    box.addEventListener(type, safe((e) => {
      e.preventDefault();
      e.stopPropagation();
      if (type === "drop") return add([...e.dataTransfer.files]);
    }));
  }

  async function add(got) {
    const note = open;
    problem.textContent = "";
    for (const file of got) {
      try {
        if (file.size > MAX_FILE) throw new Error(`${file.name} is over 50 MB`);
        note?.files.push({ name: file.name || "picture.png", image: file.type.startsWith("image/"), data: await readFile(file) });
      } catch (err) {
        problem.textContent = err.message;
      }
    }
    paint();
    if (note === open) drawBox();
  }

  // ------------------------------------------------------------------ notes
  /** What the person sees now, with a ring where they clicked. */
  function shot(at) {
    draw();
    const wide = Math.min(canvas.width, SHOT_WIDTH), tall = Math.round((canvas.height * wide) / canvas.width);
    const c = document.createElement("canvas");
    c.width = wide;
    c.height = tall;
    const g = c.getContext("2d"), style = getComputedStyle(box);
    g.fillStyle = style.backgroundColor;
    g.fillRect(0, 0, wide, tall);
    g.drawImage(canvas, 0, 0, wide, tall);
    const p = at.clone().project(camera);
    g.strokeStyle = `#${glow.color.getHexString()}`;
    g.lineWidth = Math.max(2, wide / 320);
    g.beginPath();
    g.arc((p.x * 0.5 + 0.5) * wide, (0.5 - p.y * 0.5) * tall, wide / 60, 0, Math.PI * 2);
    g.stroke();
    return c.toDataURL("image/jpeg", 0.85);
  }

  function pin(note) {
    note.pin = el("button", "dbl-pin");
    note.pin.type = "button";
    note.pin.onclick = safe(() => show(note, true));
    pins.appendChild(note.pin);
  }

  /** A click in the scene: ``node`` is the part under it, or null for the model as a whole. */
  function place(node, point, writing) {
    close();
    const note = {
      part: node?.userData.id || "", maker: node ? maker(node) : "", world: point.clone(),
      local: node ? point.clone().applyMatrix4(node.matrixWorld.clone().invert()) : null, text: "", files: [], shot: "",
    };
    notes.push(note);
    pin(note);
    show(note, writing);
    note.shot = shot(point);
    drawBox();
  }

  function show(note, writing) {
    if (open !== note) close();
    open = note;
    light(note.part ? find(note.part) || null : null);
    problem.textContent = "";
    text.value = note.text;
    box.hidden = false;
    drawBox();
    paint();
    step();
    wake();
    if (writing) text.focus({ preventScroll: true });
  }

  function close() {
    const note = open;
    if (!note) return;
    open = null;
    box.hidden = true;
    light(null);
    if (empty(note)) drop(note);
    else paint();
    wake();
  }

  function drop(note) {
    if (!note) return;
    notes = notes.filter((n) => n !== note);
    note.pin.remove();
    if (open === note) close();
    else paint();
  }

  function drawBox() {
    if (!open) return;
    part.textContent = part.title = open.part || "The whole model";
    by.textContent = open.maker ? `Made by ${open.maker}` : "";
    by.hidden = !open.maker;
    const rows = open.files.map((f) => [f.name, f.image && f.data, () => { open.files = open.files.filter((x) => x !== f); }]);
    if (open.shot) rows.unshift(["Your view", open.shot, () => { open.shot = ""; }]);
    files.replaceChildren(...rows.map(([name, image, remove]) => {
      const chip = el("div", "dbl-file");
      if (image) {
        const img = el("img");
        img.src = image;
        img.alt = "";
        chip.appendChild(img);
      }
      const label = el("span", "", name);
      label.title = name;
      chip.append(label, iconButton("dbl-ghost", `Remove ${name}`, CLOSE, () => { remove(); drawBox(); paint(); }));
      return chip;
    }));
  }

  // --------------------------------------------------------------- sending
  const ready = () => notes.filter((n) => !empty(n));

  /** The chat the view belongs to first, then everyone who builds here. */
  function everyone() {
    const first = chat?.(), rows = people();
    if (!first?.id) return rows;
    return [rows.find((p) => p.id === first.id) || first, ...rows.filter((p) => p.id !== first.id)];
  }

  function paint() {
    notes.forEach((n, i) => {
      n.pin.textContent = String(i + 1);
      n.pin.classList.toggle("is-open", n === open);
      n.pin.title = `${n.part || "The whole model"}: ${n.text.trim() || "empty note"}`;
      n.pin.setAttribute("aria-label", `Note ${i + 1}, ${n.pin.title}`);
    });
    const all = ready(), target = to || everyone()[0];
    done.textContent = open && !empty(open) ? "Done" : "Add note";
    done.disabled = !open || empty(open);
    bin.hidden = !open || empty(open);
    send.hidden = !all.length;
    if (!all.length) menu = "";
    count.textContent = plural(all.length, "note");
    count.setAttribute("aria-expanded", String(menu === "list"));
    count.title = "See your notes";
    who.textContent = target ? `To ${target.name || "this chat"} ▾` : "No agent here";
    who.title = "Who gets the notes";
    who.setAttribute("aria-expanded", String(menu === "people"));
    who.disabled = !target;
    go.disabled = sending || !target;
    go.textContent = sending ? "Sending…" : all.length === 1 ? "Send note" : "Send notes";
    told.hidden = !said;
    told.textContent = said;
    list.hidden = !menu;
  }

  function showMenu(which) {
    menu = which;
    if (menu) bar.escape(); // one panel at a time
    paint();
    if (!menu) return;
    const rows = menu === "list" ? ready().map((n) => {
      const line = el("div"), pick = el("button", "dbl-pick");
      pick.type = "button";
      pick.append(el("span", "", `${notes.indexOf(n) + 1}. ${n.text.trim() || plural(n.files.length, "file")}`), el("em", "", n.part || "The whole model"));
      pick.title = "Go to this note";
      pick.onclick = safe(() => {
        showMenu("");
        look(n.part ? find(n.part) || null : null, n.world);
        show(n, true);
      });
      line.append(pick, iconButton("dbl-ghost", "Delete this note", TRASH, () => { drop(n); showMenu(ready().length ? "list" : ""); }));
      return line;
    }) : everyone().map((p, i) => {
      const line = el("div"), pick = el("button", "dbl-pick");
      pick.type = "button";
      pick.append(el("span", "", p.name || "This chat"), el("em", "", i === 0 && chat?.()?.id === p.id ? "This chat" : p.running ? "Working" : ""));
      pick.onclick = safe(() => {
        to = p;
        showMenu("");
        who.focus({ preventScroll: true });
      });
      line.appendChild(pick);
      return line;
    });
    list.replaceChildren(...rows);
    list.querySelector(".dbl-pick")?.focus({ preventScroll: true });
  }

  function say(words) {
    said = words;
    clearTimeout(saidTimer);
    if (words) saidTimer = setTimeout(() => say(""), SENT_MS);
    paint();
  }

  async function submit() {
    const target = to || everyone()[0];
    close();
    const all = ready();
    if (sending || !target || !all.length) return;
    sending = true;
    menu = "";
    said = "";
    paint();
    const at = new THREE.Vector3();
    try {
      const answer = await onSend({
        to: target.id, name: target.name || "",
        notes: all.map((n) => ({
          part: n.part, maker: n.maker, text: n.text.trim(), at: world.worldToLocal(at.copy(n.world)).toArray(),
          files: [...(n.shot ? [{ name: "view.jpg", view: true, data: n.shot }] : []), ...n.files.map(({ name, data }) => ({ name, data }))],
        })),
      });
      sending = false;
      for (const n of all) drop(n);
      say(answer || `Sent to ${target.name || "the agent"}`);
    } catch (err) {
      sending = false;
      say(`Not sent: ${err?.message || "the chat didn't answer"}. Your notes are still here.`);
    }
  }

  // ------------------------------------------------------------- every frame
  const spot = new THREE.Vector3();
  function step() {
    const w = host.clientWidth, h = host.clientHeight;
    if (open?.part) {
      const node = find(open.part) || null;
      if (node !== lit) light(node);
      else if (lit) follow();
    }
    for (const n of notes) {
      const node = n.local && find(n.part);
      if (node) n.world.copy(n.local).applyMatrix4(node.matrixWorld); // the pin goes with its part
      spot.copy(n.world).project(camera);
      const x = (spot.x * 0.5 + 0.5) * w, y = (0.5 - spot.y * 0.5) * h;
      const seen = spot.z < 1 && x > -20 && x < w + 20 && y > -20 && y < h + 20;
      n.pin.hidden = !seen;
      n.pin.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
      if (n !== open || (!seen && n.boxed)) continue; // out of sight: the box waits where it was
      n.boxed = true;
      const wide = box.offsetWidth, tall = box.offsetHeight;
      const left = x + 28 + wide > w - 8 ? x - 16 - wide : x + 28;
      box.style.transform = `translate(${Math.max(8, Math.min(left, w - wide - 8)).toFixed(0)}px,${Math.max(8, Math.min(y - 40, h - tall - 8)).toFixed(0)}px)`;
    }
  }

  /** Escape: true when it closed something. */
  function escape() {
    if (menu) showMenu("");
    else if (bar.escape()) return true;
    else if (open) close();
    else return false;
    return true;
  }

  for (const n of kept.get(key) || []) {
    notes.push(n);
    pin(n);
  }
  kept.delete(key);
  paint();

  return {
    place, close, escape, step, paint,
    setAccent: (color) => { glow.color.copy(color); through.color.copy(color); },
    state: () => ({ notes: notes.length, open: open ? open.part || "*" : "", lit: lit?.userData.id || "" }),
    dispose() {
      close();
      clearTimeout(saidTimer);
      if (notes.length) kept.set(key, notes);
      glow.dispose();
      through.dispose();
      bar.bottom.removeEventListener("keydown", keys);
      layer.remove();
      pins.remove();
    },
  };
}
