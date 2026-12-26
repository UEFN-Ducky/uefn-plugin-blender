/**
 * The toolbar at the bottom of the view, made like the one under the app's workflow canvas:
 * Select, Hand and Comment, then fit, speed, replay and help.
 */
import { el, iconButton, safe } from "./dom.js";

const CSS = `
.dbl-bottom{position:absolute;left:8px;right:8px;bottom:6px;display:flex;flex-direction:column;align-items:center;gap:6px;pointer-events:none;font:13px/1.4 var(--font-ui,inherit);color:var(--fg)}
.dbl-bottom>*{pointer-events:auto;max-width:100%;box-sizing:border-box}
.dbl-bottom [hidden]{display:none!important}
.dbl-bar,.dbl-float{border:1px solid color-mix(in srgb,var(--border) 70%,transparent);border-radius:var(--radius-sm,8px);background:var(--card);box-shadow:var(--shadow-md)}
.dbl-bar{display:flex;align-items:center;gap:2px;padding:4px}
.dbl-bar>button{display:inline-flex;align-items:center;justify-content:center;min-width:30px;height:32px;padding:0 5px;border:0;border-radius:8px;background:transparent;color:var(--fg-dim);font:inherit;font-variant-numeric:tabular-nums;cursor:pointer;transition:background 120ms ease,color 120ms ease}
.dbl-bar>button:hover,.dbl-bar>button[aria-expanded="true"]{background:var(--bg-hover);color:var(--fg)}
.dbl-bar>button[aria-pressed="true"]{background:var(--bg-hover);color:var(--fg);box-shadow:inset 0 0 0 1px var(--border-light)}
.dbl-bar>.dbl-speed{min-width:44px}
.dbl-sep{flex:0 0 1px;align-self:stretch;margin:6px 2px;background:var(--border)}
.dbl-bottom button:focus-visible{outline:2px solid var(--border-focus);outline-offset:1px}
.dbl-help{display:grid;grid-template-columns:auto 1fr;gap:3px 14px;margin:0;padding:10px 14px;font-size:12px}
.dbl-help dt{font-weight:600}
.dbl-help dd{margin:0;color:var(--fg-dim)}
.dbl-lights{display:grid;grid-template-columns:1fr 1fr;gap:2px;padding:4px}
.dbl-lights button{min-width:104px;height:30px;padding:0 10px;border:0;border-radius:6px;background:none;color:var(--fg);font:inherit;text-align:left;cursor:pointer}
.dbl-lights button:hover{background:var(--bg-hover)}
.dbl-lights button[aria-checked="true"]{background:var(--bg-hover);box-shadow:inset 0 0 0 1px var(--border-light)}`;

/** The scene's own lamps and world, then the lights of Blender's Material Preview (backend/live_view.py LIGHTS). */
const LIGHTS = ["Scene", "Forest", "City", "Courtyard", "Interior", "Night", "Studio", "Sunrise", "Sunset"];

const TOOLS = [
  ["select", "Select (V): click a part to light it up and write a note", '<path d="M5 3l14 7-6 2-2 6z"/>'],
  ["hand", "Hand (H): only move around", '<path d="M8 13V5.5a1.5 1.5 0 013 0V12M11 11.5v-8a1.5 1.5 0 013 0V12M14 12V5a1.5 1.5 0 013 0v7M17 11.5V8a1.5 1.5 0 013 0v6a7 7 0 01-7 7h-1a7 7 0 01-5.6-2.8L3.7 14a1.6 1.6 0 012.5-2L8 14"/>'],
  ["comment", "Comment (C): click anywhere to leave a note", '<path d="M21 11.5a8.4 8.4 0 01-12.2 7.5L3 21l2-5.8A8.5 8.5 0 1121 11.5zM12.5 8.500v6M9.500 11.500h6"/>'],
];
const HELP = [
  ["Right mouse", "Look around"], ["W A S D", "Fly"], ["Q E", "Down, up"], ["Wheel", "Zoom"],
  ["Right mouse + wheel", "Speed"], ["F", "Show everything"], ["V H C", "Select, Hand, Comment"],
];

export function createBar(host, { onTool, onFit, onReplay, onSpeed, onLight, light }) {
  const bottom = el("div", "dbl-bottom");
  bottom.appendChild(el("style", "", CSS));
  const help = el("dl", "dbl-float dbl-help");
  help.hidden = true;
  for (const [key, what] of HELP) help.append(el("dt", "", key), el("dd", "", what));

  const bar = el("div", "dbl-bar");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "3D view");
  const tools = new Map(TOOLS.map(([id, label, shapes]) => {
    const b = iconButton(`dbl-tool dbl-tool-${id}`, label, shapes, () => onTool(id));
    return [id, b];
  }));
  const speed = el("button", "dbl-speed", "1x");
  speed.type = "button";
  speed.title = "Flying speed: hold the right mouse button and turn the wheel. Click for 1x";
  speed.setAttribute("aria-label", "Flying speed 1x");
  speed.onclick = safe(() => onSpeed(1));
  const helper = iconButton("dbl-helper", "Controls", '<circle cx="12" cy="12" r="9.500"/><path d="M9.400 9.200a2.700 2.700 0 015.200 1c0 1.800-2.600 2.400-2.600 4M12 17.400h.01"/>', () => showHelp(help.hidden));
  const lights = el("div", "dbl-float dbl-lights");
  lights.setAttribute("role", "menu");
  lights.setAttribute("aria-label", "Light");
  lights.append(...LIGHTS.map((name) => {
    const b = el("button", "", name);
    b.type = "button";
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(name.toLowerCase() === light));
    b.onclick = safe(() => {
      setLight(name.toLowerCase());
      onLight(name.toLowerCase());
      showLights(false);
      lamp.focus({ preventScroll: true });
    });
    return b;
  }));
  const lamp = iconButton("dbl-lamp", "Light: the scene's own, or one of Blender's Material Preview", '<circle cx="12" cy="12" r="4.500"/><path d="M12 2v2.500M12 19.500V22M4.900 4.900l1.800 1.800M17.300 17.300l1.800 1.800M2 12h2.500M19.500 12H22M4.900 19.100l1.800-1.800M17.300 6.700l1.800-1.800"/>', () => showLights(lights.hidden));
  const sep = () => {
    const s = el("span", "dbl-sep");
    s.setAttribute("aria-hidden", "true");
    return s;
  };
  bar.append(
    ...tools.values(), sep(),
    iconButton("dbl-fit", "Show everything (F)", '<path d="M3 8V5a2 2 0 012-2h3M16 3h3a2 2 0 012 2v3M21 16v3a2 2 0 01-2 2h-3M8 21H5a2 2 0 01-2-2v-3"/>', onFit),
    speed,
    iconButton("dbl-replay", "Time-lapse: watch it being built, from the first part to now", '<path d="M3 12a9 9 0 103-6.700L3 8M3 3v5h5M12 7.500V12l3.500 2"/>', onReplay),
    sep(), lamp, helper);
  bottom.append(help, lights, bar);
  host.appendChild(bottom);

  function setLight(id) {
    for (const o of lights.children) o.setAttribute("aria-checked", String(o.textContent.toLowerCase() === id));
  }
  /** Whether the scene has lamps or a world of its own to show it in. */
  function setScene(has) { lights.firstChild.hidden = !has; }
  setScene(false);
  function showHelp(on) {
    help.hidden = !on;
    helper.setAttribute("aria-expanded", String(on));
    if (on) showLights(false);
  }
  function showLights(on) {
    lights.hidden = !on;
    lamp.setAttribute("aria-expanded", String(on));
    if (on) showHelp(false);
  }
  showHelp(false);
  showLights(false);

  return {
    bottom, bar, setLight, setScene,
    setTool(id) { for (const [name, b] of tools) b.setAttribute("aria-pressed", String(name === id)); },
    setSpeed(v) {
      speed.textContent = `${(v < 1 ? v.toFixed(2) : v.toFixed(1)).replace(/\.?0+$/, "")}x`;
      speed.setAttribute("aria-label", `Flying speed ${speed.textContent}`);
    },
    /** Escape: true when it closed something. */
    escape() {
      if (help.hidden && lights.hidden) return false;
      showHelp(false);
      showLights(false);
      return true;
    },
    dispose: () => bottom.remove(),
  };
}
