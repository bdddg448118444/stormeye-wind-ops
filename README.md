# StormEye · Real-Time US Wind, Storm-Eye & Plume Tracker

A live, animated tactical map of US wind, Doppler radar, severe weather, air quality monitors, and 7-day Lagrangian aerosol plume dispersion. It is a **100% static web app** — no backend server, no database, **zero API keys**, and zero third-party trackers. Your browser talks directly to free public weather and environmental feeds so you can host it anywhere for **$0**.

> **Screening Disclaimer:** The plume tracker is a physics-based wind-driven screening model using public weather feeds and explicit source-term assumptions — not a regulatory dispersion model, live chemical sensor, or official health advisory.

## Live Demo & Screenshots

**[Launch StormEye Live on GitHub Pages →](https://bdddg448118444.github.io/stormeye-wind-ops/)**

### Live US Wind, Doppler Radar & Air Quality Monitors
![StormEye live US wind streamlines, NEXRAD radar, NWS detections, and EPA AirNow/Clarity AQ monitors](docs/screenshots/stormeye-overview.png)

### 7-Day Lagrangian Lead (`Pb`) Plume & Ground Fallout
![StormEye 7-day lead plume dispersion showing airborne fine fraction and cumulative ground fallout trail](docs/screenshots/stormeye-plume-pb.png)

### 5-Material (`All`) Overlay & Live Comparison Table
![StormEye 5-material overlay comparing Pb, DU, Metals, RDX/Soot, and Gas aloft vs. fallout](docs/screenshots/stormeye-plume-all.png)

## Features

- **Live Wind Streamlines.** Thousands of GPU/canvas particles flowing with GFS winds across 5 levels (`10m`, `80m`, `850 hPa`, `500 hPa`, `250 hPa`, hotkeys `1`–`5`) over a speed-color wash.
- **HD Doppler Radar.** Live IEM NEXRAD composite mosaic (2-min refresh) plus a 2-hour timestamped RainViewer loop when scrubbing into the past, switching to moving GFS rain/cloud cells in forecast hours.
- **Warnings & Outlooks.** Active NOAA/NWS warning polygons (with parsed radar storm motion) and the SPC Day 1 convective outlook.
- **Storm-Eye Lock & 24h Track.** Press **Identify** (`I`) or `Shift+Click` anywhere (or lock a detected NWS cell / GFS vorticity center) for a 7×7 high-res local wind grid, 24h RK2 forward track, uncertainty cone, and telemetry chart across 3 physics modes:
  - **Storm Steering** (`850–500 hPa`)
  - **Supercell** (Bunkers right-mover)
  - **Surface / Plume Drift** (`10m–80m`)
- **7-Day Particle-Size-Resolved Plume Model (`?plume=1`).** Full Lagrangian dispersion with:
  - **Source-term cloud rise:** Sandia/LLNL Church (1969) open-detonation `Blast` cap, Briggs `Fire` rise, fixed `Vent`, plus one-click `Blast | 150m | 500m | 1000m` cloud height presets.
  - **Boundary-layer & stability physics:** Dynamic day/night Pasquill–Gifford stability (`A`–`F`), reflective ground and mixing-lid boundaries, residual-layer decoupling above collapsed nocturnal inversions, `850 hPa` vertical motion, and `0–50 m` breathing-zone screening concentrations.
  - **Wet & snow scavenging:** Below-cloud rain scavenging (`a · P^0.75`) plus `2.5×` snowpack scavenging efficiency per mm of liquid water equivalent.
  - **Material / particulate filters (`Pb | DU | Metals | RDX/Soot | Gas | All`):** Compare confirmed lead (`Pb`) against hypothetical site-history screening profiles (`DU`, `Metals`, `RDX/Soot`, `Gas`), each with contrasting airborne-cloud vs. ground-fallout palettes — or click **`All`** (`pm=all`) to overlay all 5 simultaneously on a unified scale with a live side-by-side table.
- **Multi-Source Ground Truth & Verification:**
  - **Observation Anchors:** Samples timestamped RainViewer / live NEXRAD echoes and matching NWS air/hazmat alert onsets to nudge the anchored run within strict displacement budgets.
  - **Live Airport Surface Winds (IEM ASOS):** Compares live METARs within 180 km against GFS 10 m winds and applies an altitude- and time-tapered surface correction.
  - **3-Model Ensemble Check (On-Demand):** Compares US **GFS**, European **ECMWF IFS**, and Canadian **CMC GEM** centroid tracks flown at the plume's median altitude.
  - **Live Ground PM2.5 Monitors (`A` / `?aq=1`):** Plots live EPA AirNow monitors and Clarity sensors (2024 EPA AQI breakpoints) with a downwind vs. regional background spike check.
- **90-Day Local Archive & Offline Case Files.** Automatically freezes release-day wind cubes and live observations in browser `CacheStorage` for 90 days, with **Export Case / Import Case (`.json`)** for permanent offline replay.
- **Hardened & Zero-Tracker.** Strict Content Security Policy (`<meta>` CSP everywhere including GitHub Pages, plus full HTTP security headers on Cloudflare Pages / Vercel / Netlify / local loopback via `public/_headers`, `vercel.json`, and `scripts/serve-local.mjs`), self-hosted fonts (no Google Fonts/CDNs), `Referrer-Policy: no-referrer`, strict HTML escaping + color allowlists on popups, and automated pre-deploy OPSEC + 4-file CSP parity checks (`npm run deploy:prep`).

## Public Data Feeds (All Keyless, CORS-Open)

| Feed | Purpose |
| --- | --- |
| **Open-Meteo GFS / ECMWF / GEM** | 5-level winds, PBL depth, precip, snowfall, radiation, cloud cover, `850 hPa` vertical velocity |
| **MET Norway** | Keyless cold-cache / rate-limit backup wind forecast |
| **IEM NEXRAD & ASOS** | Live HD radar tiles + live airport METAR surface winds |
| **RainViewer** | 2-hour timestamped radar history loop |
| **USFS AirFire (EPA AirNow + Clarity)** | Live ground PM2.5 air quality monitors |
| **NOAA NWS & SPC** | Active weather/air alerts + Day 1 convective outlook |
| **CARTO Dark Matter** | Vector basemap (with built-in offline graticule fallback) |
| **Open-Meteo Geocoding** | Place and coordinate search |

## Architecture

Vite + React 19 + TypeScript + Tailwind v4 + MapLibre GL 6.

```text
  src/lib/         pure, unit-tested physics & data modules (wind, geodesy, O(1) grid
                   interpolation, vorticity, RK2 trajectories, Lagrangian plume dispersion,
                   snow scavenging, material profiles, ECMWF/GEM ensemble, ASOS bias,
                   EPA AirNow/Clarity AQ, 90-day archive + case file validation, URL state)
  src/api/         thin keyless fetchers with app-wide rate-limit gating & fail-soft fallbacks
  src/engine/      ParticleEngine canvas streamlines synced to MapLibre GL
  src/hooks/       feed refresh loops, timeline playback, radar echo & AQ hooks
  src/components/  MapView + tactical HUD (TopBar, LeftDeck, PlumePanel, RightDeck, Timeline)
  scripts/         hardened loopback local server & pre-deploy OPSEC/CSP/ZIP gate
```

## Run Locally

Requires **Node.js 22+**.

```bash
npm install           # install dependencies
npm run dev           # dev server at http://localhost:5173
npm test              # run unit test suite (vitest)
npm run build         # type-check + static production build into dist/
npm run deploy:prep   # tests + build + OPSEC/CSP audit + POSIX Cloudflare Pages ZIP
npm run local         # hardened loopback static server (http://127.0.0.1:8787)
```

On Windows, you can also double-click `StormEye.cmd` to build and launch the hardened loopback copy.

## Free Static Hosting ($0)

`npm run build` outputs a self-contained static `dist/` folder with `base: './'`, working on root domains and sub-paths alike:

- **GitHub Pages:** Included `.github/workflows/pages.yml` runs `npm test` + `npm run build` and deploys `dist/` automatically on push to `main`.
- **Cloudflare Pages:** Connect the repo (`npm run build` → `dist`), or run `npm run deploy:prep` and drag-and-drop `release/stormeye-cloudflare-pages.zip` into Direct Upload.
- **Vercel / Netlify:** `vercel.json`, `public/_headers`, and `public/_redirects` are included out of the box.
