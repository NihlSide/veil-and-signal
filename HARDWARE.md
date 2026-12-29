# Hardware & iOS Safari WebKit Audit (Base iPhone 16)

This audit documents what a Safari web app / PWA on a **base iPhone 16** can and cannot access, evaluates proposed experimental sensor channels, and specifies the Living Lexicon's grid encoding and cycle timing formulas.

## 1. Verified iPhone 16 Hardware & Safari / WebKit Capabilities

| Subsystem | Base iPhone 16 Hardware | iOS Safari / WebKit Web App Access | Verification Source |
|---|---|---|---|
| **Front Camera** | 12MP TrueDepth camera, ƒ/1.9, native video up to 4K 60fps / 1080p | Exposes standard 2D RGB video via `navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } })` over HTTPS. Typical WebRTC/Safari stream is 720p–1080p at 24–30 fps (downscaled in-app to 240×320 or 96×128 for memory efficiency). | [Apple iPhone 16 Technical Specifications](https://www.apple.com/iphone-16/specs/) |
| **TrueDepth / IR Dot Projector** | Face ID IR flood illuminator & dot projector | **Not exposed to WebKit.** Web apps cannot read IR frames, structured-light dot patterns, or TrueDepth depth maps. | [Apple iPhone 16 Technical Specifications](https://www.apple.com/iphone-16/specs/) |
| **LiDAR Scanner** | **Absent** on base iPhone 16 (Pro models only) | Not available. | [Apple iPhone 16 Technical Specifications](https://www.apple.com/iphone-16/specs/) |
| **Accelerometer / Gyroscope** | High-g accelerometer + high dynamic range gyro | Exposed via `DeviceMotionEvent` after an explicit user-gesture call to `DeviceMotionEvent.requestPermission()` in a secure context (HTTPS). Typical event rate ~60 Hz (~16.7 ms). | [MDN DeviceMotionEvent](https://developer.mozilla.org/en-US/docs/Web/API/DeviceMotionEvent) |
| **Magnetometer / Compass** | Internal magnetometer fused by iOS | W3C Generic Sensor `Magnetometer` is **not supported in Safari/WebKit** (limited availability). Safari exposes only fused compass heading via `DeviceOrientationEvent.webkitCompassHeading` (and `webkitCompassAccuracy`) after `DeviceOrientationEvent.requestPermission()`. | [MDN Magnetometer](https://developer.mozilla.org/en-US/docs/Web/API/Magnetometer), [MDN DeviceOrientationEvent](https://developer.mozilla.org/en-US/docs/Web/API/DeviceOrientationEvent) |
| **Ambient Light Sensor** | Dual ambient light sensors | W3C `AmbientLightSensor` is **not supported in Safari/WebKit** (limited availability). Web apps approximate relative ambient light shifts from front-camera frame luminance. | [MDN AmbientLightSensor](https://developer.mozilla.org/en-US/docs/Web/API/AmbientLightSensor) |
| **Timer Resolution** | Hardware monotonic clock | `performance.now()` uses reduced time precision in browsers (1 ms granularity in WebKit without cross-origin isolation) to mitigate timing side-channels. | [MDN High precision timing](https://developer.mozilla.org/en-US/docs/Web/API/Performance_API/High_precision_timing) |
| **Audio Output / Mic** | Built-in stereo speakers + mic array (no headphone jack) | Web Audio API requires a user tap to unlock. Enabling `getUserMedia({ audio: true })` on iOS Safari switches audio routing to voice/measurement mode, which often lowers speaker playback volume. Phone speakers cannot physically reproduce infrasound (<20 Hz). | [Apple iPhone 16 Technical Specifications](https://www.apple.com/iphone-16/specs/) |
| **Secure Context & `localhost`** | iOS Safari / standalone PWA | Camera, mic, Web Crypto `crypto.subtle`, and motion sensors require a Secure Context (HTTPS). Per W3C/MDN, `http://localhost` is a Secure Context. **Unverified caveat:** serving from iSH on `http://localhost` into iOS Safari has not been verified on physical iPhone 16 hardware here, and iOS aggressively suspends background apps like iSH when switching to Safari. HTTPS via GitHub Pages is the reliable deployment path. | [MDN Secure contexts](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) |

## 2. Evaluation of Proposed Return Channels

| Proposed Channel | Verdict | Technical Reason |
|---|---|---|
| **Screen OLED PWM interacting with rolling shutter** | **Rejected (infeasible)** | The front camera faces away from the display toward the user, so it does not directly image the screen's PWM flicker. Moreover, iPhone's ISP applies automatic exposure/anti-flicker processing and WebKit exposes compressed ~24–30 fps RGB frames—nowhere near the raw shutter readout needed to resolve 480 Hz OLED PWM. |
| **TrueDepth IR structured light** | **Rejected (infeasible)** | WebKit does not expose the IR camera or structured-light depth buffer to web pages or PWAs. |
| **Raw 3-axis Magnetometer drift** | **Rejected (infeasible in Safari)** | The W3C `Magnetometer` API is absent in Safari/WebKit. Only CoreLocation/CoreMotion-fused `webkitCompassHeading` (degrees) is exposed, which smooths out microtesla-scale raw drift. Our code feature-detects `Magnetometer` if a future browser adds it, and falls back to `webkitCompassHeading` / `alpha` drift. |
| **Multi-channel physical coincidence (implemented)** | **Built** | Uses the 4 channels actually accessible in Safari: (1) front-camera motion field, (2) front-camera luminance delta (or `AmbientLightSensor` where supported), (3) `DeviceMotion` acceleration magnitude delta, and (4) `webkitCompassHeading` / `alpha` drift (or `Magnetometer` where supported). |

### Timing & Correlation Caveats
- **50 ms coincidence window (configurable):** Camera frames at 12–24 fps arrive every ~42–83 ms, while `DeviceMotion` arrives every ~16.7 ms. A 50 ms window is therefore tight relative to camera frame intervals; users can widen it in the UI (15–500 ms).
- **Channel correlation:** `cameraMotion` and `cameraLuminance` come from the same camera sensor and commonly move together when a hand or head shifts light on the lens. Similarly, `deviceMotion` and `compassDrift` are both driven by physical movement or vibration of the phone. Multi-channel coincidence reliably detects **physical disturbances** (taps on the table, hand movement, shadows, phone tilt) rather than independent non-physical signals.
- **Cycle fallback:** Because strict 3-of-4 coincidences within 50 ms are rare in a still room, a slow cycle boundary (3.6 s) surfaces a word via fallback and labels it explicitly as `fallback` vs `coincidence`.

## 3. Living Lexicon Grid, Encoding & Timing Formulas

- **Grid dimensions:** $6 \times 6 = 36$ cells ($N = 36$), indexed $(x, y) \in \{0..5\}^2$, normalized coordinates $n_x = x/5, n_y = y/5$.
- **Cluster base signature ($S_c \in \mathbb{R}^{36}$):**
  $$\tilde{S}_c(x, y) = 0.65 \cos(\pi (f_{x1} n_x + f_{y1} n_y) + p_1) + 0.35 \sin(\pi (f_{x2} n_x - f_{y2} n_y) + p_2)$$
  $$S_c = \frac{\tilde{S}_c}{\|\tilde{S}_c\|_2}$$
  where $(f_{x1}, f_{y1}, p_1, f_{x2}, f_{y2}, p_2)$ are deterministically seeded from `FNV-1a(cluster.id, theme, index)`.
- **Word phase signature ($S_w \in \mathbb{R}^{36}$):**
  $$\tilde{S}_w[i] = S_c[i] + \delta_w[i], \quad \delta_w[i] \sim \text{Uniform}(-0.28, 0.28), \quad S_w = \frac{\tilde{S}_w}{\|\tilde{S}_w\|_2}$$
  Uniqueness is guaranteed by deterministic collision resolution: if `quantize(S_w)` matches any previously seen key, a deterministic nonce $n = 1, 2, \dots, 63$ re-seeds $\delta_w$ until unique.
- **Similarity & distance:**
  $$\text{sim}(a, b) = \frac{a \cdot b}{\|a\|_2 \|b\|_2}, \qquad d_{\cos}(a, b) = 1 - \text{sim}(a, b)$$
- **Personalization weighting with decay:**
  $$W(w, t) = \min\!\left(1.45,\; 1 + 0.12 \sum_{k} 0.5^{(t - t_k)/T_{1/2}}\right), \quad T_{1/2} = 30\text{ days}$$
- **Cycle timing:** Slow 3,600 ms cycle boundary; progressive stroke-path reveal over 2,400 ms (cubic ease-out); zero flickering or strobing.

## 4. Tamper-Evident Log Security Limits
Exported JSON bundles compute a chronological SHA-256 hash chain over canonicalized JSON entries ($H_i = \text{SHA256}(\text{canon}(i, H_{i-1}, \text{session}_i))$), with an optional PBKDF2-HMAC-SHA256 signature over the head hash. This **detects** post-hoc edits to an exported file, but **cannot prevent** someone from modifying local storage or re-signing a file if they have access to the device and passphrase.
