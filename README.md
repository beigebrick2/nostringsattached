# Strudel Gyro

A minimal page with an embedded Strudel REPL. Press the large **start** button
to begin playback, and the gyroscope (or the fallback slider) drives the sound.
The debug controls are collapsed by default.

## Gyroscope control

The sketch reads the device's gyroscope (`DeviceMotionEvent.rotationRate`) and
uses the magnitude of the rotation vector as one normalized input. That input
drives six Strudel parameters:

| Parameter | Range at 0 input | Range at full input |
| --------- | ---------------- | ------------------- |
| `setcpm()` | CPM min (default `0`) | CPM max (default `40`) |
| `dist()` | Dist min (default `0`) | Dist max (default `0.5`) |
| `lpf()` | LPF min (default `400 Hz`) | LPF max (default `1600 Hz`) |
| `lpq()` | LPQ min (default `8`) | LPQ max (default `30`) |
| `gain()` | Gain min (default `0`) | Gain max (default `1`) |
| `transpose()` | Transpose min (default `0` st) | Transpose max (default `12` st) |

All six are smoothed with `lerp()` before being applied; transpose is rounded
to whole semitones. The effects and gain
are injected into every evaluation as an invisible `all(...)` transform, so the
pattern in the editor stays untouched.

## Debug panel

The panel is hidden by default; open the **Debug** disclosure to change values
live:

- **Gyro min / Gyro max (°/s)** — the magnitude window mapped to `0–1`
  (defaults `0` / `360`). Values below the minimum map to zero.
- **CPM min / CPM max** — tempo at zero and full input (defaults `0` / `40`).
- **Dist min / Dist max** — distortion at zero and full input (defaults
  `0` / `0.5`).
- **LPF min / LPF max** — filter cutoff at zero and full input (defaults
  `400` / `1600` Hz).
- **LPQ min / LPQ max** — filter resonance at zero and full input (defaults
  `8` / `30`).
- **Gain min / Gain max** — output level at zero and full input (defaults
  `0` / `1`).
- **Transpose min / Transpose max** — pitch shift in semitones at zero and full
  input (defaults `0` / `12`).
- **Fallback input** — normalized `0–1` slider used when no gyro data is
  available (for example on a desktop).
- **Spoof gyro** — check the box and drag the slider to fake a gyro magnitude
  even on a device that has a real gyro. Its maximum follows **Gyro max**.
- **Keep screen awake** — uses the Screen Wake Lock API so the phone or laptop
  screen does not dim or lock while the page is open. On by default, remembered
  in `localStorage`, and the status label shows whether the lock is active.
  Needs HTTPS (or `localhost`).

The readout shows the active source, gyro magnitude, normalized input, and the
resulting CPM, dist, lpf, lpq, gain, and transpose values.

On iOS 13+, the page asks for motion permission on the first tap or keypress.

The Strudel editor is a 1:1 square sized to `50vmin` (half of the shorter
viewport axis).

## Visuals

Every sound Strudel schedules spawns a circle on the canvas at a random
position with a random radius. Circles fade out over 1.5 seconds, and older
circles are dropped so the canvas stays responsive.

The trigger hook rides along with the same invisible `all(...)` transform used
for the effects, so it does not modify the pattern in the editor.

## Fullscreen

Click the canvas to make it fullscreen. Click again (or press `Esc`) to exit.

While fullscreen, the canvas resizes its drawing buffer to the viewport, so the
visuals fill the screen at native resolution instead of being stretched. It
returns to `800 × 600` when you exit. The resize is also reapplied when the
window or screen orientation changes.

## Keep the screen awake

**Keep screen awake** in the debug panel uses the
[Screen Wake Lock API](https://developer.mozilla.org/en-US/docs/Web/API/Screen_Wake_Lock_API)
to stop the device from dimming or locking the screen while the sketch is open.
It is on by default; uncheck it to let the screen sleep normally.

The browser releases the lock whenever the page is hidden, so the page requests
a new one when it becomes visible again and after a tap or keypress (some
browsers only grant it after a user gesture). The status text beside the
checkbox shows whether the lock is active, paused, or was refused.

The API needs a secure context, so it works on `http://localhost` and over
HTTPS, but not over a plain-HTTP LAN address. The system can also refuse the
lock (for example in battery saver mode); tapping the page retries it.

## Profiles

A profile is a local JSON file that stores the Strudel code together with the
debug-panel values, so you can switch between complete setups. Use the
**Profile** dropdown in the debug panel to load one.

A profile file looks like this:

```json
{
  "name": "Default",
  "code": "$:sound(\"[piano,organ_4inch/2]\").fast(2)",
  "settings": {
    "gyroMin": 0,
    "gyroMax": 360,
    "cpmMin": 10,
    "cpmMax": 40,
    "distMin": 0,
    "distMax": 0.5,
    "lpfMin": 400,
    "lpfMax": 1600,
    "lpqMin": 8,
    "lpqMax": 30,
    "gainMin": 0.1,
    "gainMax": 0.7,
    "transposeMin": -6,
    "transposeMax": 18,
    "fallbackInput": 0,
    "spoofEnabled": false,
    "spoofValue": 0
  }
}
```

`profiles/index.json` is the manifest the dropdown reads:

```json
{
  "profiles": [
    { "file": "default.json", "name": "Default" },
    { "file": "bells.json", "name": "bells" }
  ]
}
```

To add a profile by hand, drop a new JSON file in `profiles/` and add it to
`index.json`. To save the current pattern and settings from the page, type a
name and press **Save profile**. Saving reuses the name: if a profile with that
name already exists, it is replaced, so there is only ever one profile per name.
The page sends the profile to `POST /api/profiles`, which writes
`profiles/<slug>.json` and updates `index.json`.

Select a profile and press **Overwrite selected** to replace that profile's code
and settings in place, keeping its name and file. The button is disabled until a
profile is selected. An overwrite also sends `file` in the request body, which
tells the server to update that exact file instead of creating a new one.

The last loaded profile is remembered in `localStorage` and restored on the next
visit.

Saving needs the included server (a plain static server has no write access). If
the save request fails, the page downloads the profile JSON instead so you can
move it into `profiles/` manually and add it to the manifest.

## Run

The profile feature saves through a small local server, so start it with:

```sh
python3 serve.py
```

Then visit http://localhost:8000. Click anywhere (or press a key) if you do not
hear audio immediately — browsers require a user gesture before playing sound.

`serve.py` serves the folder like `python3 -m http.server`, with one extra
endpoint (`POST /api/profiles`) that writes new profiles. A plain static server
still works for everything except saving; in that case saving downloads the JSON
file instead.

If port 8000 is already taken (for example by a running
`python3 -m http.server 8000`), `serve.py` exits with a message. Stop the other
server or pick another port:

```sh
PORT=8001 python3 serve.py
```

Both p5.js and Strudel are loaded from CDNs, so an internet connection is
required.

## Access from your phone

`serve.py` listens on every network interface, so a phone on the same network can
open the Mac's LAN address:

```sh
ipconfig getifaddr en0        # e.g. 172.17.0.91
# then open http://<that-ip>:8000 on the phone
```

Plain HTTP is enough to load the page, play the pattern, edit it, and save
profiles, but the gyroscope (`DeviceMotionEvent`) and the screen wake lock both
require a
[secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts).
Over HTTP the sketch stays on the **fallback input** / **spoof gyro** sliders,
and **Keep screen awake** reports that HTTPS is needed.

To use the real gyroscope and keep the screen awake, serve the page over HTTPS.
The quickest way is a temporary tunnel:

```sh
# Cloudflare Tunnel (no account needed for a quick tunnel)
cloudflared tunnel --url http://localhost:8000
# …then open the printed https://….trycloudflare.com URL on the phone
```

Tailscale or ngrok work too. A quick tunnel is publicly reachable while it runs,
so stop it when you are done. Profiles saved from the phone are written to this
folder on the Mac.
