// Veil & Signal PWA bootstrap
import { SessionStore } from "./sessions.js";
import { MirrorGateController } from "./mirror-gate.js";
import { SignalCarrierController } from "./signal-carrier.js";
import { LivingLexiconController } from "./living-lexicon.js";
import { SessionLogController } from "./session-ui.js";

const store = new SessionStore();
const logUi = new SessionLogController({ store });

const mirror = new MirrorGateController({
  store,
  getSharedMeta: () => logUi.getSharedMeta(),
  onSessionsChanged: () => logUi.render(),
});

const signal = new SignalCarrierController({
  store,
  getSharedMeta: () => logUi.getSharedMeta(),
  onSessionsChanged: () => logUi.render(),
});

const lexicon = new LivingLexiconController({
  store,
  getSharedMeta: () => logUi.getSharedMeta(),
  onSessionsChanged: () => logUi.render(),
});

// Tab navigation
const tabs = document.querySelectorAll("[data-tab]");
const panels = document.querySelectorAll("[data-panel]");

function switchTab(name) {
  // Stop active media streams cleanly when switching between hardware tools
  if (name !== "mirror" && mirror.active) mirror.stop("Switched tab");
  if (name !== "signal" && signal.active) signal.stop();
  if (name !== "lexicon" && lexicon.active) lexicon.stop();

  tabs.forEach((b) => {
    const active = b.dataset.tab === name;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  panels.forEach((p) => {
    p.hidden = p.dataset.panel !== name;
  });
  if (name === "log") logUi.render();
  if (name === "lexicon") lexicon._renderConstellation();
}

tabs.forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));

// Offline status badge
const netBadge = document.getElementById("net-badge");
function updateNet() {
  if (!netBadge) return;
  netBadge.textContent = navigator.onLine ? "On-device" : "Offline ready";
}
window.addEventListener("online", updateNet);
window.addEventListener("offline", updateNet);
updateNet();

// Register Service Worker for offline PWA use
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}
