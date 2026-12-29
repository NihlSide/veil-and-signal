// Tool 3: Living Lexicon — generative oracle driven by multi-channel sensor coincidence & movement.
// Honest framing: detects physical disturbances (movement, light shifts, taps, phone tilt) and maps
// them via cosine similarity onto a deterministic lexicon. Does NOT decode thoughts or detect entities.
import {
  GRID_SIZE,
  COINCIDENCE_DEFAULTS,
  getCompiledLexicon,
  mapQuestionToClusters,
  extractCameraFeatures,
  MultiChannelCoincidenceDetector,
  classifyReturnToWord,
  projectSignature2D,
  PersonalLexiconStore,
} from "./lexicon-engine.js";
import { createSession, appendSessionEvent, closeSession } from "./sessions.js";

// Compact, legible single-stroke/multi-stroke vector paths for A-Z (normalized 0..1 x, 0..1 y)
const STROKE_FONT = {
  A: [[[0,1],[0.5,0],[1,1]], [[0.22,0.65],[0.78,0.65]]],
  B: [[[0,1],[0,0],[0.7,0],[0.9,0.2],[0.7,0.48],[0,0.48]], [[0.7,0.48],[0.95,0.72],[0.7,1],[0,1]]],
  C: [[[0.95,0.2],[0.6,0],[0.15,0.2],[0,0.5],[0.15,0.8],[0.6,1],[0.95,0.8]]],
  D: [[[0,0],[0,1],[0.62,1],[0.95,0.7],[0.95,0.3],[0.62,0],[0,0]]],
  E: [[[0.9,0],[0,0],[0,1],[0.9,1]], [[0,0.5],[0.72,0.5]]],
  F: [[[0.9,0],[0,0],[0,1]], [[0,0.5],[0.7,0.5]]],
  G: [[[0.92,0.22],[0.55,0],[0.12,0.22],[0,0.55],[0.15,0.85],[0.6,1],[0.95,0.8],[0.95,0.52],[0.55,0.52]]],
  H: [[[0,0],[0,1]], [[1,0],[1,1]], [[0,0.5],[1,0.5]]],
  I: [[[0.2,0],[0.8,0]], [[0.5,0],[0.5,1]], [[0.2,1],[0.8,1]]],
  J: [[[0.85,0],[0.85,0.75],[0.55,1],[0.18,0.9],[0.05,0.7]]],
  K: [[[0,0],[0,1]], [[0.95,0],[0,0.55],[0.95,1]]],
  L: [[[0.08,0],[0.08,1],[0.92,1]]],
  M: [[[0,1],[0,0],[0.5,0.58],[1,0],[1,1]]],
  N: [[[0,1],[0,0],[1,1],[1,0]]],
  O: [[[0.5,0],[0.12,0.2],[0,0.5],[0.12,0.8],[0.5,1],[0.88,0.8],[1,0.5],[0.88,0.2],[0.5,0]]],
  P: [[[0,1],[0,0],[0.72,0],[0.95,0.22],[0.72,0.52],[0,0.52]]],
  Q: [[[0.5,0],[0.12,0.2],[0,0.5],[0.12,0.8],[0.5,1],[0.88,0.8],[1,0.5],[0.88,0.2],[0.5,0]], [[0.62,0.72],[1,1.04]]],
  R: [[[0,1],[0,0],[0.72,0],[0.95,0.22],[0.72,0.52],[0,0.52]], [[0.52,0.52],[0.95,1]]],
  S: [[[0.9,0.18],[0.55,0],[0.15,0.15],[0.15,0.38],[0.85,0.62],[0.85,0.85],[0.45,1],[0.08,0.82]]],
  T: [[[0,0],[1,0]], [[0.5,0],[0.5,1]]],
  U: [[[0.08,0],[0.08,0.72],[0.32,1],[0.68,1],[0.92,0.72],[0.92,0]]],
  V: [[[0,0],[0.5,1],[1,0]]],
  W: [[[0,0],[0.24,1],[0.5,0.45],[0.76,1],[1,0]]],
  X: [[[0.05,0],[0.95,1]], [[0.95,0],[0.05,1]]],
  Y: [[[0,0],[0.5,0.5],[1,0]], [[0.5,0.5],[0.5,1]]],
  Z: [[[0.05,0],[0.95,0],[0.05,1],[0.95,1]]],
  "-": [[[0.2,0.5],[0.8,0.5]]],
};

export class LivingLexiconController {
  constructor({ store, getSharedMeta, onSessionsChanged }) {
    this.store = store;
    this.getSharedMeta = getSharedMeta;
    this.onSessionsChanged = onSessionsChanged;

    this.compiled = getCompiledLexicon();
    this.personal = new PersonalLexiconStore();
    this.detector = new MultiChannelCoincidenceDetector({
      requiredChannels: 3,
      windowMs: 50,
      allowFewerActiveChannels: true,
    });

    this.active = false;
    this.session = null;
    this.stream = null;
    this.rafId = null;
    this.cycleTimerId = null;
    this.cycleMs = 3600; // Slow, non-flickering cycle
    this.cycleIndex = 0;

    // Camera sampling (on-device only, frames never stored)
    this.capW = 96;
    this.capH = 128;
    this.videoEl = document.createElement("video");
    this.videoEl.playsInline = true;
    this.videoEl.muted = true;
    this.scratchCanvas = document.createElement("canvas");
    this.scratchCanvas.width = this.capW;
    this.scratchCanvas.height = this.capH;
    this.scratchCtx = this.scratchCanvas.getContext("2d", { willReadFrequently: true });
    this.prevGray = null;
    this.lastCamSampleMs = 0;

    // Latest sensor features
    this.latestFeatures = {
      motionEnergy: 0,
      stillness: 1,
      headShiftX: 0,
      headShiftY: 0,
      luminanceDelta: 0,
      accelDelta: 0,
      compassDelta: 0,
      distortionGrid: new Array(GRID_SIZE * GRID_SIZE).fill(0),
    };
    this.lastAccelMag = null;
    this.lastHeading = null;
    this.pendingCoincidence = null;
    this.sensorsActive = {
      cameraMotion: false,
      cameraLuminance: false,
      deviceMotion: false,
      compassDrift: false,
    };
    this.alsSensor = null;
    this.magSensor = null;

    // Question & cluster state
    this.question = "";
    this.activeClusters = mapQuestionToClusters("", this.compiled, 3);
    this.recentWordIds = [];
    this.currentReveal = null; // { result, startedAtMs, durationMs }
    this.audioEnabled = false;
    this.audioCtx = null;

    // Speech recognition
    this.recognition = null;
    this.listening = false;

    // Constellation pan/zoom state
    this.constellation = {
      scale: 1,
      panX: 0,
      panY: 0,
      dragging: false,
      lastX: 0,
      lastY: 0,
      pinchDist: 0,
    };

    this._onDeviceMotion = this._handleDeviceMotion.bind(this);
    this._onDeviceOrientation = this._handleDeviceOrientation.bind(this);

    this._bindDom();
    this._renderGrid(this.activeClusters[0].cluster.baseSignature);
    this._renderPersonalList();
    this._renderConstellation();
  }

  _bindDom() {
    this.questionInput = document.getElementById("lex-question");
    this.speakBtn = document.getElementById("lex-speak-btn");
    this.startBtn = document.getElementById("lex-start-btn");
    this.stopBtn = document.getElementById("lex-stop-btn");
    this.pulseBtn = document.getElementById("lex-pulse-btn");
    this.audioToggle = document.getElementById("lex-audio-toggle");
    this.reqChannelsSelect = document.getElementById("lex-req-channels");
    this.windowMsInput = document.getElementById("lex-window-ms");
    this.resetPersonalBtn = document.getElementById("lex-reset-personal");

    this.gridCanvas = document.getElementById("lex-grid-canvas");
    this.gridCtx = this.gridCanvas.getContext("2d");
    this.wordCard = document.getElementById("lex-word-card");
    this.wordCanvas = document.getElementById("lex-word-canvas");
    this.wordCtx = this.wordCanvas.getContext("2d");
    this.wordMetaEl = document.getElementById("lex-word-meta");
    this.clusterEl = document.getElementById("lex-cluster-label");
    this.statusEl = document.getElementById("lex-status");
    this.channelsEl = document.getElementById("lex-channels");
    this.errorEl = document.getElementById("lex-error");
    this.personalListEl = document.getElementById("lex-personal-list");
    this.constCanvas = document.getElementById("lex-constellation");
    this.constCtx = this.constCanvas.getContext("2d");
    this.zoomInBtn = document.getElementById("lex-zoom-in");
    this.zoomOutBtn = document.getElementById("lex-zoom-out");
    this.zoomResetBtn = document.getElementById("lex-zoom-reset");

    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      this.speakBtn.disabled = true;
      this.speakBtn.textContent = "Speech API unavailable (type below)";
    } else {
      this.speakBtn.addEventListener("click", () => this._toggleSpeech(SpeechRec));
    }

    this.questionInput.addEventListener("input", () => {
      this.question = this.questionInput.value;
      this.activeClusters = mapQuestionToClusters(this.question, this.compiled, 3);
      this._updateClusterLabel();
      this._renderGrid(this.activeClusters[0].cluster.baseSignature);
    });

    this.startBtn.addEventListener("click", () => this.start());
    this.stopBtn.addEventListener("click", () => this.stop());
    this.pulseBtn.addEventListener("click", () => this._surfaceNextWord("fallback", 0.45));

    this.audioToggle.addEventListener("change", () => {
      this.audioEnabled = this.audioToggle.checked;
    });

    this.reqChannelsSelect.addEventListener("change", () => {
      this.detector.updateConfig({ requiredChannels: Number(this.reqChannelsSelect.value) });
    });

    this.windowMsInput.addEventListener("change", () => {
      const val = Math.max(15, Math.min(500, Number(this.windowMsInput.value) || 50));
      this.windowMsInput.value = String(val);
      this.detector.updateConfig({ windowMs: val });
    });

    // Tap revealed word to save to Personal Lexicon + active session
    this.wordCard.addEventListener("click", () => this._saveCurrentWord());

    this.resetPersonalBtn.addEventListener("click", () => {
      this.personal.reset();
      this._renderPersonalList();
      this._renderConstellation();
    });

    this._bindConstellationGestures();
    this._updateClusterLabel();
  }

  _bindConstellationGestures() {
    const c = this.constCanvas;
    this.zoomInBtn.addEventListener("click", () => {
      this.constellation.scale = Math.min(4, this.constellation.scale * 1.25);
      this._renderConstellation();
    });
    this.zoomOutBtn.addEventListener("click", () => {
      this.constellation.scale = Math.max(0.5, this.constellation.scale / 1.25);
      this._renderConstellation();
    });
    this.zoomResetBtn.addEventListener("click", () => {
      this.constellation.scale = 1;
      this.constellation.panX = 0;
      this.constellation.panY = 0;
      this._renderConstellation();
    });

    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      this.constellation.scale = Math.max(0.5, Math.min(4, this.constellation.scale * factor));
      this._renderConstellation();
    }, { passive: false });

    c.addEventListener("pointerdown", (e) => {
      this.constellation.dragging = true;
      this.constellation.lastX = e.clientX;
      this.constellation.lastY = e.clientY;
    });
    window.addEventListener("pointerup", () => {
      this.constellation.dragging = false;
    });
    c.addEventListener("pointermove", (e) => {
      if (!this.constellation.dragging) return;
      this.constellation.panX += e.clientX - this.constellation.lastX;
      this.constellation.panY += e.clientY - this.constellation.lastY;
      this.constellation.lastX = e.clientX;
      this.constellation.lastY = e.clientY;
      this._renderConstellation();
    });

    // Pinch-to-zoom on touch screens (iPhone Safari)
    c.addEventListener("touchstart", (e) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        this.constellation.pinchDist = Math.hypot(dx, dy);
      }
    }, { passive: true });
    c.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && this.constellation.pinchDist > 0) {
        e.preventDefault();
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        const factor = dist / this.constellation.pinchDist;
        this.constellation.pinchDist = dist;
        this.constellation.scale = Math.max(0.5, Math.min(4, this.constellation.scale * factor));
        this._renderConstellation();
      }
    }, { passive: false });
  }

  _toggleSpeech(SpeechRec) {
    if (this.listening && this.recognition) {
      this.recognition.stop();
      return;
    }
    try {
      this.recognition = new SpeechRec();
      this.recognition.lang = "en-US";
      this.recognition.interimResults = false;
      this.recognition.maxAlternatives = 1;
      this.listening = true;
      this.speakBtn.textContent = "Listening… (tap to stop)";
      this.recognition.onresult = (e) => {
        const text = e.results?.[0]?.[0]?.transcript || "";
        if (text) {
          this.questionInput.value = text;
          this.question = text;
          this.activeClusters = mapQuestionToClusters(text, this.compiled, 3);
          this._updateClusterLabel();
          this._renderGrid(this.activeClusters[0].cluster.baseSignature);
        }
      };
      this.recognition.onend = () => {
        this.listening = false;
        this.speakBtn.textContent = "Speak Question";
      };
      this.recognition.onerror = () => {
        this.listening = false;
        this.speakBtn.textContent = "Speak Question";
      };
      this.recognition.start();
    } catch {
      this.listening = false;
      this.speakBtn.textContent = "Speak Question";
    }
  }

  _updateClusterLabel() {
    const top = this.activeClusters[0];
    this.clusterEl.textContent = `${top.cluster.name} (${top.cluster.theme}) · similarity ${top.similarity.toFixed(3)}`;
  }

  _setError(msg) {
    this.errorEl.textContent = msg || "";
    this.errorEl.hidden = !msg;
  }

  async _requestMotionPermissions() {
    // iOS 13+ requires explicit user-gesture permission requests for DeviceMotion / DeviceOrientation
    try {
      if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
        await DeviceMotionEvent.requestPermission();
      }
    } catch {
      // user declined or unsupported
    }
    try {
      if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
        await DeviceOrientationEvent.requestPermission();
      }
    } catch {
      // user declined or unsupported
    }
  }

  _handleDeviceMotion(e) {
    if (!this.active) return;
    const acc = e.accelerationIncludingGravity || e.acceleration;
    if (!acc || (acc.x == null && acc.y == null && acc.z == null)) return;
    const mag = Math.hypot(acc.x || 0, acc.y || 0, acc.z || 0);
    const delta = this.lastAccelMag === null ? 0 : Math.abs(mag - this.lastAccelMag);
    this.lastAccelMag = mag;
    this.latestFeatures.accelDelta = delta;
    this.sensorsActive.deviceMotion = true;

    const res = this.detector.push("deviceMotion", delta, performance.now());
    if (res.coincidence) this.pendingCoincidence = res.coincidence;
  }

  _handleDeviceOrientation(e) {
    if (!this.active) return;
    const heading = typeof e.webkitCompassHeading === "number" ? e.webkitCompassHeading : e.alpha;
    if (heading == null || Number.isNaN(heading)) return;
    let delta = 0;
    if (this.lastHeading !== null) {
      let diff = Math.abs(heading - this.lastHeading);
      if (diff > 180) diff = 360 - diff;
      delta = diff;
    }
    this.lastHeading = heading;
    this.latestFeatures.compassDelta = delta;
    this.sensorsActive.compassDrift = true;

    const res = this.detector.push("compassDrift", delta, performance.now());
    if (res.coincidence) this.pendingCoincidence = res.coincidence;
  }

  _startOptionalGenericSensors() {
    // Use real AmbientLightSensor / Magnetometer ONLY where browser actually supports them (not Safari/WebKit)
    if (typeof window !== "undefined" && "AmbientLightSensor" in window) {
      try {
        this.alsSensor = new window.AmbientLightSensor({ frequency: 5 });
        let lastLux = null;
        this.alsSensor.addEventListener("reading", () => {
          const lux = this.alsSensor.illuminance;
          const delta = lastLux === null ? 0 : Math.abs(lux - lastLux) / Math.max(10, lastLux);
          lastLux = lux;
          this.sensorsActive.cameraLuminance = true;
          const res = this.detector.push("cameraLuminance", delta, performance.now());
          if (res.coincidence) this.pendingCoincidence = res.coincidence;
        });
        this.alsSensor.start();
      } catch {
        this.alsSensor = null;
      }
    }
    if (typeof window !== "undefined" && "Magnetometer" in window) {
      try {
        this.magSensor = new window.Magnetometer({ frequency: 10 });
        let lastMag = null;
        this.magSensor.addEventListener("reading", () => {
          const m = Math.hypot(this.magSensor.x || 0, this.magSensor.y || 0, this.magSensor.z || 0);
          const delta = lastMag === null ? 0 : Math.abs(m - lastMag);
          lastMag = m;
          this.sensorsActive.compassDrift = true;
          const res = this.detector.push("compassDrift", delta, performance.now());
          if (res.coincidence) this.pendingCoincidence = res.coincidence;
        });
        this.magSensor.start();
      } catch {
        this.magSensor = null;
      }
    }
  }

  async start() {
    if (this.active) return;
    this._setError("");
    this.question = this.questionInput.value.trim();
    this.activeClusters = mapQuestionToClusters(this.question, this.compiled, 3);
    this._updateClusterLabel();

    await this._requestMotionPermissions();

    // Front camera (optional fallback if denied)
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "user", width: { ideal: 240 }, height: { ideal: 320 }, frameRate: { ideal: 15, max: 24 } },
          audio: false,
        });
        this.videoEl.srcObject = this.stream;
        await this.videoEl.play();
      } catch (err) {
        this._setError(`Camera unavailable (${err.message || err.name}) — running with motion/fallback channels only.`);
      }
    }

    this.detector.reset();
    this.prevGray = null;
    this.lastAccelMag = null;
    this.lastHeading = null;
    this.pendingCoincidence = null;
    this.cycleIndex = 0;
    this.recentWordIds = [];
    this.sensorsActive = { cameraMotion: false, cameraLuminance: false, deviceMotion: false, compassDrift: false };

    window.addEventListener("devicemotion", this._onDeviceMotion);
    window.addEventListener("deviceorientation", this._onDeviceOrientation);
    this._startOptionalGenericSensors();

    const meta = this.getSharedMeta();
    this.session = createSession({
      tool: "living-lexicon",
      entityTarget: meta.entityTarget,
      notes: meta.notes,
      metadata: {
        question: this.question,
        primaryCluster: this.activeClusters[0].cluster.name,
        coincidenceRule: `${this.detector.cfg.requiredChannels}-of-4 within ${this.detector.cfg.windowMs}ms`,
      },
    });
    this.session = appendSessionEvent(this.session, {
      type: "question_set",
      summary: this.question ? `Question: "${this.question}"` : "Session started (no typed/spoken question)",
      data: {
        question: this.question,
        topClusters: this.activeClusters.map((c) => ({ id: c.cluster.id, name: c.cluster.name, similarity: c.similarity })),
      },
    });
    this.store.upsert(this.session);
    this.onSessionsChanged();

    this.active = true;
    this.startBtn.hidden = true;
    this.stopBtn.hidden = false;
    this.pulseBtn.hidden = false;
    this.statusEl.textContent = "Listening across sensor channels — slow cycle active (no flicker).";

    this._renderLoop(performance.now());
    this.cycleTimerId = setInterval(() => this._onCycleBoundary(), this.cycleMs);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    if (this.cycleTimerId) clearInterval(this.cycleTimerId);
    this.rafId = null;
    this.cycleTimerId = null;

    window.removeEventListener("devicemotion", this._onDeviceMotion);
    window.removeEventListener("deviceorientation", this._onDeviceOrientation);
    try { if (this.alsSensor) this.alsSensor.stop(); } catch {}
    try { if (this.magSensor) this.magSensor.stop(); } catch {}
    this.alsSensor = null;
    this.magSensor = null;

    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    this.prevGray = null;

    if (this.audioCtx) {
      try { this.audioCtx.close(); } catch {}
      this.audioCtx = null;
    }

    if (this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "session_end",
        summary: "Living Lexicon stopped",
      });
      this.session = closeSession(this.session);
      this.store.upsert(this.session);
      this.onSessionsChanged();
      this.session = null;
    }

    this.startBtn.hidden = false;
    this.stopBtn.hidden = true;
    this.pulseBtn.hidden = true;
    this.statusEl.textContent = "Standby — ask or type a question, then start.";
  }

  _onCycleBoundary() {
    if (!this.active) return;
    if (this.pendingCoincidence) {
      const c = this.pendingCoincidence;
      this.pendingCoincidence = null;
      this._surfaceNextWord("coincidence", Math.max(0.55, c.strength), c);
    } else {
      const fallbackStrength = Math.max(0.3, Math.min(0.65, 0.32 + this.latestFeatures.motionEnergy * 0.4));
      this._surfaceNextWord("fallback", fallbackStrength, null);
    }
  }

  _playSoftRevealTone() {
    if (!this.audioEnabled) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!this.audioCtx) this.audioCtx = new AudioCtx();
      if (this.audioCtx.state === "suspended") this.audioCtx.resume();
      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const g = this.audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(220, now);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.exponentialRampToValueAtTime(0.045, now + 0.35);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 1.8);
      osc.connect(g);
      g.connect(this.audioCtx.destination);
      osc.start(now);
      osc.stop(now + 1.9);
    } catch {
      // optional quiet audio
    }
  }

  _surfaceNextWord(source, signalStrength, coincidenceInfo = null) {
    this.cycleIndex++;
    const result = classifyReturnToWord({
      features: this.latestFeatures,
      activeClusters: this.activeClusters,
      compiled: this.compiled,
      personalSaveTimestamps: this.personal.getSaveTimestampsMap(),
      recentWordIds: this.recentWordIds,
      cycleIndex: this.cycleIndex,
      nowMs: Date.now(),
      source,
      signalStrength,
    });
    if (!result) return;

    this.recentWordIds.push(result.entry.id);
    if (this.recentWordIds.length > 24) this.recentWordIds.shift();

    // Track strong returns for "frequented" violet border
    this.personal.recordStrongReturn(result.entry.word, result.similarityScore);
    const frequented = this.personal.isFrequented(result.entry.word);

    this.currentReveal = {
      result,
      frequented,
      startedAtMs: performance.now(),
      durationMs: 2400, // Slow progressive stroke reveal (zero flicker)
      saved: false,
    };

    this.wordCard.classList.toggle("frequented", frequented);
    this.wordCard.classList.remove("saved-flash");
    const srcBadge = source === "coincidence"
      ? `Coincidence (${coincidenceInfo?.count || 3}ch)`
      : "Cycle Fallback";
    this.wordMetaEl.textContent =
      `${result.entry.clusterName} · similarity ${result.similarityScore.toFixed(3)} · ${srcBadge}${frequented ? " · Frequented" : ""} — tap word to save`;

    // Slowly update the dim grid to the surfaced word's signature
    this._renderGrid(result.entry.signature);
    this._playSoftRevealTone();

    if (this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "word_surfaced",
        summary: `Surfaced "${result.entry.word}" (similarity ${result.similarityScore.toFixed(3)}, ${source})`,
        data: {
          word: result.entry.word,
          clusterId: result.entry.clusterId,
          similarityScore: result.similarityScore,
          cosineDistance: result.cosineDistance,
          source,
          signalStrength: result.signalStrength,
          frequented,
          distortionMap: result.distortionMap,
        },
      });
      this.store.upsert(this.session);
      this.onSessionsChanged();
    }
    this._renderConstellation();
  }

  _saveCurrentWord() {
    if (!this.currentReveal || this.currentReveal.saved) return;
    const { result } = this.currentReveal;
    this.currentReveal.saved = true;
    const meta = this.getSharedMeta();
    const lunar = this.session?.lunarPhase || null;

    this.personal.saveWord({
      word: result.entry.word,
      clusterId: result.entry.clusterId,
      clusterName: result.entry.clusterName,
      theme: result.entry.theme,
      question: this.question,
      entityTarget: meta.entityTarget,
      lunarPhase: lunar,
      similarityScore: result.similarityScore,
      source: result.source,
    });

    if (this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "word_saved",
        summary: `Saved "${result.entry.word}" to personal lexicon`,
        data: { word: result.entry.word, question: this.question },
      });
      this.store.upsert(this.session);
      this.onSessionsChanged();
    }

    this.wordCard.classList.add("saved-flash");
    this.wordMetaEl.textContent = `Saved "${result.entry.word}" to personal lexicon (personalization weight capped at 1.45×)`;
    this._renderPersonalList();
    this._renderConstellation();
  }

  _renderGrid(signature) {
    const ctx = this.gridCtx;
    const w = this.gridCanvas.width;
    const h = this.gridCanvas.height;
    const cellW = w / GRID_SIZE;
    const cellH = h / GRID_SIZE;

    ctx.fillStyle = "#08080b";
    ctx.fillRect(0, 0, w, h);

    for (let y = 0; y < GRID_SIZE; y++) {
      for (let x = 0; x < GRID_SIZE; x++) {
        const v = signature[y * GRID_SIZE + x] || 0;
        // Low-contrast dim luminance (12..46 out of 255) — gentle, zero flicker
        const norm = Math.max(0, Math.min(1, (v + 0.35) / 0.7));
        const shade = Math.round(14 + norm * 36);
        const warm = Math.round(12 + norm * 28);
        ctx.fillStyle = `rgb(${shade + 4}, ${shade}, ${warm})`;
        ctx.fillRect(x * cellW + 2, y * cellH + 2, cellW - 4, cellH - 4);
      }
    }
  }

  _drawProgressiveWord(nowMs) {
    const ctx = this.wordCtx;
    const w = this.wordCanvas.width;
    const h = this.wordCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!this.currentReveal) {
      ctx.fillStyle = "rgba(154, 150, 140, 0.45)";
      ctx.font = "15px Georgia, serif";
      ctx.textAlign = "center";
      ctx.fillText("Awaiting cycle…", w / 2, h / 2 + 5);
      return;
    }

    const { result, startedAtMs, durationMs } = this.currentReveal;
    const word = result.entry.word.toUpperCase();
    const sig = result.entry.signature;
    const progress = Math.max(0, Math.min(1, (nowMs - startedAtMs) / durationMs));
    // Smooth cubic ease-out
    const eased = 1 - Math.pow(1 - progress, 3);

    // Glow follows signal strength with a readable minimum
    const glowStrength = Math.max(0.35, result.signalStrength);
    const letterCount = word.length;
    const padX = 24;
    const usableW = w - padX * 2;
    const charW = Math.min(34, usableW / Math.max(1, letterCount * 1.25));
    const gap = charW * 0.28;
    const totalW = letterCount * charW + (letterCount - 1) * gap;
    const startX = (w - totalW) / 2;
    const charH = Math.min(54, charW * 1.55);
    const startY = (h - charH) / 2;

    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = `rgba(236, 224, 206, ${(0.35 + 0.65 * eased).toFixed(3)})`;
    ctx.shadowColor = `rgba(204, 102, 62, ${(0.35 + 0.55 * glowStrength).toFixed(3)})`;
    ctx.shadowBlur = 6 + glowStrength * 16;

    // Total strokes across the word
    const allStrokes = [];
    for (let li = 0; li < letterCount; li++) {
      const ch = word[li];
      const glyph = STROKE_FONT[ch] || STROKE_FONT["-"];
      const lx = startX + li * (charW + gap);
      glyph.forEach((pts, si) => {
        allStrokes.push({ li, si, lx, pts });
      });
    }

    const totalStrokes = Math.max(1, allStrokes.length);
    const revealPos = eased * totalStrokes;

    for (let idx = 0; idx < allStrokes.length; idx++) {
      const strokeProgress = Math.max(0, Math.min(1, revealPos - idx));
      if (strokeProgress <= 0) break;

      const { li, lx, pts } = allStrokes[idx];
      // Subtle signature-driven curvature warp (bounded to ±3.2px so letters remain completely legible)
      const warpX = (sig[(li * 3) % sig.length] || 0) * 6.0;
      const warpY = (sig[(li * 5 + 7) % sig.length] || 0) * 4.5;

      const segCount = pts.length - 1;
      const segProgress = strokeProgress * segCount;

      ctx.beginPath();
      for (let s = 0; s < segCount; s++) {
        const localT = Math.max(0, Math.min(1, segProgress - s));
        if (localT <= 0) break;

        const p0x = lx + pts[s][0] * charW;
        const p0y = startY + pts[s][1] * charH;
        const p1x = lx + pts[s + 1][0] * charW;
        const p1y = startY + pts[s + 1][1] * charH;
        const cpx = (p0x + p1x) / 2 + warpX * 0.45;
        const cpy = (p0y + p1y) / 2 + warpY * 0.45;

        if (s === 0) ctx.moveTo(p0x, p0y);
        if (localT >= 1) {
          ctx.quadraticCurveTo(cpx, cpy, p1x, p1y);
        } else {
          // Partial quadratic curve up to localT
          const qx = (1 - localT) * (1 - localT) * p0x + 2 * (1 - localT) * localT * cpx + localT * localT * p1x;
          const qy = (1 - localT) * (1 - localT) * p0y + 2 * (1 - localT) * localT * cpy + localT * localT * p1y;
          ctx.lineTo(qx, qy);
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  _renderChannelBadges(nowMs) {
    const status = this.detector.getChannelStatus(nowMs);
    const defs = [
      ["cameraMotion", "Cam Motion"],
      ["cameraLuminance", this.alsSensor ? "AmbientLight" : "Cam Luma"],
      ["deviceMotion", "Accel"],
      ["compassDrift", this.magSensor ? "Magnetometer" : "Compass"],
    ];
    this.channelsEl.innerHTML = defs
      .map(([key, label]) => {
        const st = status[key];
        const cls = st?.recentDeviation
          ? "pill pill-hot"
          : this.sensorsActive[key]
            ? "pill pill-ok"
            : "pill";
        const z = st ? ` z=${st.lastZ}` : "";
        return `<span class="${cls}">${label}${z}</span>`;
      })
      .join("");
  }

  _renderLoop(nowMs) {
    if (!this.active) return;

    // Sample camera at ~12 fps on-device; never store frames
    if (this.stream && this.videoEl.readyState >= 2 && nowMs - this.lastCamSampleMs >= 80) {
      this.lastCamSampleMs = nowMs;
      this.scratchCtx.drawImage(this.videoEl, 0, 0, this.capW, this.capH);
      const img = this.scratchCtx.getImageData(0, 0, this.capW, this.capH).data;
      const gray = new Uint8Array(this.capW * this.capH);
      for (let i = 0, j = 0; i < img.length; i += 4, j++) {
        gray[j] = (img[i] * 77 + img[i + 1] * 150 + img[i + 2] * 29) >> 8;
      }
      const camFeat = extractCameraFeatures(this.prevGray, gray, this.capW, this.capH, nowMs);
      this.prevGray = gray;

      this.latestFeatures = {
        ...this.latestFeatures,
        ...camFeat,
      };
      this.sensorsActive.cameraMotion = true;
      const r1 = this.detector.push("cameraMotion", camFeat.motionEnergy, nowMs);
      if (r1.coincidence) this.pendingCoincidence = r1.coincidence;

      if (!this.alsSensor) {
        this.sensorsActive.cameraLuminance = true;
        const r2 = this.detector.push("cameraLuminance", Math.abs(camFeat.luminanceDelta), nowMs);
        if (r2.coincidence) this.pendingCoincidence = r2.coincidence;
      }
    }

    this._drawProgressiveWord(nowMs);
    this._renderChannelBadges(nowMs);
    this.rafId = requestAnimationFrame((t) => this._renderLoop(t));
  }

  _renderPersonalList() {
    const data = this.personal.load();
    if (data.saved.length === 0) {
      this.personalListEl.innerHTML = '<li class="muted small">No saved words yet. Tap any surfaced word to save it.</li>';
      return;
    }
    this.personalListEl.innerHTML = data.saved
      .slice(0, 20)
      .map((item) => {
        const freq = this.personal.isFrequented(item.word);
        const cls = freq ? "personal-chip frequented" : "personal-chip";
        return `<li class="${cls}"><strong>${item.word}</strong> <span class="muted small">${item.clusterName}</span></li>`;
      })
      .join("");
  }

  _renderConstellation() {
    const ctx = this.constCtx;
    const w = this.constCanvas.width;
    const h = this.constCanvas.height;
    ctx.fillStyle = "#08080b";
    ctx.fillRect(0, 0, w, h);

    const data = this.personal.load();
    const wordSet = new Set([
      ...data.saved.map((s) => s.word),
      ...Object.keys(data.strongReturns || {}),
    ]);

    const nodes = [];
    for (const wName of wordSet) {
      const entry = this.compiled.entries.find((e) => e.word === wName);
      if (!entry) continue;
      const p = projectSignature2D(entry.signature);
      nodes.push({
        word: entry.word,
        clusterId: entry.clusterId,
        frequented: this.personal.isFrequented(entry.word),
        x: p.x,
        y: p.y,
      });
    }

    if (nodes.length === 0) {
      ctx.fillStyle = "rgba(154, 150, 140, 0.55)";
      ctx.font = "13px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillText("Constellation populates as words return & are saved", w / 2, h / 2);
      return;
    }

    const { scale, panX, panY } = this.constellation;
    ctx.save();
    ctx.translate(w / 2 + panX, h / 2 + panY);
    ctx.scale(scale, scale);

    const spread = Math.min(w, h) * 0.42;

    // Edges between same-cluster nodes
    ctx.strokeStyle = "rgba(154, 150, 140, 0.18)";
    ctx.lineWidth = 1 / scale;
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        if (nodes[i].clusterId === nodes[j].clusterId) {
          ctx.beginPath();
          ctx.moveTo(nodes[i].x * spread, nodes[i].y * spread);
          ctx.lineTo(nodes[j].x * spread, nodes[j].y * spread);
          ctx.stroke();
        }
      }
    }

    // Draw nodes
    ctx.font = `${Math.max(9, 12 / scale)}px Georgia, serif`;
    ctx.textAlign = "center";
    for (const n of nodes) {
      const nx = n.x * spread;
      const ny = n.y * spread;
      ctx.beginPath();
      ctx.arc(nx, ny, (n.frequented ? 5.5 : 3.5) / scale, 0, Math.PI * 2);
      ctx.fillStyle = n.frequented ? "#a78bfa" : "#d8d4c8";
      ctx.fill();
      if (n.frequented) {
        ctx.strokeStyle = "#8b5cf6";
        ctx.lineWidth = 1.6 / scale;
        ctx.stroke();
      }
      ctx.fillStyle = n.frequented ? "#ddd6fe" : "#c8c3b8";
      ctx.fillText(n.word, nx, ny - 8 / scale);
    }

    ctx.restore();
  }
}
