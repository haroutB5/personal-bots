# Computer live view zoom and landscape (1.67.80)

The Computer tab's full-screen live view (desktop and browser sources) zooms and pans as a view transform only: nothing is sent to the laptop for it. The range is fit (1x) to 5x and the picture never leaves the screen. While full screen is open the phone may rotate; closing it (Back, Exit) returns to portrait.

## Sub-features

- `pinch` two fingers zoom about their centre, in watch mode and in Take control; a pinch never clicks.
- `pan` while zoomed: one finger in watch mode, two fingers in Take control (one finger there stays clicks, drags and scrolls).
- `double-tap` watch mode: 2.5x at the tapped point, again back to fit. In Take control a double tap stays a double click; the `2.5× · Fit` chip resets the zoom.
- `zoomed-tap` in Take control a one-finger tap while zoomed clicks the page point under the finger (the transform is inverted: `screenToFrame` in `liveZoom.ts`).
- `landscape` rotating refits the view and keeps the zoomed middle in the middle; in browser control the new Viewport size is sent so the page fills the landscape screen.
- Unit tests: `liveZoom.test.ts` (fit, limits, pan clamp, tap inversion at several zoom states, rotation refit) and `liveZoomGesture.test.ts` (watch and control gestures); `LiveFrameFitTest.kt` (native zoomed matrix, top align, rotation request).

## Driving it with adb

Flow 15 lives in `scripts/computer_zoom.py`. It serves a test page on 127.0.0.1 (a 10 x 16 grid with one magenta target; a click on a cell fetches `/hit/<cell>`, every load and resize fetches `/vp/<w>x<h>`) and shows it in the throwaway server's own headless browser, never Harout's desktop or browser. Multitouch goes in through the emulator console (`adb emu event send` with `ABS_MT_*` events): on the Google APIs image SELinux refuses `sendevent` from the shell. Rotation is `adb emu sensor set acceleration`; the screen rotation is read from `dumpsys window`. The zoom is measured from the magenta box in raw screenshots.

Watch first: Developer (the fake bot) opens the page with `MCPONCE preview_open`, the flow opens full screen from the inline picture, then double tap (2.1x to 2.9x, chip says 2.5), one-finger pan (horizontal: the bot's page is wide, so at 2.5x its height still fits and stays centred), double tap back to fit, pinch, landscape while zoomed (chip kept), Exit while sideways (rotation back to 0); the page logs no click.

Then Take control of the same tab and Reload (the page redraws at the phone's viewport): pinch at the target (at least 1.6x, no click), tap the zoomed target (the page logs exactly that cell), two-finger pan (no click), Fit chip, landscape (a landscape Viewport reaches the page, Exit and Hand back reachable), portrait, Hand back.

The UI dump keeps portrait bounds in landscape, so landscape checks look at unfiltered nodes. The desktop source shares the same code path; there is no fake desktop on the emulator rig, so desktop zoom is covered by the unit tests only.

## Bugs it caught (1.67.80, before release)

- Browser control gave the touch away when the second finger landed (its responder allowed termination), so a pinch never started. Full screen now refuses termination, as the desktop and watch responders already did.
- On Android the last finger's release still lists that finger in `touches`, so a pinch never settled (no Fit chip) and a watch double tap never counted. `zoomTouchList` drops lifted touches at an end and has none at a release.
