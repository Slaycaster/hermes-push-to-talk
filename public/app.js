// Push-to-talk client. Plain script, no build step, no modules.
//
// Tap: start listening. Tap again: send. Or hold and release.
// Tap while Hermes is speaking: stop it and start listening.
// Tap while thinking: stop waiting (Hermes may still answer; the reply lands under Earlier).
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var body = document.body;
  var btn = $("talk");
  var labelEl = $("label");
  var subEl = $("sub");
  var youEl = $("you");
  var replyEl = $("reply");
  var historyEl = $("history");
  var player = $("player");

  // A cookie already exists if we got this page, so drop #key=... from the address bar.
  if (location.hash) history.replaceState(null, "", location.pathname);

  var cfg = { maxRecordSeconds: 60, tts: true };
  var state = "idle";
  var generation = 0; // bumps when we stop caring about the current turn
  var ctx = null;
  var unlocked = false;
  var rec = null;
  var stream = null;
  var chunks = [];
  var recStartedAt = 0;
  var maxTimer = 0;
  var tickTimer = 0;
  var pressAt = 0;
  var pressStarted = false;
  var wakeLock = null;
  var shownTurn = "";

  // 0-length WAV: played once inside the first tap so iOS lets us play the reply later.
  var SILENT_WAV = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";

  function setState(s, label, sub) {
    state = s;
    body.setAttribute("data-state", s);
    labelEl.textContent = label;
    subEl.textContent = sub || "";
    btn.setAttribute("aria-label", label + (sub ? ". " + sub : ""));
    if (s === "idle" || s === "error") releaseWake(); else holdWake();
  }

  // ---------- sound cues ----------

  function ensureAudio() {
    try {
      if (!ctx) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (AC) ctx = new AC();
      }
      if (ctx && ctx.state === "suspended") ctx.resume();
    } catch (e) { ctx = null; }
    if (!unlocked) {
      unlocked = true;
      try {
        player.src = SILENT_WAV;
        var p = player.play();
        if (p && p.catch) p.catch(function () {});
      } catch (e) { /* ignore */ }
    }
  }

  // Returns how long the cue lasts in ms.
  function tones(freqs, dur, gap, type, vol) {
    if (!ctx) return 0;
    var t = ctx.currentTime + 0.02;
    freqs.forEach(function (f) {
      var osc = ctx.createOscillator();
      var g = ctx.createGain();
      osc.type = type;
      osc.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(g).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + dur + 0.02);
      t += dur + gap;
    });
    return Math.round((t - ctx.currentTime) * 1000);
  }
  var cueStart = function () { buzz(30); return tones([660, 990], 0.1, 0.03, "sine", 0.45); };
  var cueStop = function () { buzz(30); return tones([990, 520], 0.1, 0.03, "sine", 0.45); };
  var cueError = function () { buzz([60, 60, 60]); return tones([240, 180], 0.18, 0.05, "square", 0.18); };

  function buzz(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* ignore */ }
  }

  function holdWake() {
    if (wakeLock || !navigator.wakeLock) return;
    navigator.wakeLock.request("screen").then(function (l) { wakeLock = l; }, function () {});
  }
  function releaseWake() {
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
  }

  // ---------- recording ----------

  function pickMime() {
    if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
    var types = ["audio/webm;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
    for (var i = 0; i < types.length; i++) if (MediaRecorder.isTypeSupported(types[i])) return types[i];
    return "";
  }

  function micError(e) {
    var name = e && e.name;
    if (name === "NotAllowedError" || name === "SecurityError") return "Microphone blocked. Allow it for this site in the browser settings.";
    if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found.";
    if (name === "NotReadableError") return "The microphone is busy in another app.";
    return "Microphone error: " + ((e && e.message) || name || "unknown");
  }

  function startListening() {
    if (!window.isSecureContext) return fail("The microphone needs HTTPS. Open the https:// address.");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
      return fail("This browser cannot record audio.");
    }
    generation++;
    player.pause();
    setState("listening", "Starting mic…", "");
    var myGen = generation;
    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      .then(function (s) {
        if (myGen !== generation || state !== "listening") { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s;
        var mime = pickMime();
        try {
          rec = mime ? new MediaRecorder(s, { mimeType: mime }) : new MediaRecorder(s);
        } catch (e) {
          stopTracks();
          return fail("Could not start recording: " + e.message);
        }
        chunks = [];
        rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
        rec.onstop = onRecorded;
        // Beep first, then record, so the cue is not in the audio.
        var wait = cueStart();
        setTimeout(function () {
          if (!rec || myGen !== generation || state !== "listening") return;
          rec.start(1000);
          recStartedAt = Date.now();
          setState("listening", "Listening", "Tap to send");
          tickTimer = setInterval(tick, 500);
          maxTimer = setTimeout(stopListening, cfg.maxRecordSeconds * 1000);
        }, wait);
      }, function (e) {
        if (myGen === generation) fail(micError(e));
      });
  }

  function tick() {
    if (state !== "listening" || !recStartedAt) return;
    var s = Math.floor((Date.now() - recStartedAt) / 1000);
    subEl.textContent = Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0") + " · tap to send";
  }

  function isRecording() { return rec && rec.state === "recording"; }

  function stopListening() {
    clearTimeout(maxTimer);
    clearInterval(tickTimer);
    if (!isRecording()) {
      // Tapped during "Starting mic…": cancel.
      generation++;
      stopTracks();
      rec = null;
      return setState("idle", "Tap to talk", "");
    }
    rec.stop();
    cueStop();
    setState("thinking", "Sending…", "");
  }

  function stopTracks() {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null;
  }

  function onRecorded() {
    var r = rec;
    rec = null;
    stopTracks(); // free the mic before playback so phones route audio to the speaker
    var type = (r && r.mimeType) || (chunks[0] && chunks[0].type) || "audio/webm";
    var blob = new Blob(chunks, { type: type });
    chunks = [];
    if (Date.now() - recStartedAt < 600 || blob.size < 800) {
      cueError();
      return setState("idle", "Too short", "Tap, speak, then tap again");
    }
    submit(blob, type);
  }

  // ---------- server ----------

  function submit(payload, type) {
    var myGen = ++generation;
    setState("thinking", "Sending…", "");
    youEl.textContent = "";
    replyEl.textContent = "";
    fetch("/api/turn", {
      method: "POST",
      headers: { "Content-Type": type, "X-PTT": "1" },
      credentials: "same-origin",
      body: payload,
    }).then(function (res) {
      if (res.status === 401) return signedOut();
      return res.json().then(function (t) {
        if (!res.ok) return fail(t.error || "Upload failed (" + res.status + ")");
        poll(t.id, myGen);
      });
    }).catch(function () {
      if (myGen === generation) fail("No connection to the server.");
    });
  }

  function poll(id, myGen) {
    var started = Date.now();
    var misses = 0;
    function again() { setTimeout(step, 700); }
    function step() {
      if (myGen !== generation) return;
      fetch("/api/turn/" + id, { cache: "no-store", credentials: "same-origin" })
        .then(function (res) {
          if (res.status === 401) { signedOut(); return null; }
          return res.json().then(function (t) { if (!res.ok) throw new Error(t.error); return t; });
        })
        .then(function (t) {
          if (!t || myGen !== generation) return;
          misses = 0;
          if (t.transcript) youEl.textContent = t.transcript;
          if (t.reply) {
            replyEl.textContent = plain(t.reply);
            shownTurn = id;
          }
          switch (t.status) {
            case "transcribing": setState("thinking", "Transcribing…", ""); break;
            case "thinking": setState("thinking", "Thinking…", t.tool || "Tap to stop waiting"); break;
            case "voicing": setState("thinking", "Almost ready…", ""); break;
            case "empty":
              cueError();
              return setState("idle", "Didn't catch that", "Tap and try again");
            case "error":
              return fail(t.error || "Something went wrong");
            case "done":
              loadHistory();
              if (t.hasAudio) return play(id, myGen);
              return setState("idle", "Reply on screen", t.speechError ? "No audio: " + t.speechError : "Tap to talk");
          }
          if (Date.now() - started > 11 * 60 * 1000) return fail("Hermes is taking too long.");
          again();
        })
        .catch(function () {
          if (myGen !== generation) return;
          if (++misses > 10) return fail("Lost the connection while waiting.");
          again();
        });
    }
    again();
  }

  function play(id, myGen) {
    player.onended = function () { if (state === "speaking" && myGen === generation) setState("idle", "Tap to talk", ""); };
    player.onerror = function () { if (state === "speaking" && myGen === generation) fail("Could not play the reply audio."); };
    player.src = "/api/turn/" + id + "/audio";
    setState("speaking", "Speaking", "Tap to talk again");
    var p = player.play();
    if (p && p.catch) {
      p.catch(function () {
        // Autoplay refused (no recent tap on this page). One tap plays it.
        if (myGen === generation) setState("ready", "Tap to hear", "The reply is ready");
      });
    }
  }

  // Light markdown cleanup for on-screen text. Always rendered with textContent, never as HTML.
  function plain(text) {
    return String(text)
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/`([^`\n]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 ($2)");
  }

  function fail(msg) {
    cueError();
    setState("error", "Problem", msg);
  }

  function signedOut() {
    setState("error", "Signed out", "Open your bookmarked link again");
  }

  function loadHistory() {
    fetch("/api/history", { cache: "no-store", credentials: "same-origin" })
      .then(function (r) { return r.ok ? r.json() : { history: [] }; })
      .then(function (j) {
        // The newest exchange is already shown in large type above.
        var items = (j.history || []).filter(function (h) { return h.id !== shownTurn; }).reverse();
        historyEl.textContent = "";
        items.forEach(function (h) {
          var li = document.createElement("li");
          var q = document.createElement("span");
          q.className = "q";
          q.textContent = h.transcript;
          li.appendChild(q);
          li.appendChild(document.createTextNode(plain(h.reply)));
          historyEl.appendChild(li);
        });
      })
      .catch(function () {});
  }

  // ---------- input ----------

  function press() {
    ensureAudio();
    pressAt = Date.now();
    pressStarted = false;
    switch (state) {
      case "idle":
      case "error":
        pressStarted = true;
        return startListening();
      case "listening":
        return stopListening();
      case "thinking":
        generation++;
        return setState("idle", "Stopped waiting", "Any late reply shows under Earlier");
      case "speaking":
        player.pause();
        pressStarted = true;
        return startListening();
      case "ready":
        setState("speaking", "Speaking", "Tap to talk again");
        var p = player.play();
        if (p && p.catch) p.catch(function () { fail("Could not play the reply audio."); });
        return;
    }
  }

  // Hold-to-talk: if the press that started recording lasts long enough, releasing sends.
  function release() {
    if (pressStarted && state === "listening" && isRecording() &&
        Date.now() - pressAt > 700 && Date.now() - recStartedAt > 400) {
      stopListening();
    }
    pressStarted = false;
  }

  btn.addEventListener("pointerdown", function (e) {
    if (e.button !== undefined && e.button !== 0) return;
    e.preventDefault();
    press();
  });
  btn.addEventListener("pointerup", release);
  btn.addEventListener("pointercancel", release);
  btn.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  btn.addEventListener("keydown", function (e) {
    if ((e.key === " " || e.key === "Enter") && !e.repeat) { e.preventDefault(); press(); }
  });
  btn.addEventListener("keyup", function (e) {
    if (e.key === " " || e.key === "Enter") release();
  });

  document.addEventListener("visibilitychange", function () {
    if (document.hidden && state === "listening") stopListening();
  });

  // ---------- footer ----------

  var themeBtn = $("theme");
  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    themeBtn.textContent = t === "dark" ? "Light" : "Dark";
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", t === "dark" ? "#0b0d10" : "#ffffff");
  }
  var saved = "dark";
  try { saved = localStorage.getItem("ptt-theme") || "dark"; } catch (e) { /* ignore */ }
  applyTheme(saved);
  themeBtn.addEventListener("click", function () {
    var next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    applyTheme(next);
    try { localStorage.setItem("ptt-theme", next); } catch (e) { /* ignore */ }
  });

  $("signout").addEventListener("click", function () {
    fetch("/api/logout", { method: "POST", credentials: "same-origin" }).finally(function () { location.replace("/"); });
  });

  // ---------- start ----------

  fetch("/api/config", { cache: "no-store", credentials: "same-origin" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (c) { if (c) cfg = c; })
    .catch(function () {});
  loadHistory();
  setState("idle", "Tap to talk", window.isSecureContext ? "Tap once, speak, tap again" : "Needs HTTPS for the mic");
})();
