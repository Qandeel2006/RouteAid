# RouteAid change log

## 4 November 2026 - Location-aware hospital routing

- Added the RouteAid browser prototype: `index.html`, `styles.css`, and `app.js`.
- Added local OpenStreetMap XML road-network extracts for Abbottabad, Haripur, and Islamabad (Blue Area), with attribution and documented bounding boxes in `data/README.md`.
- Implemented A* shortest-distance routing over drivable OSM road segments, including one-way-road handling and a straight-line haversine heuristic.
- Added click-to-select incident and destination points, sample routes, distance, nodes-explored, and illustrative travel-time results.
- Added a location-aware route option. It asks the browser for the user's location, selects the nearest supported city extract (within 60 km), finds the nearest hospital mapped in that extract, and routes to it. Location is used only in the current browser session; it is not sent to a server or saved.
- Added hospital markers and hospital counts to each local road map.
- Added an app-screen sketch (`docs/app-sketch.svg`) and a standalone A* concept diagram (`docs/a-star-idea-map.svg`).
- Added `start-server.ps1` for serving the local app and `README.md` with run instructions, data provenance, and design notes.

## Verification

- JavaScript syntax checked with `node --check app.js`.
- Browser tested with the Abbottabad dataset: 16,577 routable road nodes loaded and the A* sample route returned 7.06 km after exploring 3,425 road nodes.

## 4 November 2026 - Professional presentation interface

- Redesigned RouteAid as a full-screen, responsive emergency-dispatch interface with a professional map-focused layout.
- Added polished route cards, city/network controls, map-style floating controls, live status, map legend, and local OSM attribution.
- Added a project download link in the interface and produced `RouteAid-HuggingFace-Ready.zip` for easy upload or sharing.
- Added a PWA manifest, app icon, and service worker so a deployed HTTPS version can be installed from a compatible browser and used with cached road data.

## 4 November 2026 - Hospital and pharmacy destination types

- Updated the visual design to follow the supplied RouteAid reference: purple healthcare branding, prominent facility selector, illustrated care header, and map-focused routing panel.
- Added selectable Hospital and Pharmacy destination modes.
- Added OSM pharmacy parsing, purple pharmacy markers, and red hospital markers.
- The location route now searches the nearest facility of the selected type.
- Documented the difference between the three-city static demo and the planned on-demand, per-city backend cache.

## 4 November 2026 - Actual-city Docker deployment

- Added a Hugging Face Docker Space backend (`server.py`, `Dockerfile`, and `requirements.txt`).
- The location workflow now reverse-geocodes the permitted browser coordinate to the visitor's actual city rather than selecting the closest bundled demo city.
- Added compact 2.5 km route-area downloads for roads, hospitals, and pharmacies; RouteAid does not download whole cities or preload every city.
- Added rounded-location, seven-day server cache entries to reuse nearby route-area data and reduce OSM requests.
- Kept bundled Abbottabad, Haripur, and Islamabad files as manual/offline fallback maps.
