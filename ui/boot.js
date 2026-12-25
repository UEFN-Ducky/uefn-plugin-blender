/**
 * Blender shell.boot: while an agent uses Blender, a button floats above the chat box. Pressing
 * it opens a 3D view of the scene the agent is building, to fly around in (look only).
 *
 * It runs in the app's own window because only that can sit above the chat box. Everything is
 * on <body>, placed over the chat with its measured box: React owns the chat's own elements.
 */
(function () {
  "use strict";

  var PID = "blender";
  var RECENT_MS = 10 * 60 * 1000; // the button stays this long after the last Blender call
  var LOST_MS = 15 * 1000; // a stopped turn never says "done": ask Blender again after this
  var IDLE_POLL_MS = 1500;
  var HEADLESS_POLL_MS = 700; // reading a headless run's files never holds Blender up
  var FIND_MS = 6000; // how often a working chat is checked for a headless run
  var GAP = 10;
  var base = ((document.currentScript && document.currentScript.src) || "").replace(/boot\.js.*$/, "");
  var version = ((document.currentScript && document.currentScript.src) || "").replace(/^[^?]*/, "");

  window.__duckyPluginBootCleanups = window.__duckyPluginBootCleanups || {};
  try { if (window.__duckyPluginBootCleanups[PID]) window.__duckyPluginBootCleanups[PID](); } catch (e) { /* gone */ }

  var chats = {}; // conv id -> {at, running, since, summary, source: "open" | "headless"}
  var shown = ""; // the chat whose Blender the view shows, as "source:conv"
  var root = null, pill = null, panel = null, stage = null, note = null, title = null, status = null, speedLabel = null;
  var view = null, open = false, big = false;
  var placeTimer = 0, pollTimer = 0, polling = false, session = 0;
  var since = "", dirty = true, offline = false;
  var working = []; // [{id, name, part}]: which agent is on which part, from the view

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

  /** The plugin's own settings (Settings, Installed, Blender). */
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

  /** The chat being watched: the one on screen when it uses Blender, else the last that did. */
  function current() {
    var here = chatOf(findPane());
    if (chats[here]) return here;
    var best = null;
    Object.keys(chats).forEach(function (id) {
      if (best === null || chats[id].at > chats[best].at) best = id;
    });
    return best;
  }

  // ---------------------------------------------------------------- the chat it sits on
  /** The visible chat to float over: the one using Blender, else the focused one. */
  function findPane() {
    var panes = Array.prototype.filter.call(
      document.querySelectorAll(".chat-pane-root:not(.chat-pane-root--hidden):not(.chat-pane-root--popup)"),
      function (p) { return p.getClientRects().length > 0; });
    var uses = panes.filter(function (p) {
      var row = chats[chatOf(p)];
      return row && Date.now() - row.at < RECENT_MS;
    });
    var focused = panes.filter(function (p) { return p.closest(".editor-group.is-focused"); });
    return uses[0] || focused[0] || panes[0] || null;
  }

  function place() {
    var last = chats[current()];
    var wanted = open || (setting("live_button", true) && last && (last.running || Date.now() - last.at < RECENT_MS));
    if (!wanted) return hideAll();
    var pane = findPane();
    var box = pane && pane.querySelector(".chat-pane-input-area");
    if (!box) {
      root.hidden = true;
      return;
    }
    var area = box.getBoundingClientRect(), whole = pane.getBoundingClientRect();
    var pad = parseFloat(getComputedStyle(box).paddingRight) || 0;
    root.hidden = false;
    pill.hidden = open;
    panel.hidden = !open;
    if (!open) {
      pill.style.right = Math.round(window.innerWidth - area.right + pad) + "px";
      pill.style.bottom = Math.round(window.innerHeight - area.top + GAP) + "px";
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
    if (!placeTimer) placeTimer = setInterval(place, 200);
    place();
    paint();
  }

  // ------------------------------------------------------------------- the UI
  var CSS = [
    ".dbl-root{position:fixed;inset:0;z-index:35;pointer-events:none;font:13px/1.4 var(--font-ui,inherit);color:var(--fg)}",
    ".dbl-root[hidden],.dbl-root [hidden]{display:none!important}",
    ".dbl-pill{position:fixed;pointer-events:auto;display:flex;align-items:center;gap:8px;height:34px;padding:0 14px 0 12px;max-width:320px;border:1px solid var(--border);border-radius:999px;background:var(--card);color:var(--fg);box-shadow:var(--shadow-md);font:inherit;font-weight:600;cursor:pointer}",
    ".dbl-pill:hover{background:var(--card-hover);border-color:var(--border-light)}",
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
    ".dbl-foot{display:flex;gap:4px 14px;flex-wrap:wrap;align-items:center;min-height:28px;padding:4px 12px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}",
    ".dbl-foot b{color:var(--fg-dim);font-weight:600}",
    ".dbl-speed{margin-left:auto}",
  ].join("\n");

  function build() {
    if (root) return;
    root = el("div", "dbl-root");
    root.hidden = true;
    root.appendChild(el("style", "", CSS));

    pill = el("button", "dbl-pill");
    pill.type = "button";
    pill.title = "Watch the agent build in Blender";
    pill.append(el("span", "dbl-dot"), el("span", "", "Watch in 3D"));
    pill.onclick = function () { openView(); };

    panel = el("section", "dbl-panel");
    panel.setAttribute("aria-label", "Blender live view");
    panel.hidden = true;
    var head = el("div", "dbl-head");
    title = el("strong", "dbl-title", "Blender");
    status = el("span", "dbl-status");
    status.setAttribute("role", "status");
    var grow = button("dbl-icon dbl-grow", "Bigger", "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7", function () {
      setBig(!big);
    });
    head.append(
      el("span", "dbl-dot"), title, status,
      button("dbl-icon dbl-replay", "Replay the build", "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5", function () {
        if (view) { view.replay(); view.focus(); }
      }),
      button("dbl-icon dbl-fit", "Show everything (F)", "M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3M12 9v6M9 12h6", function () {
        if (view) { view.frameAll(); view.focus(); }
      }),
      grow, button("dbl-icon dbl-close", "Close", "M18 6 6 18M6 6l12 12", dismiss));

    stage = el("div", "dbl-stage");
    note = el("div", "dbl-note");
    stage.appendChild(note);

    var foot = el("div", "dbl-foot");
    [["Right mouse", "look"], ["W A S D", "fly"], ["Q E", "down, up"], ["Wheel", "zoom"], ["F", "show everything"]].forEach(function (row) {
      var s = el("span");
      s.append(el("b", "", row[0]), " " + row[1]);
      foot.appendChild(s);
    });
    speedLabel = el("span", "dbl-speed", "Speed 1x");
    speedLabel.title = "Hold the right mouse button and turn the wheel";
    foot.appendChild(speedLabel);

    panel.append(head, stage, foot);
    panel.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (big) setBig(false);
      else dismiss();
    });
    root.append(pill, panel);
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
    if (!working.length) return "Working…";
    if (working.length === 1) return "Working on " + working[0].part;
    return working.length + " agents: " + working.map(function (w) { return w.part; }).join(", ");
  }

  /** The agents in the open Blender, the last one first. A headless reply names its own. */
  function openAgents() {
    return Object.keys(chats).filter(function (id) {
      return chats[id].source === "open" && (chats[id].running || chats[id].parts.length) && Date.now() - chats[id].at < RECENT_MS;
    }).sort(function (a, b) { return chats[b].at - chats[a].at; }).map(function (id) {
      return { id: id, name: chats[id].name, running: chats[id].running, parts: chats[id].parts };
    });
  }

  function paint(problem) {
    if (!root) return;
    var last = chats[current()], running = Boolean(last && last.running);
    pill.classList.toggle("is-running", running);
    panel.classList.toggle("is-running", running);
    title.textContent = title.title = (last && (last.item || last.name)) || "Blender";
    status.textContent = status.title = offline ? "Blender isn't open"
      : running ? workText()
        : (last && last.summary) || "Up to date";
    if (problem !== undefined) {
      note.textContent = problem;
      note.hidden = !problem;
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
    if (window.__duckyBlenderView) return Promise.resolve(window.__duckyBlenderView);
    if (!loading) {
      loading = new Promise(function (resolve, reject) {
        var s = document.createElement("script");
        s.src = base + "viewer.min.js" + version;
        s.dataset.pluginId = PID;
        s.onload = function () { resolve(window.__duckyBlenderView); };
        s.onerror = function () { loading = null; s.remove(); reject(new Error("The 3D view didn't load")); };
        document.head.appendChild(s);
      });
    }
    return loading;
  }

  function openView(quiet) {
    if (open) return;
    open = true;
    session += 1;
    var mine = session;
    since = "";
    shown = "";
    dirty = true;
    show();
    paint("Loading the scene…");
    loadViewer().then(function (lib) {
      if (mine !== session || !open) return;
      view = lib.createView(stage, {
        onSpeed: function (v) { speedLabel.textContent = "Speed " + (v < 1 ? v.toFixed(2) : v.toFixed(1)).replace(/\.?0+$/, "") + "x"; },
        onWork: function (list) { working = list; paint(); },
      });
      recolor();
      if (!quiet) view.focus(); // opened by itself: the person may be typing
      poll(0);
    }).catch(function (err) {
      if (mine === session) paint(err.message || "This PC can't show 3D here");
    });
  }

  function recolor() {
    if (view) view.setColors({ line: cssColor("--muted"), highlight: cssColor("--accent"), agents: ["--purple", "--green", "--amber", "--blue", "--red"].map(cssColor) });
  }

  /** The person closed it: it doesn't open by itself for this chat again. */
  function dismiss() {
    var id = current();
    if (id !== null) chats[id].dismissed = true;
    closeView();
  }

  function openByItself(id) {
    if (open || chats[id].dismissed || !setting("live_auto_open", false)) return;
    if (chatOf(findPane()) === id) openView(true);
  }

  function closeView() {
    if (!open) return;
    if (big) setBig(false);
    open = false;
    session += 1;
    clearTimeout(pollTimer);
    if (view) view.dispose();
    view = null;
    working = [];
    speedLabel.textContent = "Speed 1x";
    place();
    if (!pill.hidden) pill.focus({ preventScroll: true });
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
    var chat = current(), row = chats[chat], headless = Boolean(row && row.source === "headless");
    if (document.hidden || root.hidden || (!headless && workingNow())) return poll(500);
    var mine = session, from = (headless ? "headless:" : "open:") + (headless ? chat : "");
    if (from !== shown) {
      shown = from;
      dirty = true;
    }
    polling = true;
    var asked = dirty ? "" : since;
    dirty = false;
    rpc("live_view", {
      known: view.known(), since: asked, source: headless ? "headless" : "open", chat: headless ? chat : "",
    }).then(function (out) {
      polling = false;
      if (mine !== session || !view) return poll(0);
      if (!out || !out.ok) {
        out = out || {};
        offline = Boolean(out.offline);
        dirty = true;
        // Busy: keep what is on screen. Closed or failed: say so when there is nothing to show.
        paint(view.stats().objects ? undefined : out.busy ? "Blender is busy with a step. The scene shows up when it's done." : out.error || "Blender didn't answer");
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
      if (any || out.same || !out.pending) paint(any ? "" : "Waiting for the first part");
      poll(dirty ? 0 : wait);
    }, function (err) {
      polling = false;
      if (mine !== session || !view) return poll(0);
      dirty = true;
      paint(view.stats().objects ? undefined : (err && err.message) || "Blender didn't answer");
      poll(5000);
    });
  }

  // ------------------------------------------------------------------- events
  function onPush(event) {
    if (!event) return;
    if (event.type === "appearance_changed") return void setTimeout(recolor, 300);
    if (event.type !== "blender_activity" || Date.now() - event.at > RECENT_MS) return;
    var id = event.conv_id || "";
    var row = chats[id] || (chats[id] = { at: 0, running: false, since: 0, summary: "", source: "open", name: "", item: "", parts: [] });
    if (event.name) row.name = event.name;
    if (event.item) row.item = event.item;
    row.at = Math.max(row.at, event.at);
    // Only looking at the open Blender (a status check) never takes the view off a headless run.
    if (event.phase === "look" && event.source !== "headless" && row.source === "headless") return show();
    if ((event.source || "open") !== row.source) {
      row.source = event.source || "open";
      row.running = false;
      row.summary = "";
    }
    if (row.source === "headless") {
      row.running = !event.replayed && event.live !== false; // the open view reads the run itself and corrects this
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

  /** Headless runs announce nothing themselves. Asked only while a chat on screen works, so an
   *  idle app never wakes the plugin. */
  var finding = false;
  function find() {
    if (finding || document.hidden || !document.querySelector(".chat-pane-root--running:not(.chat-pane-root--hidden)")) return;
    finding = true;
    rpc("live_runs", {}).then(function (out) {
      finding = false;
      ((out && out.runs) || []).forEach(function (run) {
        var row = chats[run.chat];
        if (row && row.at >= run.at) return;
        onPush({ type: "blender_activity", conv_id: run.chat, phase: "look", source: "headless", at: run.at, name: run.name, item: run.item });
      });
    }, function () { finding = false; });
  }
  var findTimer = setInterval(find, FIND_MS);

  // The app's push bus keeps a wrapper installed before it, and this one passes every push on.
  var prevPush = window.__uefnPanelPush;
  function panelPush(event) {
    try { onPush(event); } catch (e) { console.warn("[blender] live view", e); }
    if (typeof prevPush === "function") return prevPush.apply(this, arguments);
  }
  window.__uefnPanelPush = panelPush;
  var onResize = function () { if (placeTimer) place(); };
  window.addEventListener("resize", onResize);

  window.__duckyPluginBootCleanups[PID] = function () {
    if (open) closeView();
    clearInterval(findTimer);
    hideAll();
    chats = {};
    window.removeEventListener("resize", onResize);
    if (root) root.remove();
    root = null;
    onPush = function () {}; // another plugin may have wrapped this one: stay in the chain, do nothing
    if (window.__uefnPanelPush === panelPush) window.__uefnPanelPush = prevPush;
    delete window.__duckyBlenderView;
  };
})();
