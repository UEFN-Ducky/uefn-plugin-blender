/**
 * shell.boot of the 3D view: a button floats above the chat box of every agent that uses the tool
 * BRAND names, until the person closes it ("/blender watch" brings Blender's back). Pressing it opens
 * a 3D view of the scene the agent is building, to fly around in (look only) and to leave notes on
 * for the agents. Two plugins may each load their own copy, with their own brand.
 *
 * It runs in the app's own window because only that can sit above the chat box. Everything is
 * on <body>, placed over the chat with its measured box: React owns the chat's own elements.
 */
(function () {
  "use strict";

  // Which plugin this copy is for: the same as scripts/viewer/brand.json. ``app``: the tool also has a
  // window of its own to watch, next to the runs without one.
  var BRAND = {
    "id": "blender",
    "label": "Blender",
    "global": "__duckyBlenderView",
    "event": "blender_activity",
    "store": "uefn-ducky-blender-live",
    "notes": "uefn-ducky-blender-notes",
    "team": "uefn-ducky-blender-team",
    "command": "blender",
    "app": true,
    "watch": "Watch in 3D",
    "space": "in Blender",
    "light": "Light: the scene's own, or one of Blender's Material Preview"
  };
  var PID = BRAND.id, LABEL = BRAND.label;
  var OPENED = "ducky-3d-view-opened"; // every copy of this script hears when one of them opens its view
  var RECENT_MS = 10 * 60 * 1000; // an older push is history, and an agent this quiet is gone
  var KEEP_MS = 7 * 24 * 3600 * 1000; // a chat's button is remembered this long after its last build
  var COMMAND = new RegExp("^\\s*(?:\\/" + BRAND.command + "|\\[\\/?" + BRAND.command + "\\]\\(skill:" + BRAND.command + "\\))\\s+(watch|close)\\s*$", "i");
  var LOST_MS = 15 * 1000; // a stopped turn never says "done": ask Blender again after this
  var IDLE_POLL_MS = 1500;
  var HEADLESS_POLL_MS = 700; // reading a headless run's files never holds Blender up
  var TEAM_MS = 3000; // how often an open view asks who works on the build
  var FIND_MS = 6000; // how often a working chat is checked for a headless run
  var PARK_MS = 30 * 1000; // an open view nobody can see gives its memory back after this
  var GAP = 10;
  var base = ((document.currentScript && document.currentScript.src) || "").replace(/boot\.js.*$/, "");
  var version = ((document.currentScript && document.currentScript.src) || "").replace(/^[^?]*/, "");

  window.__duckyPluginBootCleanups = window.__duckyPluginBootCleanups || {};
  try { if (window.__duckyPluginBootCleanups[PID]) window.__duckyPluginBootCleanups[PID](); } catch (e) { /* gone */ }

  var chats = {}; // conv id -> {at, running, since, summary, source: "open" | "headless"}
  var shown = ""; // the chat whose Blender the view shows, as "source:conv"
  var openFor = "", here = false; // the chat the view was opened in, and whether it is on screen
  var root = null, dock = null, pill = null, panel = null, stage = null, note = null, title = null, status = null;
  var view = null, open = false, big = false;
  var placeTimer = 0, pollTimer = 0, polling = false, session = 0;
  var since = "", dirty = true, offline = false;
  var working = []; // [{id, name, part}]: which agent is on which part, from the view
  var away = 0, parked = null; // since when nobody sees the view; where the person was when it was put away
  var teamTimer = 0, active = 0; // active: how many agents work on it, also without a part yet

  // ------------------------------------------------------------------ helpers
  function rpc(method, params) {
    var host = window.__duckyPluginHost;
    if (host && host.forPlugin) {
      var mine = host.forPlugin(PID);
      if (mine.call) return Promise.resolve(mine.call(method, params));
    }
    var api = window.pywebview && window.pywebview.api;
    if (api && api.plugin_call) return Promise.resolve(api.plugin_call(PID, method, params));
    return Promise.reject(new Error("Update UEFN Ducky to use the live view"));
  }

  /** The plugin's own settings (Settings, Installed). */
  function setting(id, fallback) {
    try {
      var v = window.__duckyPluginHost.forPlugin(PID).prefs.get()[id];
      return typeof v === "boolean" ? v : fallback;
    } catch (e) { return fallback; }
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function button(cls, label, path, onclick) {
    var b = el("button", cls);
    b.type = "button";
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + path + '"/></svg>';
    b.onclick = onclick;
    return b;
  }

  function chatOf(pane) {
    var group = pane && pane.closest(".editor-group");
    var tab = group && group.querySelector(".editor-tab.is-active[data-tab-id]");
    return tab ? tab.getAttribute("data-tab-id").replace(/^chat:/, "") : "";
  }

  /** The chat being watched, or null when none on screen uses Blender. */
  function current() {
    var pane = findPane();
    return pane ? chatOf(pane) : null;
  }

  /** The rows outlive a restart of the app: the button stays until it is closed. */
  function save() {
    var keep = {};
    Object.keys(chats).forEach(function (id) {
      var c = chats[id];
      if (Date.now() - c.at < KEEP_MS) keep[id] = { at: c.at, source: c.source, name: c.name, item: c.item, closed: c.closed };
    });
    try { localStorage.setItem(BRAND.store, JSON.stringify(keep)); } catch (e) { /* storage is off: this session only */ }
  }

  function restore() {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(BRAND.store)) || {}; } catch (e) { /* none, or not ours */ }
    Object.keys(saved).forEach(function (id) {
      if (Date.now() - saved[id].at < KEEP_MS) Object.assign(rowOf(id), saved[id]);
    });
  }

  /** Where a build is watched. A tool without a window of its own only has runs. */
  function sourceOf(source) { return BRAND.app ? source || "open" : "headless"; }

  function rowOf(id) {
    return chats[id] || (chats[id] = {
      at: 0, running: false, since: 0, summary: "", source: sourceOf(), name: "", item: "", parts: [], lead: null, closed: false,
    });
  }

  // ---------------------------------------------------------------- the chat it sits on
  /** The chat on screen to float over: the one the view was opened in, else the focused one that
   *  uses Blender, else any that does. Never a chat that has nothing to do with Blender. */
  function findPane() {
    var panes = Array.prototype.filter.call(
      document.querySelectorAll(".chat-pane-root:not(.chat-pane-root--hidden):not(.chat-pane-root--popup)"),
      function (p) {
        var row = chats[chatOf(p)];
        return p.getClientRects().length > 0 && row && (!row.closed || (open && chatOf(p) === openFor));
      });
    return panes.filter(function (p) { return open && chatOf(p) === openFor; })[0]
      || panes.filter(function (p) { return p.closest(".editor-group.is-focused"); })[0] || panes[0] || null;
  }

  /** What another plugin's copy of this script shows over the same chat: its button or its view. */
  function others(cls, chat) {
    return Array.prototype.filter.call(document.querySelectorAll(cls), function (n) {
      return !root.contains(n) && n.dataset.chat === chat && n.getClientRects().length > 0;
    });
  }

  /** Buttons over one chat stand side by side, in the order of their names; without room, on top. */
  function shift(chat, room) {
    var wide = 0, tall = 0;
    others(".dbl-dock", chat).forEach(function (n) {
      if (n.dataset.brand >= PID) return;
      wide += n.offsetWidth + GAP;
      tall += n.offsetHeight + GAP;
    });
    return wide + dock.offsetWidth <= room ? { left: wide, up: 0 } : { left: 0, up: tall };
  }

  function place() {
    if (document.hidden) return;
    var pane = findPane();
    var box = pane && pane.querySelector(".chat-pane-input-area");
    here = Boolean(open && box && chatOf(pane) === openFor);
    if (!box || (!here && !setting("live_button", true))) {
      root.hidden = true;
      return;
    }
    var chat = chatOf(pane);
    if (!here && others(".dbl-panel", chat).length) { // another plugin's view is open where the button stands
      root.hidden = true;
      return;
    }
    var area = box.getBoundingClientRect(), whole = pane.getBoundingClientRect();
    var pad = parseFloat(getComputedStyle(box).paddingRight) || 0;
    dock.dataset.chat = panel.dataset.chat = chat;
    root.hidden = false;
    dock.hidden = here;
    panel.hidden = !here;
    if (here && parked) mount(openFor, true);
    if (!here) {
      var by = shift(chat, area.width - pad * 2);
      dock.style.right = Math.round(window.innerWidth - area.right + pad + by.left) + "px";
      dock.style.bottom = Math.round(window.innerHeight - area.top + GAP + by.up) + "px";
      pill.classList.toggle("is-running", chats[chat].running);
      return;
    }
    panel.classList.toggle("is-big", big);
    if (big) return;
    var room = area.top - whole.top - GAP * 2;
    var tall = Math.max(180, Math.min(room, Math.round(whole.height * 0.62)));
    panel.style.left = Math.round(area.left + pad) + "px";
    panel.style.width = Math.round(area.width - pad * 2) + "px";
    panel.style.top = Math.round(area.top - GAP - tall) + "px";
    panel.style.height = tall + "px";
  }

  function hideAll() {
    clearInterval(placeTimer);
    placeTimer = 0;
    if (root) root.hidden = true;
  }

  function show() {
    build();
    if (!placeTimer) placeTimer = setInterval(place, 250);
    place();
    paint();
    save();
  }

  // ------------------------------------------------------------------- the UI
  var CSS = [
    ".dbl-root{position:fixed;inset:0;z-index:35;pointer-events:none;font:13px/1.4 var(--font-ui,inherit);color:var(--fg)}",
    ".dbl-root[hidden],.dbl-root [hidden]{display:none!important}",
    ".dbl-dock{position:fixed;pointer-events:auto;display:flex;align-items:center;height:34px;border:1px solid var(--border);border-radius:999px;background:var(--card);box-shadow:var(--shadow-md);overflow:hidden}",
    ".dbl-pill{display:flex;align-items:center;gap:8px;height:100%;padding:0 6px 0 12px;border:0;background:none;color:var(--fg);font:inherit;font-weight:600;cursor:pointer}",
    ".dbl-pill:hover{background:var(--card-hover)}",
    ".dbl-dock .dbl-icon{height:100%;border-radius:0}",
    ".dbl-root button:focus-visible,.dbl-stage canvas:focus-visible{outline:2px solid var(--border-focus)!important;outline-offset:-2px}",
    ".dbl-dot{flex:none;width:8px;height:8px;border-radius:50%;background:var(--muted)}",
    ".is-running .dbl-dot{background:var(--green);animation:dbl-pulse 1.4s ease-in-out infinite}",
    "@keyframes dbl-pulse{50%{opacity:.35}}",
    "@media (prefers-reduced-motion:reduce){.dbl-dot{animation:none!important}}",
    ".dbl-panel{position:fixed;pointer-events:auto;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--border);border-radius:var(--radius,12px);background:var(--card);box-shadow:var(--shadow-lg)}",
    ".dbl-panel.is-big{inset:44px 12px 12px;width:auto!important;height:auto!important;left:12px!important;top:44px!important}",
    ".dbl-head{display:flex;align-items:center;gap:8px;min-height:38px;padding:0 6px 0 12px;border-bottom:1px solid var(--border)}",
    ".dbl-head strong{flex:0 1 auto;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}",
    ".dbl-status{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-dim)}",
    ".dbl-icon{flex:none;display:grid;place-items:center;width:30px;height:30px;border:0;border-radius:var(--radius-sm,8px);background:none;color:var(--fg-dim);cursor:pointer}",
    ".dbl-icon:hover{background:var(--bg-hover);color:var(--fg)}",
    ".dbl-stage{position:relative;flex:1;min-height:0;background:var(--bg)}",
    ".dbl-note{position:absolute;inset:0;display:grid;place-items:center;padding:24px;text-align:center;color:var(--fg-dim);pointer-events:none}",
  ].join("\n");

  function build() {
    if (root) return;
    root = el("div", "dbl-root");
    root.hidden = true;
    root.appendChild(el("style", "", CSS));

    pill = el("button", "dbl-pill");
    pill.type = "button";
    pill.title = "Watch the agent build in " + LABEL;
    pill.append(el("span", "dbl-dot"), el("span", "", BRAND.watch));
    pill.onclick = function () { openView(current()); };
    dock = el("div", "dbl-dock");
    dock.dataset.brand = PID;
    dock.append(pill, button("dbl-icon dbl-off", "Close (type /" + BRAND.command + " watch to bring it back)", "M18 6 6 18M6 6l12 12", function () {
      closeButton(current());
    }));

    panel = el("section", "dbl-panel");
    panel.setAttribute("aria-label", LABEL + " live view");
    panel.hidden = true;
    var head = el("div", "dbl-head");
    title = el("strong", "dbl-title", LABEL);
    status = el("span", "dbl-status");
    status.setAttribute("role", "status");
    var grow = button("dbl-icon dbl-grow", "Bigger", "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7", function () {
      setBig(!big);
    });
    head.append(
      el("span", "dbl-dot"), title, status,
      grow, button("dbl-icon dbl-close", "Close", "M18 6 6 18M6 6l12 12", dismiss));

    stage = el("div", "dbl-stage");
    note = el("div", "dbl-note");
    stage.appendChild(note);

    panel.append(head, stage);
    panel.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (big) setBig(false);
      else dismiss();
    });
    root.append(dock, panel);
    document.body.appendChild(root);
  }

  function setBig(on) {
    big = on;
    // Browser tabs are native windows drawn over the page: hide them under a big view.
    try { if (window.__duckySetBrowserUiCover) window.__duckySetBrowserUiCover(on); } catch (e) { /* older app */ }
    var grow = panel.querySelector(".dbl-grow");
    grow.title = on ? "Smaller" : "Bigger";
    grow.setAttribute("aria-label", grow.title);
    place();
    if (view) view.focus();
  }

  /** "Working on cowl", or for a team "3 agents: cowl, seat, wheel_FL". */
  function workText() {
    if (active > 1 && active > working.length) {
      return active + " agents working" + (working.length ? ": " + working.map(function (w) { return w.part; }).join(", ") : "");
    }
    if (!working.length) return "Working…";
    if (working.length === 1) return "Working on " + working[0].part;
    return working.length + " agents: " + working.map(function (w) { return w.part; }).join(", ");
  }

  /** The agents in the open Blender, the last one first. A headless reply names its own. */
  function openAgents() {
    return Object.keys(chats).filter(function (id) {
      return chats[id].source === "open" && (chats[id].running || chats[id].parts.length) && Date.now() - chats[id].at < RECENT_MS;
    }).sort(function (a, b) { return chats[b].at - chats[a].at; }).map(function (id) {
      return { id: id, name: chats[id].name, running: chats[id].running, parts: chats[id].parts, lead: chats[id].lead };
    });
  }

  function paint(problem) {
    if (!root) return;
    if (!open) return;
    var last = chats[openFor], running = Boolean((last && last.running) || active);
    panel.classList.toggle("is-running", running);
    title.textContent = title.title = (last && (last.item || last.name)) || LABEL;
    var share = view ? view.loaded() : 1;
    status.textContent = status.title = offline && !active ? LABEL + " isn't open"
      : share > 0 && share < 1 ? "Loading the scene, " + Math.floor(share * 100) + "%"
      : running ? workText()
        : (last && last.summary) || "Up to date";
    if (problem !== undefined) {
      note.textContent = problem;
      note.hidden = !problem;
    }
    // Agents build without a window: "isn't open" would sound as if nobody worked (Jan 1 2027).
    if (offline && !note.hidden) {
      note.textContent = active ? "The agents are working, but nothing they built in " + LABEL + " has reached this view yet" : LABEL + " isn't open";
    }
  }

  function cssColor(name) {
    var probe = el("i");
    probe.style.cssText = "display:none;color:var(" + name + ")";
    root.appendChild(probe);
    var c = getComputedStyle(probe).color;
    probe.remove();
    return /^rgb/.test(c) ? c : "gray";
  }

  // ----------------------------------------------------------------- the view
  var loading = null;
  function loadViewer() {
    if (window[BRAND.global]) return Promise.resolve(window[BRAND.global]);
    if (!loading) {
      loading = new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = base + "viewer.min.js" + version;
        s.dataset.pluginId = PID;
        s.onload = function () { resolve(window[BRAND.global]); };
        s.onerror = function () { loading = null; s.remove(); reject(new Error("The 3D view didn't load")); };
        document.head.appendChild(s);
      });
    }
    return loading;
  }

  function openView(id, quiet) {
    if (id === null || (open && openFor === id)) return;
    closeView();
    window.dispatchEvent(new CustomEvent(OPENED, { detail: { brand: PID, chat: id } }));
    openFor = id;
    open = true;
    parked = null;
    mount(id, quiet);
  }

  /** The view is open but out of sight: its scene leaves the memory until it is looked at again. */
  function park() {
    parked = { spot: view.spot() };
    session += 1;
    clearTimeout(teamTimer);
    dropView();
  }

  function mount(id, quiet) {
    var back = parked && parked.spot;
    parked = null;
    away = 0;
    session += 1;
    var mine = session;
    since = "";
    shown = "";
    dirty = true;
    offline = false;
    show();
    paint("Loading the scene…");
    loadViewer().then(function (lib) {
      if (mine !== session || !open) return;
      view = lib.createView(stage, {
        key: id,
        getPiece: function (key, at) {
          var headless = Boolean(chats[id] && chats[id].source === "headless");
          return rpc("live_piece", { key: key, at: at, source: headless ? "headless" : "open", chat: headless ? id : "" });
        },
        getShapes: function (keys) { return rpc("live_shapes", { keys: keys, chat: id }); },
        getHistory: function () {
          var headless = Boolean(chats[id] && chats[id].source === "headless");
          return rpc("live_history", { source: headless ? "headless" : "open", chat: headless ? id : "" });
        },
        getLook: function (want) { return rpc("live_look", { view: want }); },
        chat: function () { return { id: id, name: (chats[id] && chats[id].name) || "" }; },
        onWork: function (list) { working = list; paint(); },
        onSend: function (out) { return sendNotes(out, (chats[id] && chats[id].item) || ""); },
        onError: broke,
      });
      recolor();
      view.goBack(back);
      if (!quiet) view.focus(); // opened by itself: the person may be typing
      poll(0);
      askTeam();
    }).catch(function (err) {
      if (mine === session) paint(err.message || "This PC can't show 3D here");
    });
  }

  function dropView() {
    try { if (view) view.dispose(); } catch (e) { console.warn("[" + PID + "] live view", e); }
    view = null;
  }

  /** An error of the 3D view stays in its panel, and the button stays above the chat. */
  function broke() {
    session += 1;
    clearTimeout(pollTimer);
    clearTimeout(teamTimer);
    dropView();
    paint("The 3D view stopped. Close it and press " + BRAND.watch + " again.");
  }

  function recolor() {
    if (view) view.setColors({ highlight: cssColor("--accent"), agents: ["--purple", "--green", "--amber", "--blue", "--red"].map(cssColor) });
  }

  /** The person closed it: it doesn't open by itself for this chat again. */
  function dismiss() {
    if (chats[openFor]) chats[openFor].dismissed = true;
    closeView();
  }

  /** The person closed the button: it stays away from this chat until the command brings it back. */
  function closeButton(id) {
    if (open && openFor === id) closeView();
    if (!chats[id]) return;
    chats[id].closed = true;
    save();
    place();
  }

  function watch(id) {
    rpc("live_source", { chat: id }).then(function (out) { return out || {}; }, function () { return {}; }).then(function (out) {
      var known = Boolean(chats[id]), row = rowOf(id);
      if (out.source && (!known || !row.running)) row.source = sourceOf(out.source);
      row.name = out.name || row.name;
      row.item = out.item || row.item;
      row.closed = row.dismissed = false;
      row.at = row.at || Date.now();
      show();
      openView(id);
    });
  }

  // --------------------------------------------------- "/blender watch", "/blender close"
  /** What the chat box says. It is an editable element, and "/blender" picked from its menu a chip in it. */
  function written(box) {
    if ("value" in box) return box.value; // an app from before Sep 27 2026 has a text field
    var copy = box.cloneNode(true);
    copy.querySelectorAll("[data-md]").forEach(function (chip) { chip.replaceWith(chip.dataset.md); });
    return copy.textContent;
  }

  function empty(box) {
    if ("value" in box) Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "");
    else box.replaceChildren();
    box.dispatchEvent(new Event("input", { bubbles: true })); // React takes it over
  }

  /** Plugins can't add commands to the chat box, so this one is taken out before it is sent. */
  function command(box) {
    var m = box && COMMAND.exec(written(box));
    var id = m && chatOf(box.closest(".chat-pane-root"));
    if (!id) return false;
    empty(box);
    if (m[1].toLowerCase() === "watch") watch(id);
    else closeButton(id);
    return true;
  }

  function onCommand(e) {
    var t = e.target, box = null;
    if (!t || !t.closest) return;
    if (e.type === "keydown") {
      if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
      box = t.closest(".chat-pane-textarea");
    } else if (t.closest(".chat-pane-send-target button")) {
      box = t.closest(".chat-pane-root").querySelector(".chat-pane-textarea");
    }
    if (!command(box)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function openByItself(id) {
    if (open || chats[id].dismissed || chats[id].closed || !setting("live_auto_open", false)) return;
    if (current() === id && !(root && others(".dbl-panel", id).length)) openView(id, true);
  }

  /** One view at a time over a chat: another plugin's makes room for this one, and this one for it. */
  function onOpened(e) {
    if (e.detail.brand !== PID && open && openFor === e.detail.chat) closeView(true);
  }
  window.addEventListener(OPENED, onOpened);

  function closeView(quiet) {
    if (!open) return;
    if (big) setBig(false);
    open = false;
    parked = null;
    session += 1;
    clearTimeout(pollTimer);
    clearTimeout(teamTimer);
    dropView();
    working = [];
    active = 0;
    here = false;
    place();
    if (!quiet && !dock.hidden) pill.focus({ preventScroll: true });
  }

  function poll(delay) {
    clearTimeout(pollTimer);
    if (view) pollTimer = setTimeout(ask, delay);
  }

  /** The open Blender answers between calls only (any chat's): asking during one just queues up. */
  function workingNow() {
    return Object.keys(chats).some(function (id) {
      return chats[id].source === "open" && chats[id].running && Date.now() - chats[id].since < LOST_MS;
    });
  }

  function ask() {
    if (!view || polling) return;
    var chat = openFor, row = chats[chat], headless = Boolean(row && row.source === "headless");
    if (document.hidden || !here) {
      away = away || Date.now();
      return Date.now() - away > PARK_MS ? park() : poll(500);
    }
    away = 0;
    if (!headless && workingNow()) return poll(500);
    var mine = session, from = (headless ? "headless:" : "open:") + (headless ? chat : "");
    if (from !== shown) {
      shown = from;
      dirty = true;
    }
    polling = true;
    var asked = dirty ? "" : since;
    dirty = false;
    rpc("live_view", headless ? { since: asked, source: "headless", chat: chat, lean: true } : { known: view.known(), since: asked, source: "open", chat: "" }).then(function (out) {
      polling = false;
      if (mine !== session || !view) return poll(0);
      if (!out || !out.ok) {
        out = out || {};
        offline = Boolean(out.offline);
        dirty = true;
        // Busy: keep what is on screen. Closed or failed: say so when there is nothing to show.
        paint(view.stats().objects ? undefined : out.busy ? LABEL + " is busy with a step. The scene shows up when it's done." : out.error || LABEL + " didn't answer");
        return poll(out.busy ? 3000 : 5000);
      }
      offline = false;
      if (headless) {
        row.running = Boolean(out.running);
        if (out.running || !out.same) row.at = Date.now();
        if (out.script) row.summary = "Built by " + out.script;
        if (out.name) row.name = out.name;
        view.setAgents(out.agents || []);
      } else {
        // It answered, so no call is running: a "done" got lost with a stopped turn.
        Object.keys(chats).forEach(function (id) {
          var c = chats[id];
          if (c.source === "open" && c.running && Date.now() - c.since >= LOST_MS) c.running = false;
        });
        view.setAgents(openAgents());
      }
      var pace = headless ? HEADLESS_POLL_MS : IDLE_POLL_MS, wait = pace;
      if (!out.same) {
        view.apply(out);
        since = out.pending ? "" : out.rev;
        if (out.pending) wait = 0;
        else wait = Math.max(pace, out.ms * 10); // a heavy scene is asked for less often
      }
      var any = view.stats().objects;
      if (any || out.same || !out.pending) paint(any ? "" : view.stats().coming ? "Loading a big model…" : "Waiting for the first part");
      poll(dirty ? 0 : wait);
    }).catch(function (err) { // also a scene it can't draw: ask again, never stand still
      polling = false;
      if (mine !== session || !view) return poll(0);
      dirty = true;
      paint(view.stats().objects ? undefined : (err && err.message) || LABEL + " didn't answer");
      poll(5000);
    });
  }

  // --------------------------------------------------------------------- team
  /** Who works in the app right now: the chats with a running turn, and their quick helpers. An app
   *  without one of the two calls answers with none. */
  function whoWorks() {
    var ask = function (method) { return app(method, []).catch(function () { return null; }); };
    return Promise.all([ask("list_running_agents"), ask("list_helpers")]).then(function (got) {
      var helpers = [];
      Object.keys(got[1] || {}).forEach(function (chat) {
        (Array.isArray(got[1][chat]) ? got[1][chat] : []).forEach(function (h) {
          helpers.push({ id: h.id, chat: chat, task: h.task, state: h.state, now: h.now ? { tool: h.now.tool } : null });
        });
      });
      return { running: Array.isArray(got[0]) ? got[0] : [], helpers: helpers };
    });
  }

  /** An agent is in the view from its first minute, not only once Blender made something. */
  function askTeam() {
    clearTimeout(teamTimer);
    if (!view) return;
    var unseen = document.hidden || !here, mine = session;
    teamTimer = setTimeout(askTeam, unseen ? 500 : TEAM_MS);
    if (unseen) return;
    whoWorks().then(function (now) {
      return rpc("live_team", { chat: openFor, running: now.running }).then(function (out) {
        if (mine !== session || !view || !out || !out.ok) return;
        var team = out.team || [];
        active = team.filter(function (t) { return t.active; }).length;
        view.setTeam({ team: team, helpers: now.helpers.filter(function (h) { return team.some(function (t) { return t.id === h.chat; }); }) });
        paint();
      });
    }).catch(function () { /* the next look has it */ });
  }

  // -------------------------------------------------------------------- notes
  /** One of the app's own calls, the way the chat box makes it. Files go over HTTP when the app
   *  serves its page itself: megabytes through the window's bridge can hang it. */
  function app(method, args, big) {
    var api = window.pywebview && window.pywebview.api;
    var bridge = function () {
      if (!api || !api[method]) throw new Error("update UEFN Ducky to send notes");
      return api[method].apply(api, args);
    };
    if (!big || !/^http/.test(location.protocol)) return Promise.resolve().then(bridge);
    return fetch("/__panel_api/" + method, {
      method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ args: args }),
    }).then(function (r) { return r.ok ? r.json() : null; }, function () { return null; }).then(function (out) {
      return out && out.ok !== false ? out.result : bridge();
    });
  }

  /** Notes from the 3D view as one message to an agent. Its files are saved in that agent's chat
   *  and named by path, so any model and any kind of file works. */
  function sendNotes(out, item) {
    var saving = Promise.resolve();
    out.notes.forEach(function (n) {
      n.files.forEach(function (f) {
        saving = saving.then(function () { return app("save_chat_file", [out.to, f.name, f.data], true); }).then(function (res) {
          if (!res || !res.ok) throw new Error((res && res.error) || f.name + " wasn't saved");
          f.path = res.path;
        });
      });
    });
    return saving.then(function () {
      var text = "My notes on the 3D view" + (item ? " of " + item : "") + ":\n\n" + out.notes.map(function (n, i) {
        var at = n.at.map(function (v) { return v.toFixed(3); }).join(", ");
        return (i + 1) + ". " + (n.part ? "Part `" + n.part + "`" + (n.maker ? ", made by " + n.maker : "") : "The whole model") + ", at (" + at + ") " + BRAND.space
          + (n.text ? "\n" + n.text : "")
          + n.files.map(function (f) { return "\n- " + (f.view ? "What I saw, my spot circled" : "Attached") + ": " + f.path; }).join("");
      }).join("\n\n") + "\n\nOpen the pictures and files first. If other agents build this with you, you decide who does which note, and pass its files on.";
      return app("send_message", [out.to, text, "agent", "", "", [], ""]);
    }).then(function (res) {
      var name = out.name || "the chat";
      if (res && res.held_for_model) return "Sent. Pick a model in " + name + " to start it";
      if (res && res.queued) return "Sent. " + name + " is busy and takes it next";
      if (!res || !res.run_id) throw new Error((res && res.error) || "the chat didn't take it");
      return "Sent to " + name;
    });
  }

  /** The plugin's tab is a walled page that can't reach the chats: it hands its notes to this one,
   *  and asks it who works. */
  function onTabNotes(e) {
    var d = e.data;
    if (!d || (d.channel !== BRAND.notes && d.channel !== BRAND.team) || !d.id) return;
    var ours = Array.prototype.some.call(document.querySelectorAll("iframe"), function (f) {
      return f.contentWindow === e.source && f.src.indexOf("/plugin-ui/" + PID + "/") >= 0;
    });
    if (!ours) return;
    if (d.channel === BRAND.team) {
      if (d.ask) whoWorks().then(function (now) { e.source.postMessage({ channel: d.channel, id: d.id, now: now }, "*"); });
      return;
    }
    var answer = function (ok, text) { e.source.postMessage({ channel: d.channel, id: d.id, ok: ok, text: text }, "*"); };
    Promise.resolve().then(function () { return sendNotes(d.out, d.item); }).then(function (text) { answer(true, text); }, function (err) { answer(false, err.message); });
  }
  window.addEventListener("message", onTabNotes);

  // ------------------------------------------------------------------- events
  function onPush(event) {
    if (!event) return;
    if (event.type === "appearance_changed") return void setTimeout(recolor, 300);
    if (event.type !== BRAND.event || Date.now() - event.at > RECENT_MS) return;
    var id = event.conv_id || "";
    var row = rowOf(id), source = sourceOf(event.source);
    row.lead = event.lead || row.lead;
    if (event.show && !event.replayed) row.closed = row.dismissed = false; // the person asked its agent for the button
    // Its lead and its teammates get the button too: they watch the same build.
    (event.watchers || []).forEach(function (other) {
      if (chats[other]) return;
      Object.assign(rowOf(other), { at: event.at, source: source, item: event.item || "" });
    });
    if (event.name) row.name = event.name;
    if (event.item) row.item = event.item;
    row.at = Math.max(row.at, event.at);
    // Only looking at the open Blender (a status check) never takes the view off a headless run.
    if (event.phase === "look" && source !== "headless" && row.source === "headless") return show();
    if (source !== row.source) {
      row.source = source;
      row.running = false;
      row.summary = "";
    }
    if (row.source === "headless") {
      var over = event.phase === "done" || event.phase === "error";
      row.running = !event.replayed && event.live !== false && !over; // the open view reads the run itself and corrects this
      show();
      if (row.running) openByItself(id);
      return poll(0);
    }
    if (event.phase === "start") {
      if (event.replayed) return; // history: that call is long over
      row.running = true;
      row.since = Date.now();
      if (event.parts && event.parts.length) row.parts = event.parts;
    } else if (event.phase === "done" || event.phase === "error") {
      row.running = false;
      if (event.parts && event.parts.length) row.parts = event.parts;
      if (event.summary) row.summary = event.summary.charAt(0).toUpperCase() + event.summary.slice(1);
      dirty = true;
      poll(0);
    }
    if (view && shown === "open:") view.setAgents(openAgents()); // the cursor goes to the part during the call
    show();
    if (row.running) openByItself(id);
  }

  /** Headless runs announce nothing themselves. Asked only while a chat on screen works or an open
   *  view has nothing to show (a lead waits while its team builds), so an idle app never wakes the plugin. */
  var finding = false;
  function find() {
    if (finding || document.hidden) return;
    if (!(here && offline) && !document.querySelector(".chat-pane-root--running:not(.chat-pane-root--hidden)")) return;
    finding = true;
    rpc("live_runs", {}).then(function (out) {
      finding = false;
      ((out && out.runs) || []).forEach(function (run) {
        var row = chats[run.chat];
        if (row && row.at >= run.at) return;
        onPush({ type: BRAND.event, conv_id: run.chat, phase: "look", source: "headless", at: run.at, name: run.name, item: run.item });
      });
    }, function () { finding = false; });
  }
  var findTimer = setInterval(find, FIND_MS);

  // The app's push bus keeps a wrapper installed before it, and this one passes every push on.
  var prevPush = window.__uefnPanelPush;
  function panelPush(event) {
    try { onPush(event); } catch (e) { console.warn("[" + PID + "] live view", e); }
    if (typeof prevPush === "function") return prevPush.apply(this, arguments);
  }
  window.__uefnPanelPush = panelPush;
  var onResize = function () { if (placeTimer) place(); };
  window.addEventListener("resize", onResize);
  window.addEventListener("keydown", onCommand, true); // before the chat box reads the key
  window.addEventListener("click", onCommand, true);
  restore();
  if (Object.keys(chats).length) show();

  window.__duckyPluginBootCleanups[PID] = function () {
    if (open) closeView();
    clearInterval(findTimer);
    hideAll();
    chats = {};
    window.removeEventListener("resize", onResize);
    window.removeEventListener("message", onTabNotes);
    window.removeEventListener(OPENED, onOpened);
    window.removeEventListener("keydown", onCommand, true);
    window.removeEventListener("click", onCommand, true);
    if (root) root.remove();
    root = null;
    onPush = function () {}; // another plugin may have wrapped this one: stay in the chain, do nothing
    if (window.__uefnPanelPush === panelPush) window.__uefnPanelPush = prevPush;
    delete window[BRAND.global];
  };
})();
