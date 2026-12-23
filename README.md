# FogSight

A free web app (PWA) that **improves the visible contrast** of a foggy road in real time, using the phone's rear camera. The phone is dash-mounted in landscape.

> **FogSight is a contrast aid. It does not see through fog, and it can miss hazards.**
> It can only make visible what the camera already captured, faintly. Where the camera captured nothing, it shows nothing, and when there is too little signal it tells you so.

- Everything runs on the phone (WebGL2). No accounts, ads, analytics, uploads or recording.
- No neural networks and no generative "restoration": every output pixel is a fixed function of the **current** camera frame plus a few smoothed numbers. Frames are never blended, so a moving hazard can never be hidden by ghosting.
- When there is no usable signal it shows **NO USABLE VISIBILITY: slow down, pull over somewhere safe off the road** instead of an image.
- If no new frame has been shown for 300 ms, the view is covered with **CAMERA STALLED** and the camera restarts on its own.

## Using it

1. Open the app's https address in **Safari** (iPhone) or **Chrome** (Android) and add it to the Home Screen (the app has a guide).
2. **While parked:** accept the safety notice, tap **Start camera**, allow the camera. Optionally turn on speed warnings (GPS), choose "How far can you see?" (25/50/100/200 m) and pick a mode.
3. Mount the phone low, in landscape, so it never blocks your view of the road.
4. While driving (above 5 km/h) you only see the view, the warnings, and one large **ORIGINAL / ENHANCED** toggle. Everything else is hidden.

**Modes:** Auto (default; does almost nothing in clear weather), Day fog, Night fog (local airlight for headlight glare), High-contrast mono (red/amber lights keep their colour).
**Parked only:** strength, contrast limit, 1x / 1.5x / 2x digital zoom, split-screen before/after, lens picker, camera controls the browser exposes (torch, zoom, focus, exposure), night dim, test mode with a photo or video, debug panel (also: long-press the FOG badge for one second).

**Fog level** (Clear / Light / Dense / Severe) comes from transmission and contrast statistics. It is **not** a distance in metres: no calibrated method is used, so none is shown.
**Stopping-distance warning** (guidance only): `d = v·2.5 + v² / (2·0.35·9.81)`, v in m/s. When d is longer than the distance you chose by eye while parked, a large **SLOW DOWN** banner (and an optional tone) appears. The app never displays a "safe speed".

## How the image pipeline works (WebGL2 fragment shaders)

| Step | What happens |
|---|---|
| 1 | Upload the newest frame (`requestVideoFrameCallback`, never a queued old frame), centre-crop for digital zoom, sRGB → linear. |
| 2 | **Airlight** from a 64×36 statistics image read back asynchronously (PBO + fence, no stall): top 1% of a 5×5-cell eroded dark channel. Erosion removes anything smaller than about 100 px, so headlights and tail lights are rejected. Smoothed over ~1 s. |
| 3 | **Transmission** at ¼ resolution: dark channel of I/A, 5×5 min filter, then a fast guided filter (Gaussian windows) with the luminance as guide, to avoid halos. |
| 4 | **Recovery** `J = (I − A) / max(t, t0) + A`. `t0` adapts to the measured sensor noise, so dense fog does not turn into amplified grain. Pixels clearly brighter than the airlight (lights, glare) are not dehazed. |
| 5 | **Local contrast** on luminance only: edge-preserving (self-guided) base, noise-cored detail, clipped at an adjustable limit (like CLAHE's clip), plus a gentle global stretch (at most 2×) and a soft highlight shoulder that never goes below the input's brightness. |
| 6 | **Edge-aware denoise** (5×5 bilateral), strongest where the total noise gain (1/t × stretch) is highest, i.e. where transmission is lowest; then cored mild sharpening. |
| 7 | **Red/amber lights**: output must be at least as bright in red and at least as saturated as the input, otherwise the input colour is restored. Bright lights of any colour are never output darker. |
| 8 | Parameters are smoothed over time; pixels never are. |

Night fog mode uses a spatially varying airlight: a 1/16-resolution map of each block's darkest samples (the glare veil), Gaussian-blurred.
Performance: internal resolution steps down automatically (1.0 → 0.45) when the GPU falls behind or CPU time per frame rises (heat), and steps back up only after a long healthy period. If the GPU has not finished the previous frame, the new frame is skipped rather than queued.

## Develop and test

Requires Node.js 20 or newer.

```powershell
npm install
npm run dev
npm test
npm run test:gpu
npm run build
```

- `npm test`: 26 unit tests (stopping distance, motion state, stall watchdog, lens choice, adaptive resolution, settings, and the fog estimator on synthetic fog: clear, light, dense, severe, night with headlights, near-uniform white, black).
- `npm run test:gpu`: runs the **real shaders** headless in your installed Chrome or Edge (software GPU) on 1280×720 synthetic fog `I = J·t + A·(1−t)` with sensor noise: 64 checks, including "clear images are barely changed", "the white frame triggers NO USABLE VISIBILITY", "no output edge away from any input/true edge", "no halos on flat road", "contrast up, noise controlled", "tail lights not dimmed or desaturated", "headlights not dimmed" and "two headlights stay distinct". Open `http://localhost:5173/tests/gpu/index.html` during `npm run dev` to see the images.
- `samples/`: synthetic test images for the in-app test mode (Settings › Test with a photo or video). Regenerate with `npx vite-node scripts/make-samples.ts`.

## Put it online for free (beginner steps)

The camera only works over **https**. Both options below give you a free https address.

### Option A: Cloudflare Pages, drag and drop (easiest, no Git)

1. In this folder run `npm install`, then `npm run build`. This creates a `dist` folder.
2. Go to <https://dash.cloudflare.com/sign-up> and create a free account (or sign in).
3. In the left menu choose **Workers & Pages** → **Create** → **Pages** tab → **Upload assets** (sometimes "Use direct upload").
4. Give the project a name, e.g. `fogsight-yourname`, then **Create project**.
5. Drag the **`dist` folder** (not the project folder) onto the upload box, then **Deploy site**.
6. Your app is at `https://fogsight-yourname.pages.dev`. Open it on the iPhone in Safari and add it to the Home Screen.
7. To update later: `npm run build`, then in the project choose **Create deployment** and upload `dist` again. The app shows "Update ready" while parked.

### Option B: GitHub Pages (automatic on every push)

1. Create a free account at <https://github.com>, then a **new public repository** called `fogsight` (no README).
2. In this folder, save the code as a commit (once), then connect it to GitHub:
   ```powershell
   git add -A
   ```
   ```powershell
   git commit -m "FogSight"
   ```
   ```powershell
   git remote add origin https://github.com/YOUR-USERNAME/fogsight.git
   ```
   ```powershell
   git push -u origin main
   ```
3. On GitHub: repository **Settings** → **Pages** → **Source: GitHub Actions**.
4. Open the **Actions** tab and wait for "Deploy to GitHub Pages" to turn green (about 2 minutes).
5. Your app is at `https://YOUR-USERNAME.github.io/fogsight/`.

## iPhone checklist (I could not test on a physical iPhone)

**Parked, engine off, handbrake on:**
1. Open the https address in Safari, add it to the Home Screen, and launch it from the icon. It should open full screen with no Safari bars.
2. Hold the phone in portrait: "Rotate your phone" must cover the screen. Rotate to landscape and check that nothing is hidden under the notch or the home bar.
3. Accept the notice, tap **Start camera**, allow access. The debug panel (long-press FOG badge) should show the lens "Back Camera" (not Ultra Wide / Dual / Triple) and about 30 fps at 1280×720.
4. Settings › Camera lens: switch to another lens and back. Close the app fully, reopen it, and check the choice is remembered and you are not asked for the camera again on every launch.
5. Cover the lens with your hand: the fog level should rise, then NO USABLE VISIBILITY should appear. Uncover: it clears within about 2 seconds.
6. Press the side button to lock the phone, then unlock it. Swipe to another app, then come back. The camera must restart by itself (CAMERA STALLED may flash briefly), or show "Tap to restart camera", which must work.
7. Leave the phone untouched for 5 minutes: the screen must not lock. If it does, set Settings › Display & Brightness › Auto-Lock › Never.
8. Turn on speed warnings and allow location. Set sight distance to 25 m. Use split view to compare ORIGINAL and ENHANCED on a real scene, and check the debug panel's fps stays near 30 for 10 minutes and the phone does not get hot.
9. Turn on Airplane Mode, close the app fully and reopen it from the icon: it must still open (offline app shell).

**As a passenger only (someone else drives, phone mounted):**
10. Above 5 km/h: only the view, the warnings and the big toggle are visible; settings are gone. At about 30 km/h with 25 m chosen, the SLOW DOWN banner appears (it is guidance, not a safe speed). Tap ORIGINAL/ENHANCED: the view must stay live and smooth, with no frozen frames, no lag you can notice when the car turns, and no shapes that are not on the road. Note anything wrong, and stop testing if it distracts the driver.

## Known limitations

- **Not tested on a real iPhone or Android phone, and not on real fog footage.** All automated checks use synthetic fog and software rendering. Fog-level and no-visibility thresholds are tuned on synthetic scenes, not calibrated on real roads.
- The dark-channel prior misreads large white or grey objects (a white truck, an overcast sky, snow) as fog. In daylight with low transmission the sky can look grainy.
- Night fog is hard. Glare is treated as veil, but the gap between two very close lights still narrows somewhat (in the test the dip went from 80 to 52 / 255).
- In very dense fog with t below about 0.07, red tail lights appear pinkish-white even in the input; nothing can bring back colour the camera did not capture.
- Performance targets (30 fps at 1280×720, <50 ms added latency) are **not verified**. Headless software rendering takes about 0.7 s per frame and says nothing about an iPhone. Camera-to-screen latency is shown in the debug panel only where the browser reports capture timestamps.
- Phone heat cannot be read by a web app; it is inferred from rising frame time.
- Torch, focus, exposure and hardware zoom only appear if the browser exposes them (often not on iPhone).
- Wake Lock in Home Screen web apps was unreliable before iOS 18.4; the app then tells you to turn off Auto-Lock.
- iOS shows a plain launch screen (no custom splash images).
- GPS speed lags reality by about a second and can drop in tunnels. If the fix is lost while moving, the driving UI stays on for 60 seconds (fail-safe). With GPS off, the app cannot tell whether you are moving and asks you to confirm "I am parked" before settings.
- The 8-bit fallback (phones without float render targets) shows the original view only.
