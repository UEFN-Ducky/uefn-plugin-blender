/**
 * The time-lapse: a line above the toolbar, always there, to play or drag through how the model came
 * to be, from its first part to now. Its steps are read when it is first used. Agents think for minutes between two parts, so the line runs on steps with
 * short pauses, not on the clock; the label says when each step really was.
 */
import { el, iconButton, safe } from "./dom.js";

const GAP_S = [0.12, 1.2]; // between two steps
const LONGEST_S = 60; // of the whole time-lapse at 1x
const SPEEDS = [1, 2, 4, 0.5];
const PLAY = '<path d="M7 4.500l12 7.500-12 7.500z"/>', PAUSE = '<path d="M8 5v14M16 5v14"/>';

const CSS = `
.dbl-time{display:flex;align-items:center;gap:4px;width:min(620px,100%);padding:4px 6px}
.dbl-time button{flex:none;display:grid;place-items:center;min-width:30px;height:30px;padding:0 5px;border:0;border-radius:6px;background:none;color:var(--fg);font:inherit;font-variant-numeric:tabular-nums;cursor:pointer}
.dbl-time button:hover{background:var(--bg-hover)}
.dbl-time input{flex:1;min-width:60px;height:24px;margin:0 4px;accent-color:var(--accent);cursor:pointer}
.dbl-time input:focus-visible{outline:2px solid var(--border-focus);outline-offset:2px;border-radius:4px}
.dbl-time output{flex:none;min-width:128px;font-size:12px;text-align:right;color:var(--fg-dim);font-variant-numeric:tabular-nums;white-space:nowrap}`;

/** Every single part as a step of its own: {at, t, o} or {at, t, gone}. ``has(id)``: only what the model still has. */
export function stepsOf(events, has) {
  const steps = [];
  let t = 0, last = 0;
  const add = (at, what) => {
    t += steps.length ? Math.min(Math.max(at - last, GAP_S[0]), GAP_S[1]) : GAP_S[0];
    last = at;
    steps.push({ at, t, ...what });
  };
  for (const e of events) {
    for (const id of e.gone) if (has(id)) add(e.at, { gone: id });
    for (const o of e.set) if (has(o.id)) add(e.at, { o: { ...o, by: e.by } });
  }
  const fit = Math.min(1, LONGEST_S / Math.max(t, 0.001));
  for (const s of steps) s.t *= fit;
  return steps;
}

/** ``load()`` gives the steps, ``show(objects, quiet)`` puts the model at one moment, ``live(quiet)`` back to now. */
export function createTimeline(bottom, { load, show, live, onEmpty }) {
  let steps = [], at = 0, shown = -1, speed = 1, frame = 0, last = 0, stale = false, session = 0;
  let open = false, loading = false; // open: the steps are here or on their way
  const panel = el("div", "dbl-float dbl-time");
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-label", "Time-lapse");
  const play = iconButton("dbl-play", "Play", PLAY, () => (frame ? pause() : open ? start() : begin()));
  const line = el("input");
  line.type = "range";
  line.min = 0;
  line.max = 1000;
  line.value = 1000;
  line.title = "Drag to see how it was built";
  line.setAttribute("aria-label", "Time-lapse");
  const label = el("output", "", "Now");
  const pace = el("button", "dbl-pace", "1x");
  pace.type = "button";
  pace.title = "Time-lapse speed";
  pace.setAttribute("aria-label", "Time-lapse speed 1x");
  pace.onclick = safe(() => {
    speed = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    pace.textContent = `${speed}x`;
    pace.setAttribute("aria-label", `Time-lapse speed ${speed}x`);
  });
  const end = iconButton("dbl-endtime", "Back to now", '<path d="M18 6L6 18M6 6l12 12"/>', close);
  end.hidden = true;
  panel.append(el("style", "", CSS), play, line, label, pace, end);
  panel.addEventListener("keydown", safe((e) => {
    if (e.key !== "Escape") return e.stopPropagation();
    if (!open) return; // Escape is the view's own
    e.stopPropagation();
    close();
  }));
  bottom.prepend(panel);
  const total = () => (steps.length ? steps[steps.length - 1].t : 0);

  line.oninput = safe(async () => {
    pause();
    if (loading) return; // where it is let go counts once the steps are here
    if (!open && !(await fetchSteps())) return;
    at = (line.value / 1000) * total();
    put(true);
  });

  function icon() {
    play.querySelector("svg").innerHTML = frame ? PAUSE : PLAY;
    play.title = frame ? "Pause" : "Play";
    play.setAttribute("aria-label", play.title);
  }

  function when(s) {
    const d = new Date(s * 1000), today = d.toDateString() === new Date().toDateString();
    return d.toLocaleString([], { ...(today ? {} : { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit" });
  }

  /** The model as it was at ``at``. ``quiet``: dragged there, so nothing builds itself on the way. */
  function put(quiet) {
    let n = 0;
    while (n < steps.length && steps[n].t <= at + 1e-6) n += 1;
    line.value = total() ? Math.round((at / total()) * 1000) : 1000;
    if (n === shown) return;
    shown = n;
    const parts = new Map();
    for (const s of steps.slice(0, n)) {
      if (s.gone) parts.delete(s.gone);
      else parts.set(s.o.id, s.o);
    }
    const now = n === steps.length;
    label.textContent = `${now ? "Now" : n ? when(steps[n - 1].at) : "Start"} · ${parts.size} ${parts.size === 1 ? "part" : "parts"}`;
    line.setAttribute("aria-valuetext", label.textContent);
    if (now) live(quiet);
    else show([...parts.values()], quiet);
  }

  const run = safe((now) => {
    frame = 0;
    at = Math.min(at + Math.min((now - last) / 1000, 0.1) * speed, total());
    last = now;
    put(false);
    if (at < total()) frame = requestAnimationFrame(run);
    else icon();
  });

  async function start() {
    if (loading) return;
    if (at >= total() - 1e-6) {
      if (stale && !(await fetchSteps())) return;
      at = 0;
      put(true);
    }
    last = performance.now();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(run);
    icon();
  }

  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    icon();
  }

  async function fetchSteps() {
    const mine = ++session;
    open = loading = true;
    end.hidden = false;
    label.textContent = "Loading";
    const got = await load().catch(() => []);
    if (mine !== session) return false;
    loading = false;
    steps = got;
    stale = false;
    shown = -1;
    if (steps.length > 1) return true;
    close();
    label.textContent = "Nothing recorded yet";
    return false;
  }

  /** Plays from the first part; pressed again, from the first part again. */
  async function begin() {
    pause();
    if (!(await fetchSteps())) return onEmpty();
    at = total();
    start();
  }

  function close() {
    pause();
    session += 1;
    open = loading = false;
    end.hidden = true;
    steps = [];
    at = 0;
    shown = -1;
    line.value = 1000;
    label.textContent = "Now";
    line.removeAttribute("aria-valuetext");
    live(true);
  }

  return {
    open: begin, close,
    /** The model changed meanwhile: the next time it plays it starts with the new steps. */
    changed() {
      stale = true;
      if (!open) label.textContent = "Now";
    },
    state: () => ({ open, playing: Boolean(frame), at, total: total(), steps: steps.length }),
    dispose() { cancelAnimationFrame(frame); session += 1; },
  };
}
