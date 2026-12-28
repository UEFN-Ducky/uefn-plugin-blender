/**
 * The Blender tab (Settings, Installed, Blender and the header button): every Blender building
 * right now, a 3D view of the picked one, its parts, and the files Blender saved.
 */
(function () {
  "use strict";

  // The same as in scripts/viewer/brand.json (scripts/test_live_view_ui.py compares them).
  var BRAND = { global: "__duckyBlenderView", notes: "uefn-ducky-blender-notes", team: "uefn-ducky-blender-team" };
  var OPEN = "open"; // the pick for the open Blender; a headless run is picked as "run:<chat>"
  var $ = function (id) { return document.getElementById(id); };
  var CHANNEL = "uefn-plugin-ui", NOTES = BRAND.notes, TEAM = BRAND.team;
  var waiting = {}, asked = 0;
  var state = { online: false, runs: [], files: [] };
  var pick = "", chosen = false; // chosen: the person picked it, so a new run doesn't take over
  var PARK_MS = 30 * 1000, away = 0, parked = null; // a hidden tab gives its scene's memory back, and keeps the person's place
  var view = null, since = "", polling = false, timer = 0, listTimer = 0, drawn = {}, working = [];
  var FOLDER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
  var FILE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 7.5v9L12 21l8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9"/></svg>';

  function esc(text) {
    return String(text == null ? "" : text).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
  }

  /** Asks the app. The kit has no bridge of its own in every app version. */
  function call(method, params) {
    return new Promise(function (resolve, reject) {
      var id = "blender-" + (++asked);
      waiting[id] = { resolve: resolve, reject: reject };
      parent.postMessage({ channel: CHANNEL, id: id, method: method, params: params || {} }, "*");
    });
  }

  /** Runs one of the plugin's own functions; its error text is thrown. */
  function rpc(method, params) {
    return call("plugin.call", { method: method, params: params || {} }).then(function (out) {
      if (!out || out.ok === false) throw new Error((out && out.error) || "Blender didn't answer");
      return out;
    });
  }

  window.addEventListener("message", function (ev) {
    var data = ev.data;
    if (ev.source !== parent || !data || data.channel !== CHANNEL) return;
    var w = data.id && waiting[data.id];
    if (w) {
      delete waiting[data.id];
      if (data.ok) w.resolve(data.result);
      else w.reject(new Error(data.error || "The app didn't answer"));
    }
    if (data.event) onEvent(data.event);
  });

  function ago(ms) {
    var s = Math.max(0, (Date.now() - ms) / 1000);
    return s < 60 ? "just now" : s < 3600 ? Math.floor(s / 60) + " min ago" : s < 86400 ? Math.floor(s / 3600) + " h ago" : Math.floor(s / 86400) + " d ago";
  }

  function size(bytes) {
    return bytes < 1048576 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
  }

  function hidden() { return document.documentElement.hasAttribute("data-dk-hidden"); }
  /** The build a pick means. A team is one build: whichever of its agents the pick names, it is this row. */
  function rowOf(key) { return state.runs.find(function (r) { return (r.chats || [r.chat]).some(function (c) { return "run:" + c === key; }); }); }
  function run() { return rowOf(pick); }

  /** Repaints a list only when it changed, so hover, focus and scroll survive the next look. */
  function draw(id, html) {
    if (drawn[id] === html) return;
    drawn[id] = html;
    var focused = document.activeElement && $(id).contains(document.activeElement) && document.activeElement.dataset.key;
    $(id).innerHTML = html;
    if (focused) {
      var back = Array.prototype.find.call($(id).querySelectorAll("[data-key]"), function (n) { return n.dataset.key === focused; });
      if (back) back.focus({ preventScroll: true });
    }
  }

  function fail(err) {
    $("error").textContent = err ? err.message || String(err) : "";
    $("error").hidden = !err;
  }

  function act(button, work) {
    button.disabled = true;
    fail(null);
    return work().catch(fail).then(function () { button.disabled = false; });
  }

  // -------------------------------------------------------------------- lists
  function build(key, dot, title, text) {
    var on = key === pick || (rowOf(key) && rowOf(key) === run());
    return '<div class="row"><button class="dk-nav-item" data-key="' + esc(key) + '"' + (on ? ' aria-current="page"' : "") +
      '><span class="dot ' + dot + '"></span><span class="row__text"><b>' + esc(title) + "</b><span>" + esc(text) + "</span></span></button></div>";
  }

  /** "Working on cowl", or for a team "3 agents: cowl, seat, wheel_FL". */
  function workText() {
    return working.length === 1 ? "Working on " + working[0].part
      : working.length + " agents: " + working.map(function (w) { return w.part; }).join(", ");
  }

  function paint() {
    draw("builds", state.runs.map(function (r) {
      var team = r.agents > 1;
      return build("run:" + r.chat, r.running ? "is-live" : "", r.title,
        (r.item ? r.item + " · " : "") + (team ? r.agents + " agents · " : "") + (r.running ? (team ? r.live + " building" : "Building") : "Finished " + ago(r.at)) +
        " · " + r.parts + (r.parts === 1 ? " part" : " parts") + (r.script && !team ? " · " + r.script : ""));
    }).join("") + build(OPEN, state.online ? "is-on" : "", "Open Blender", state.online ? "Connected" : "Not running"));

    draw("files", !state.files ? '<div class="dk-loading">Looking for files</div>' : state.files.map(function (f) {
      var opens = f.kind === "blend";
      return '<div class="row"><button class="dk-nav-item" data-key="' + esc(f.path) + '" data-do="' + (opens ? "open" : "show") + '" title="' +
        esc((opens ? "Open in Blender: " : "Show in folder: ") + f.path) + '">' + FILE + '<span class="row__text"><b>' + esc(f.name) + "</b><span>" +
        esc(size(f.size) + " · " + ago(f.at)) + '</span></span></button><button class="dk-btn dk-btn--ghost dk-btn--icon" data-do="show" data-key="show:' +
        esc(f.path) + '" title="Show in folder" aria-label="Show ' + esc(f.name) + ' in its folder">' + FOLDER + "</button></div>";
    }).join("") || '<div class="none">Models that Blender saves or exports show up here</div>');

    var r = run(), open = pick === OPEN;
    $("title").textContent = open ? "Open Blender" : r ? r.item || r.title : "Blender";
    $("dot").className = "dot " + (r && r.running ? "is-live" : open && state.online ? "is-on" : "");
    var share = view ? view.loaded() : 1;
    $("status").textContent = share > 0 && share < 1 ? "Loading the scene, " + Math.floor(share * 100) + "%" : working.length ? workText()
      : r ? (r.running ? "Building" : "Finished " + ago(r.at)) + (r.script && !(r.agents > 1) ? " · " + r.script : "")
      : open ? (state.online ? "Connected" : "Not running") : "";
    $("start").hidden = !open || state.online;
    $("save").hidden = !open || !state.online;
    $("stop").hidden = !(r && r.running && (r.live || 1) === 1); // of several, nobody could tell which one it ends
  }

  var byName = new Intl.Collator(undefined, { numeric: true }).compare; // ``localeCompare`` makes one for every pair: a second for 3000 parts

  function parts() {
    var list = view ? view.parts() : [];
    $("parts-title").textContent = list.length ? "Parts · " + list.length : "Parts";
    list.sort(function (a, b) { return byName(a.id, b.id); });
    draw("parts", list.slice(0, 400).map(function (p) {
      return '<button class="dk-nav-item" data-key="' + esc(p.id) + '" title="' + esc("Show " + p.id) + '"><span>' + esc(p.id) + "</span><span>" + (p.tool ? esc(p.tool) + " · " : "") +
        (p.tris < 1000 ? p.tris : (p.tris / 1000).toFixed(p.tris < 10000 ? 1 : 0) + "k") + "</span></button>";
    }).join("") || '<div class="none">Nothing built yet</div>');
  }

  function choose(key, byPerson) {
    chosen = chosen || byPerson;
    var same = key === pick || (rowOf(key) && rowOf(key) === run());
    if (same && (view || !byPerson)) return; // a view that stopped starts again with a press
    pick = key;
    parked = null;
    since = "";
    fail(null);
    start();
    paint();
  }

  function look() {
    clearTimeout(listTimer);
    listTimer = setTimeout(look, 3000);
    if (hidden()) return;
    if (parked) start();
    rpc("studio", {}).then(function (out) {
      state = out;
      var live = state.runs.find(function (r) { return r.running; });
      var last = live || state.runs[0]; // newest first
      if (!pick || (!chosen && live)) choose(last && (live || !state.online || Date.now() - last.at < 3600e3) ? "run:" + last.chat : OPEN, false);
      if (view && pick === OPEN) view.setAgents(state.agents || []);
      askTeam();
      paint();
    }, function (err) {
      if (!pick) draw("builds", '<div class="dk-error">' + esc(err.message) + "</div>");
    });
  }

  /** Who works on the picked build. The app's own window knows who runs (ui/boot.js answers). */
  function askTeam() {
    if (view && pick.indexOf("run:") === 0 && pick.length > 4) parent.postMessage({ channel: TEAM, id: pick, ask: true }, "*");
  }
  window.addEventListener("message", function (ev) {
    var d = ev.data;
    if (ev.source !== parent || !d || d.channel !== TEAM || !d.now || d.id !== pick) return;
    var mine = view;
    rpc("live_team", { chat: pick.slice(4), running: d.now.running }).then(function (out) {
      if (!view || view !== mine) return;
      var team = out.team || [];
      view.setTeam({ team: team, helpers: d.now.helpers.filter(function (h) { return team.some(function (t) { return t.id === h.chat; }); }) });
    }).catch(function () { /* the next look has it */ });
  });

  // ------------------------------------------------------------------ 3D view
  function color(name) {
    var probe = document.createElement("i");
    probe.style.cssText = "display:none;color:var(" + name + ")";
    document.body.appendChild(probe);
    var c = getComputedStyle(probe).color;
    probe.remove();
    return /^rgb/.test(c) ? c : "gray";
  }

  function recolor() { if (view) view.setColors({ highlight: color("--accent"), agents: ["--purple", "--green", "--amber", "--blue", "--red"].map(color) }); }

  function note(title, text) {
    $("note").hidden = !title;
    $("note").innerHTML = title ? '<div class="dk-empty__title">' + esc(title) + "</div>" + esc(text || "") : "";
  }

  /** A fresh view for every pick: its own camera, and the parts build themselves again. */
  function start() {
    var back = parked && parked.spot;
    if (view) view.dispose();
    view = parked = null;
    away = 0;
    working = [];
    note("Loading the scene");
    var from = pick;
    try {
      view = window[BRAND.global].createView($("stage"), {
        key: pick,
        getPiece: function (key, at) {
          return rpc("live_piece", { key: key, at: at, source: from === OPEN ? "open" : "headless", chat: from === OPEN ? "" : from.slice(4) });
        },
        getShapes: function (keys) { return rpc("live_shapes", { keys: keys, chat: from.slice(4) }); },
        onParts: function () { if (view) parts(); paint(); },
        getHistory: function () { return rpc("live_history", { source: from === OPEN ? "open" : "headless", chat: from === OPEN ? "" : from.slice(4) }); },
        getLook: function (want) { return rpc("live_look", { view: want }); },
        chat: function () { var r = run(); return r && r.chat ? { id: r.chat, name: r.title } : null; },
        onWork: function (list) { working = list; paint(); },
        onSend: sendNotes,
        onError: function () {
          view.dispose();
          view = null;
          note("The 3D view stopped", "Press the build in the list to start it again");
        },
      });
    } catch (err) {
      return note("This PC can't show 3D here", err.message);
    }
    recolor();
    view.goBack(back);
    parts();
    poll(0);
  }

  /** This page can't reach the chats: ui/boot.js in the app's own window sends the notes. */
  function sendNotes(out) {
    var r = run(), id = "notes-" + (++asked);
    return new Promise(function (resolve, reject) {
      var late = setTimeout(function () { end(reject, new Error("the app didn't answer")); }, 60000);
      function end(how, value) {
        clearTimeout(late);
        window.removeEventListener("message", hear);
        how(value);
      }
      function hear(ev) {
        var d = ev.data;
        if (ev.source !== parent || !d || d.channel !== NOTES || d.id !== id) return;
        if (d.ok) end(resolve, d.text);
        else end(reject, new Error(d.text));
      }
      window.addEventListener("message", hear);
      parent.postMessage({ channel: NOTES, id: id, out: out, item: r ? r.item || r.title : "" }, "*");
    });
  }

  function poll(wait) {
    clearTimeout(timer);
    timer = setTimeout(ask, wait);
  }

  function ask() {
    if (!view || polling) return;
    if (hidden()) {
      away = away || Date.now();
      if (Date.now() - away < PARK_MS) return poll(600);
      parked = { spot: view.spot() }; // nobody sees the tab: its scene leaves the memory
      view.dispose();
      view = null;
      since = "";
      return;
    }
    away = 0;
    var mine = view, r = pick !== OPEN;
    polling = true;
    rpc("live_view", r ? { since: since, source: "headless", chat: pick.slice(4), lean: true } : { known: view.known(), since: since, source: "open", chat: "" }).then(function (out) {
      polling = false;
      if (mine !== view) return poll(0);
      var wait = r ? 700 : 1500;
      if (r) view.setAgents(out.agents || []);
      if (!out.same) {
        view.apply(out);
        since = out.pending ? "" : out.rev;
        wait = out.pending ? 0 : Math.max(wait, out.ms * 10);
      }
      var any = view.stats().objects;
      if (any || out.same || !out.pending) note(any ? "" : "Nothing built yet", "Parts show up here as they are made");
      poll(wait);
    }).catch(function (err) { // also a scene it can't draw: ask again, never stand still
      polling = false;
      if (mine !== view) return poll(0);
      since = "";
      // Busy with a step, or closed: what is on screen stays.
      if (!view.stats().objects) {
        if (r || state.online) note(err.message, "");
        else note("Blender isn't open", "Start it here, or ask a ducky to build something");
      }
      poll(3000);
    });
  }

  // ------------------------------------------------------------------ actions
  $("builds").onclick = function (e) {
    var b = e.target.closest("[data-key]");
    if (b) choose(b.dataset.key, true);
  };
  $("files").onclick = function (e) {
    var b = e.target.closest("[data-do]");
    if (!b) return;
    var path = b.dataset.key.replace(/^show:/, "");
    act(b, function () { return rpc(b.dataset.do === "open" ? "studio_open_file" : "studio_show_file", { path: path }); });
  };
  $("parts").onclick = function (e) {
    var b = e.target.closest("[data-key]");
    if (b && view) view.showPart(b.dataset.key);
  };
  $("start").onclick = function () { act(this, function () { return rpc("studio_start", {}).then(look); }); };
  $("save").onclick = function () {
    act(this, function () {
      return rpc("studio_save", {}).then(function (out) {
        state.files = out.files;
        paint();
        $("status").textContent = "Saved " + out.path.replace(/^.*[\\/]/, "");
      });
    });
  };
  $("stop").onclick = function () {
    var r = run(), button = this;
    if (!r) return;
    call("ui.confirm", {
      title: "Stop this run?", message: "Blender ends right away. What " + (r.script || "the script") + " did not save yet is lost.", confirm: "Stop it", danger: true,
    }).then(function (out) {
      if (out && out.confirmed) act(button, function () { return rpc("studio_stop", { chat: r.chat, pid: r.pid }).then(look); });
    });
  };

  function onEvent(e) {
    if (e.type === "appearance_theme") setTimeout(recolor, 50);
    if (e.type === "panel.visibility" && e.visible) { look(); poll(0); }
  }
  look();
})();
