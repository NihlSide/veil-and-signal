// Tool 1: Mirror-Gate — experimental delayed-reflection & ambient audio instrument.
import {
  MIRROR_DEFAULTS,
  createAttentionState,
  stepAttentionState,
  analyzeFrameMotion,
  evaluateMirrorTimeline,
  evaluateBreathGuide,
} from "./attention.js";
import { createSession, appendSessionEvent, closeSession } from "./sessions.js";

function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

function drawProceduralSigil(ctx, w, h, opacity, expansion) {
  if (opacity <= 0.01) return;
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * (0.28 + 0.025 * expansion);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = `rgba(226, 222, 212, ${opacity.toFixed(3)})`;
  ctx.fillStyle = `rgba(226, 222, 212, ${(opacity * 0.12).toFixed(3)})`;
  ctx.lineWidth = 1.25;

  // Outer circle
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.stroke();

  // Inner circle
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.62, 0, Math.PI * 2);
  ctx.stroke();

  // Dual rotated squares (octagram)
  for (let rot = 0; rot < 2; rot++) {
    ctx.save();
    ctx.rotate((rot * Math.PI) / 4);
    const side = r * 1.414 * 0.68;
    ctx.strokeRect(-side / 2, -side / 2, side, side);
    ctx.restore();
  }

  // Vertical axis & crescent arcs
  ctx.beginPath();
  ctx.moveTo(0, -r * 1.15);
  ctx.lineTo(0, r * 1.15);
  ctx.moveTo(-r * 0.85, 0);
  ctx.lineTo(r * 0.85, 0);
  ctx.stroke();

  // Central focal aperture
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.14, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();

  ctx.restore();
}

// Per-pixel dimming. Safari keeps CanvasRenderingContext2D.filter behind a flag,
// so the dark-mirror look is computed directly on the frame pixels.
function dimFrame(src, dst) {
  const a = src.data;
  const b = dst.data;
  for (let i = 0; i < a.length; i += 4) {
    const r = a[i], g = a[i + 1], bl = a[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    const base = y * 0.92;
    b[i] = ((base + r * 0.08) * 0.58 - 128) * 1.22 + 128;
    b[i + 1] = ((base + g * 0.08) * 0.58 - 128) * 1.22 + 128;
    b[i + 2] = ((base + bl * 0.08) * 0.58 - 128) * 1.22 + 128;
    b[i + 3] = 255;
  }
  return dst;
}

export class MirrorGateController {
  constructor({ store, getSharedMeta, onSessionsChanged }) {
    this.store = store;
    this.getSharedMeta = getSharedMeta;
    this.onSessionsChanged = onSessionsChanged;

    this.active = false;
    this.session = null;
    this.stream = null;
    this.wakeLock = null;
    this.rafId = null;

    // Video & frame ring buffer (downscaled for low memory on iPhone)
    this.capW = 240;
    this.capH = 320;
    this.videoEl = document.createElement("video");
    this.videoEl.playsInline = true;
    this.videoEl.muted = true;
    this.scratchCanvas = document.createElement("canvas");
    this.scratchCanvas.width = this.capW;
    this.scratchCanvas.height = this.capH;
    this.scratchCtx = this.scratchCanvas.getContext("2d", { willReadFrequently: true });
    this.ghostCanvas = document.createElement("canvas");
    this.ghostCanvas.width = this.capW;
    this.ghostCanvas.height = this.capH;
    this.ghostCtx = this.ghostCanvas.getContext("2d");

    this.frameBuffer = []; // { ts, imageData }
    this.maxBufferMs = 1350;
    this.lastCaptureMs = 0;
    this.captureIntervalMs = 50; // ~20 fps
    this.prevGray = null;
    this.smoothDx = 0;
    this.smoothDy = 0;

    // Optional FaceDetector
    this.faceDetector = typeof window !== "undefined" && "FaceDetector" in window
      ? new window.FaceDetector({ fastMode: true, maxDetectedFaces: 1 })
      : null;
    this.faceDetected = null;
    this.lastFaceCheckMs = 0;

    // Attention & timeline state
    this.attention = createAttentionState();
    this.manualHold = false;
    this.manualToggle = false;
    this.startTimeMs = 0;
    this.lastFrameMs = 0;
    this.chimePlayed = false;

    // Audio nodes
    this.audioCtx = null;
    this.masterGain = null;
    this.droneOsc1 = null;
    this.droneOsc2 = null;
    this.droneGain = null;
    this.noiseGain = null;
    this.volumeLevel = 0.35;

    this._bindDom();
  }

  _bindDom() {
    this.displayCanvas = document.getElementById("mirror-canvas");
    this.displayCtx = this.displayCanvas.getContext("2d");
    this.startBtn = document.getElementById("mirror-start-btn");
    this.returnBtn = document.getElementById("mirror-return-btn");
    this.manualHoldBtn = document.getElementById("mirror-manual-hold-btn");
    this.volumeSlider = document.getElementById("mirror-volume");
    this.statusEl = document.getElementById("mirror-status");
    this.phaseEl = document.getElementById("mirror-phase");
    this.timerEl = document.getElementById("mirror-timer");
    this.delayEl = document.getElementById("mirror-delay");
    this.breathEl = document.getElementById("mirror-breath");
    this.proxyEl = document.getElementById("mirror-proxy-badge");
    this.errorEl = document.getElementById("mirror-error");
    this.activeBar = document.getElementById("mirror-active-bar");

    this.startBtn.addEventListener("click", () => this.start());
    this.returnBtn.addEventListener("click", () => this.stop("User tapped Return"));

    // Manual hold / tap fallback
    const setHold = (val) => {
      this.manualHold = val;
      this._updateManualBtn();
    };
    this.manualHoldBtn.addEventListener("pointerdown", () => setHold(true));
    this.manualHoldBtn.addEventListener("pointerup", () => setHold(false));
    this.manualHoldBtn.addEventListener("pointercancel", () => setHold(false));
    this.manualHoldBtn.addEventListener("click", () => {
      this.manualToggle = !this.manualToggle;
      this._updateManualBtn();
    });

    this.volumeSlider.addEventListener("input", () => {
      this.volumeLevel = Number(this.volumeSlider.value);
      if (this.masterGain && this.audioCtx) {
        this.masterGain.gain.setTargetAtTime(this.volumeLevel * 0.45, this.audioCtx.currentTime, 0.1);
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.active) {
        this._requestWakeLock();
      }
    });
  }

  _updateManualBtn() {
    const on = this.manualHold || this.manualToggle;
    this.manualHoldBtn.classList.toggle("active", on);
    this.manualHoldBtn.textContent = on
      ? "Manual Lock: ON (Tap to release)"
      : "Hold / Tap to Lock Attention";
  }

  _setError(msg) {
    this.errorEl.textContent = msg || "";
    this.errorEl.hidden = !msg;
  }

  async _requestWakeLock() {
    try {
      if (navigator.wakeLock && navigator.wakeLock.request) {
        this.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Wake Lock is optional; ignore if unsupported or denied
    }
  }

  async _releaseWakeLock() {
    try {
      if (this.wakeLock) {
        await this.wakeLock.release();
        this.wakeLock = null;
      }
    } catch {
      this.wakeLock = null;
    }
  }

  _initAudio() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    this.audioCtx = new AudioCtx();
    if (this.audioCtx.state === "suspended") {
      this.audioCtx.resume();
    }

    const ctx = this.audioCtx;
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.volumeLevel * 0.45;
    this.masterGain.connect(ctx.destination);

    // Warm lowpass to keep phone speaker smooth and non-harsh
    const lpf = ctx.createBiquadFilter();
    lpf.type = "lowpass";
    lpf.frequency.value = 650;
    lpf.connect(this.masterGain);

    // Dual slightly detuned oscillators for ambient descent drone (200Hz -> 90Hz)
    this.droneGain = ctx.createGain();
    this.droneGain.gain.value = 0.001;
    this.droneGain.connect(lpf);

    this.droneOsc1 = ctx.createOscillator();
    this.droneOsc1.type = "sine";
    this.droneOsc1.frequency.value = MIRROR_DEFAULTS.startFreqHz;
    this.droneOsc1.connect(this.droneGain);

    this.droneOsc2 = ctx.createOscillator();
    this.droneOsc2.type = "triangle";
    this.droneOsc2.frequency.value = MIRROR_DEFAULTS.startFreqHz * 1.004;
    const osc2Gain = ctx.createGain();
    osc2Gain.gain.value = 0.25;
    this.droneOsc2.connect(osc2Gain);
    osc2Gain.connect(this.droneGain);

    // Soft brown-noise ambient bed (low level, NOT soundproofing)
    const bufferLen = ctx.sampleRate * 3;
    const noiseBuf = ctx.createBuffer(1, bufferLen, ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    let lastOut = 0;
    for (let i = 0; i < bufferLen; i++) {
      const white = Math.random() * 2 - 1;
      lastOut = (lastOut + 0.02 * white) / 1.02;
      data[i] = lastOut * 2.4;
    }
    const noiseSrc = ctx.createBufferSource();
    noiseSrc.buffer = noiseBuf;
    noiseSrc.loop = true;

    const noiseFilter = ctx.createBiquadFilter();
    noiseFilter.type = "bandpass";
    noiseFilter.frequency.value = 320;
    noiseFilter.Q.value = 0.7;

    this.noiseGain = ctx.createGain();
    this.noiseGain.gain.value = 0.14;
    noiseSrc.connect(noiseFilter);
    noiseFilter.connect(this.noiseGain);
    this.noiseGain.connect(this.masterGain);

    this.droneOsc1.start();
    this.droneOsc2.start();
    noiseSrc.start();
    this.noiseSrc = noiseSrc;
  }

  _playChime(freqHz = MIRROR_DEFAULTS.chimeFreqHz) {
    if (!this.audioCtx || !this.masterGain) return;
    const ctx = this.audioCtx;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freqHz, now);
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.28, now + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 3.2);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 3.3);
  }

  _stopAudio() {
    try {
      if (this.droneOsc1) this.droneOsc1.stop();
      if (this.droneOsc2) this.droneOsc2.stop();
      if (this.noiseSrc) this.noiseSrc.stop();
      if (this.audioCtx) this.audioCtx.close();
    } catch {
      // ignore already-stopped nodes
    }
    this.audioCtx = null;
    this.masterGain = null;
    this.droneOsc1 = null;
    this.droneOsc2 = null;
    this.droneGain = null;
    this.noiseSrc = null;
  }

  async start() {
    if (this.active) return;
    this._setError("");

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this._setError("Camera access requires HTTPS in iOS Safari (or localhost).");
      return;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: "user",
          width: { ideal: 480 },
          height: { ideal: 640 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      });
    } catch (err) {
      this._setError(`Could not open front camera: ${err.message || err.name}`);
      return;
    }

    this.videoEl.srcObject = this.stream;
    await this.videoEl.play();

    // Size capture canvas to video aspect ratio with max width 240px
    const vw = this.videoEl.videoWidth || 480;
    const vh = this.videoEl.videoHeight || 640;
    const scale = Math.min(1, 240 / vw);
    this.capW = Math.max(120, Math.round(vw * scale));
    this.capH = Math.max(120, Math.round(vh * scale));
    this.scratchCanvas.width = this.capW;
    this.scratchCanvas.height = this.capH;
    this.ghostCanvas.width = this.capW;
    this.ghostCanvas.height = this.capH;
    this.displayCanvas.width = this.capW * 2;
    this.displayCanvas.height = this.capH * 2;

    this._initAudio();
    await this._requestWakeLock();

    const meta = this.getSharedMeta();
    this.session = createSession({
      tool: "mirror-gate",
      entityTarget: meta.entityTarget,
      notes: meta.notes,
      metadata: {
        attentionMethod: this.faceDetector ? "FaceDetector + stillness proxy" : "Stillness proxy + manual fallback",
      },
    });
    this.session = appendSessionEvent(this.session, {
      type: "session_start",
      summary: "Mirror-Gate started (300 ms baseline delay)",
    });
    this.store.upsert(this.session);
    this.onSessionsChanged();

    this.active = true;
    this.frameBuffer = [];
    this.prevGray = null;
    this.smoothDx = 0;
    this.smoothDy = 0;
    this.attention = createAttentionState();
    this.manualHold = false;
    this.manualToggle = false;
    this._updateManualBtn();
    this.startTimeMs = performance.now();
    this.lastFrameMs = this.startTimeMs;
    this.lastCaptureMs = 0;
    this.chimePlayed = false;

    this.startBtn.hidden = true;
    this.activeBar.hidden = false;
    this.proxyEl.textContent = this.faceDetector
      ? "Attention Proxy: FaceDetector + stillness (not eye tracking)"
      : "Attention Proxy: frame stillness (not eye tracking)";

    this._loop(performance.now());
  }

  stop(reason = "Session ended") {
    if (!this.active) return;
    this.active = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.rafId = null;

    // Immediately snap display to 0ms / clear mirror
    this._stopAudio();
    this._releaseWakeLock();

    if (this.stream) {
      for (const t of this.stream.getTracks()) t.stop();
      this.stream = null;
    }
    this.videoEl.srcObject = null;
    this.frameBuffer = [];
    this.prevGray = null;

    if (this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "session_end",
        summary: reason,
      });
      this.session = closeSession(this.session);
      this.store.upsert(this.session);
      this.onSessionsChanged();
      this.session = null;
    }

    this.startBtn.hidden = false;
    this.activeBar.hidden = true;
    this.statusEl.textContent = "Standby — prop phone upright with screen facing you.";
    this.phaseEl.textContent = "Idle";
    this.delayEl.textContent = "0 ms";
    this.timerEl.textContent = "12:00";
    this.breathEl.textContent = "Ready";

    // Clear canvas to obsidian
    this.displayCtx.fillStyle = "#070709";
    this.displayCtx.fillRect(0, 0, this.displayCanvas.width, this.displayCanvas.height);
  }

  _extractGray(imageData) {
    const d = imageData.data;
    const len = imageData.width * imageData.height;
    const gray = new Uint8Array(len);
    for (let i = 0, j = 0; i < d.length; i += 4, j++) {
      gray[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    }
    return gray;
  }

  _loop(nowMs) {
    if (!this.active) return;
    const dtMs = nowMs - this.lastFrameMs;
    this.lastFrameMs = nowMs;
    const elapsedSec = (nowMs - this.startTimeMs) / 1000;

    // 1. Timeline & audio update
    const tl = evaluateMirrorTimeline(elapsedSec);
    const breath = evaluateBreathGuide(elapsedSec);

    if (tl.phase === "complete") {
      this.stop("Completed 12-minute Mirror-Gate sequence");
      return;
    }

    if (tl.chimeWindow && !this.chimePlayed) {
      this.chimePlayed = true;
      this._playChime(MIRROR_DEFAULTS.chimeFreqHz);
      if (this.session) {
        this.session = appendSessionEvent(this.session, {
          type: "threshold_chime",
          summary: "440 Hz threshold chime (5:00)",
        });
        this.store.upsert(this.session);
      }
    }

    if (this.audioCtx && this.droneOsc1 && this.droneOsc2 && this.droneGain) {
      const now = this.audioCtx.currentTime;
      this.droneOsc1.frequency.setTargetAtTime(tl.droneHz, now, 0.2);
      this.droneOsc2.frequency.setTargetAtTime(tl.droneHz * 1.004, now, 0.2);
      // Breath-gated subtle drone swell
      const breathGain = 0.22 + 0.14 * breath.expansion;
      this.droneGain.gain.setTargetAtTime(breathGain * tl.gainScale, now, 0.25);
    }

    // 2. Capture downscaled frame at ~20 fps into bounded ring buffer
    let isAttentive = false;
    if (nowMs - this.lastCaptureMs >= this.captureIntervalMs && this.videoEl.readyState >= 2) {
      this.lastCaptureMs = nowMs;
      // Mirror horizontally for natural reflection
      this.scratchCtx.save();
      this.scratchCtx.translate(this.capW, 0);
      this.scratchCtx.scale(-1, 1);
      this.scratchCtx.drawImage(this.videoEl, 0, 0, this.capW, this.capH);
      this.scratchCtx.restore();

      const img = this.scratchCtx.getImageData(0, 0, this.capW, this.capH);
      this.frameBuffer.push({ ts: nowMs, imageData: img });

      // Prune frames older than maxBufferMs
      while (this.frameBuffer.length > 2 && nowMs - this.frameBuffer[0].ts > this.maxBufferMs) {
        this.frameBuffer.shift();
      }

      const gray = this._extractGray(img);
      const motion = analyzeFrameMotion(this.prevGray, gray, this.capW, this.capH);
      this.prevGray = gray;

      // Smooth velocity vector for motion-extrapolated ghost approximation
      this.smoothDx = this.smoothDx * 0.72 + motion.dx * 0.28;
      this.smoothDy = this.smoothDy * 0.72 + motion.dy * 0.28;

      // Optional FaceDetector check every 450ms
      if (this.faceDetector && nowMs - this.lastFaceCheckMs > 450) {
        this.lastFaceCheckMs = nowMs;
        this.faceDetector
          .detect(this.scratchCanvas)
          .then((faces) => {
            this.faceDetected = faces && faces.length > 0;
          })
          .catch(() => {
            this.faceDetected = null;
          });
      }

      const presenceOk = this.faceDetected !== null ? this.faceDetected : motion.hasPresence;
      isAttentive = presenceOk && motion.centerDiff <= MIRROR_DEFAULTS.stillnessThreshold;
      this._lastAttentive = isAttentive;
    } else {
      isAttentive = Boolean(this._lastAttentive);
    }

    // 3. Step attention state machine
    this.attention = stepAttentionState(this.attention, {
      dtMs,
      isAttentive,
      manualHold: this.manualHold || this.manualToggle,
    });

    if (this.attention.justLocked && this.session) {
      this._playChime(440);
      this.session = appendSessionEvent(this.session, {
        type: "attention_lock",
        summary: "Attention locked (5s held) — delay stretched to 1000 ms",
      });
      this.store.upsert(this.session);
      this.onSessionsChanged();
    } else if (this.attention.justBroke && this.session) {
      this.session = appendSessionEvent(this.session, {
        type: "attention_break",
        summary: "Attention broken — delay snapped to 0 ms",
      });
      this.store.upsert(this.session);
      this.onSessionsChanged();
    }

    // 4. Pick delayed frame from ring buffer
    const desiredTs = nowMs - this.attention.targetDelayMs;
    let frameEntry = this.frameBuffer[this.frameBuffer.length - 1];
    if (this.attention.targetDelayMs > 0 && this.frameBuffer.length > 1) {
      for (let i = this.frameBuffer.length - 1; i >= 0; i--) {
        if (this.frameBuffer[i].ts <= desiredTs) {
          frameEntry = this.frameBuffer[i];
          break;
        }
      }
    }

    // 5. Render dark, desaturated mirror + optional motion-extrapolated ghost + sigil
    const ctx = this.displayCtx;
    const dw = this.displayCanvas.width;
    const dh = this.displayCanvas.height;
    ctx.fillStyle = "#060608";
    ctx.fillRect(0, 0, dw, dh);

    if (frameEntry) {
      const src = frameEntry.imageData;
      if (!this.dimBuf || this.dimBuf.width !== src.width || this.dimBuf.height !== src.height) {
        this.dimBuf = this.ghostCtx.createImageData(src.width, src.height);
      }
      this.ghostCtx.putImageData(dimFrame(src, this.dimBuf), 0, 0);
      ctx.save();
      ctx.drawImage(this.ghostCanvas, 0, 0, dw, dh);
      ctx.restore();

      // Motion-extrapolated ghost layer (honest causal approximation of half-beat-ahead echo)
      if (this.attention.ghostEnabled) {
        const offsetX = Math.max(-28, Math.min(28, this.smoothDx * 3.2));
        const offsetY = Math.max(-22, Math.min(22, this.smoothDy * 3.2));
        ctx.save();
        ctx.globalAlpha = 0.24;
        ctx.drawImage(this.ghostCanvas, offsetX, offsetY, dw, dh);
        ctx.restore();
      }
    }

    // Subtle dark vignette
    const grad = ctx.createRadialGradient(dw / 2, dh / 2, dw * 0.22, dw / 2, dh / 2, dw * 0.68);
    grad.addColorStop(0, "rgba(0,0,0,0)");
    grad.addColorStop(1, "rgba(4,4,6,0.78)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, dw, dh);

    // Procedural sigil overlay with ultra-slow breath pulse (zero flicker)
    const sigilAlpha = this.attention.sigilOpacity * breath.gentlePulse;
    drawProceduralSigil(ctx, dw, dh, sigilAlpha, breath.expansion);

    // 6. Update HUD
    this.phaseEl.textContent = tl.phaseLabel;
    this.timerEl.textContent = formatClock(tl.remainingSec);
    this.delayEl.textContent = `${this.attention.targetDelayMs} ms`;
    this.breathEl.textContent = breath.cue;

    if (this.attention.mode === "locked") {
      this.statusEl.textContent = "Locked — 1000 ms delay + motion-extrapolated ghost active";
    } else if (this.attention.mode === "acquiring") {
      const sec = (this.attention.holdMs / 1000).toFixed(1);
      this.statusEl.textContent = `Holding steady (${sec}s / 5.0s) — sigil resolving`;
    } else if (this.attention.mode === "snapped") {
      this.statusEl.textContent = "Attention broken — snapped to 0 ms live reflection";
    } else {
      this.statusEl.textContent = "Baseline — 300 ms delayed reflection";
    }

    this.rafId = requestAnimationFrame((t) => this._loop(t));
  }
}
