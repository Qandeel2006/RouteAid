/*
  RouteAid - Interactive A* Hospital & Pharmacy Routing
  -----------------------------------------------------
  - Uses Web Mercator projection so OpenStreetMap street tiles align accurately.
  - Supports pan (mouse/touch drag), zoom (+/−, wheel, double-click, pinch),
    and smooth auto-zoom to fit any selected route.
  - Uses a binary MinHeap priority queue for fast A* search on real OSM graphs.
  - Auto-connects user location and dynamically downloads live city road areas
    via the FastAPI backend (/api/location-data), falling back directly to
    public Overpass API mirrors when hosted on a static server.
*/

const cities = {
  abbottabad: { name: "Abbottabad", file: "data/abbottabad-roads.osm", centre: [34.17, 73.245] },
  haripur: { name: "Haripur", file: "data/haripur-roads.osm", centre: [34.012, 72.93] },
  islamabad: { name: "Islamabad (Blue Area)", file: "data/islamabad-roads.osm", centre: [33.717, 73.055] }
};

const OVERPASS_MIRRORS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://overpass.private.coffee/api/interpreter"
];

const LIVE_OPTION_VALUE = "__live__";
const NEAREST_VALUE = "__nearest__";
const LIVE_RADIUS_METRES = 3500;
const LOCAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_ZOOM = 10;
const MAX_ZOOM = 18.5;

const ROAD_STYLES = {
  motorway: { rank: 6, color: "#f3aa4b", casing: "#d9822b", baseWidth: 4.0 },
  motorway_link: { rank: 5, color: "#f3aa4b", casing: "#d9822b", baseWidth: 2.6 },
  trunk: { rank: 6, color: "#f5b85d", casing: "#d98c2e", baseWidth: 3.6 },
  trunk_link: { rank: 5, color: "#f5b85d", casing: "#d98c2e", baseWidth: 2.4 },
  primary: { rank: 5, color: "#fbd47c", casing: "#d9b057", baseWidth: 3.2 },
  primary_link: { rank: 4, color: "#fbd47c", casing: "#d9b057", baseWidth: 2.2 },
  secondary: { rank: 4, color: "#fdf1a8", casing: "#cfc583", baseWidth: 2.6 },
  secondary_link: { rank: 3, color: "#fdf1a8", casing: "#cfc583", baseWidth: 1.9 },
  tertiary: { rank: 3, color: "#ffffff", casing: "#c9cfd6", baseWidth: 2.2 },
  tertiary_link: { rank: 2, color: "#ffffff", casing: "#c9cfd6", baseWidth: 1.7 },
  unclassified: { rank: 2, color: "#ffffff", casing: "#d3d8de", baseWidth: 1.5 },
  residential: { rank: 2, color: "#ffffff", casing: "#d5dae0", baseWidth: 1.4 },
  living_street: { rank: 1, color: "#f6f7f9", casing: "#d9dde3", baseWidth: 1.2 },
  service: { rank: 1, color: "#f2f4f7", casing: "#dce0e6", baseWidth: 1.0 }
};

const DRIVABLE_ROADS = new Set(Object.keys(ROAD_STYLES));
const $ = (id) => document.getElementById(id);
const canvas = $("road-map");
const ctx = canvas.getContext("2d");

// Graph & routing state
let graph = [];
let roadSegments = [];
let roadLabels = [];
let facilities = { hospital: [], pharmacy: [] };
let bounds = null;
let activeCityName = "Abbottabad";
let isLiveCityLoaded = false;

let userLocation = null; // { lat, lon, city }
let startNode = null;
let endNode = null;
let selectedFacility = null;
let selectedDestinationId = NEAREST_VALUE;
let selectedFacilityType = "hospital";
let startLabel = "Start";
let startSource = "center"; // "center" | "map" | "gps"
let currentRoute = null;
let rankedFacilities = [];

// Interactive UI state
let customTwoPointMode = false;
let twoPointStep = "start"; // "start" | "end"
let mapLayer = "street"; // "street" | "graph"
let showExploredNodes = false;
let hoveredFacility = null;
let locateInProgress = false;

// Camera state (Web Mercator)
let camera = { centerLat: 34.17, centerLon: 73.245, zoom: 13.5 };
let animFrameId = null;

// Tile cache (OSM raster tiles)
const tileCache = new Map();
const MAX_CACHED_TILES = 180;
let tilesLoadedCount = 0;

// Pointer / touch gesture tracking
const activePointers = new Map();
let dragState = null;
let pinchState = null;
let suppressClickUntil = 0;

// ----------------- Web Mercator projection helpers -----------------

function lonToWorldX(lon) {
  return (lon + 180) / 360;
}

function latToWorldY(lat) {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

function worldXToLon(wx) {
  return wx * 360 - 180;
}

function worldYToLat(wy) {
  const n = Math.PI - 2 * Math.PI * wy;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
}

function worldPixelSize(zoom) {
  return 256 * Math.pow(2, zoom);
}

function latLonToScreen(lat, lon) {
  const scale = worldPixelSize(camera.zoom);
  const cx = lonToWorldX(camera.centerLon) * scale;
  const cy = latToWorldY(camera.centerLat) * scale;
  const px = lonToWorldX(lon) * scale;
  const py = latToWorldY(lat) * scale;
  return [canvas.clientWidth / 2 + (px - cx), canvas.clientHeight / 2 + (py - cy)];
}

function screenToLatLon(sx, sy) {
  const scale = worldPixelSize(camera.zoom);
  const cx = lonToWorldX(camera.centerLon) * scale;
  const cy = latToWorldY(camera.centerLat) * scale;
  const wx = (cx + (sx - canvas.clientWidth / 2)) / scale;
  const wy = (cy + (sy - canvas.clientHeight / 2)) / scale;
  return { lat: worldYToLat(wy), lon: worldXToLon(wx) };
}

function clampZoom(z) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

function cancelAnimation() {
  if (animFrameId !== null) {
    cancelAnimationFrame(animFrameId);
    animFrameId = null;
  }
}

function animateCameraTo(targetLat, targetLon, targetZoom, durationMs = 450) {
  cancelAnimation();
  const clampedZoom = clampZoom(targetZoom);
  const startLat = camera.centerLat;
  const startLon = camera.centerLon;
  const startZoom = camera.zoom;

  if (durationMs <= 0) {
    camera = { centerLat: targetLat, centerLon: targetLon, zoom: clampedZoom };
    drawMap();
    return;
  }

  const startTime = performance.now();
  const tick = (now) => {
    const t = Math.min(1, (now - startTime) / durationMs);
    const ease = 1 - Math.pow(1 - t, 3); // smooth ease-out cubic
    camera.centerLat = startLat + (targetLat - startLat) * ease;
    camera.centerLon = startLon + (targetLon - startLon) * ease;
    camera.zoom = startZoom + (clampedZoom - startZoom) * ease;
    drawMap();
    if (t < 1) {
      animFrameId = requestAnimationFrame(tick);
    } else {
      animFrameId = null;
    }
  };
  animFrameId = requestAnimationFrame(tick);
}

function getSmartPadding() {
  const width = canvas.clientWidth || 800;
  const summaryEl = $("route-summary");
  const isDesktop = width >= 720;
  const isCollapsed = summaryEl?.classList.contains("is-collapsed");
  return {
    left: isDesktop && !isCollapsed ? 320 : 48,
    right: 76,
    top: isDesktop ? 82 : 120,
    bottom: 72
  };
}

function fitBounds(minLat, maxLat, minLon, maxLon, options = {}) {
  const { animate = true, maxZoom = 16.5, padOverride = null } = options;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;

  const pad = padOverride || getSmartPadding();
  const availW = Math.max(120, w - pad.left - pad.right);
  const availH = Math.max(120, h - pad.top - pad.bottom);

  const wx1 = lonToWorldX(minLon);
  const wx2 = lonToWorldX(maxLon);
  const wy1 = latToWorldY(maxLat);
  const wy2 = latToWorldY(minLat);

  const dx = Math.max(wx2 - wx1, 0.00002);
  const dy = Math.max(wy2 - wy1, 0.00002);

  const zoomX = Math.log2(availW / (256 * dx));
  const zoomY = Math.log2(availH / (256 * dy));
  const targetZoom = clampZoom(Math.min(zoomX, zoomY, maxZoom));

  const scale = worldPixelSize(targetZoom);
  const midWx = (wx1 + wx2) / 2;
  const midWy = (wy1 + wy2) / 2;

  // Offset center so the subject lands inside the padded viewport area
  const offsetX = (pad.left - pad.right) / 2;
  const offsetY = (pad.top - pad.bottom) / 2;
  const targetLon = worldXToLon(midWx - offsetX / scale);
  const targetLat = worldYToLat(midWy - offsetY / scale);

  animateCameraTo(targetLat, targetLon, targetZoom, animate ? 480 : 0);
}

function fitRouteView(animate = true) {
  if (currentRoute?.path?.length) {
    let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
    currentRoute.path.forEach((n) => {
      if (n.lat < minLat) minLat = n.lat;
      if (n.lat > maxLat) maxLat = n.lat;
      if (n.lon < minLon) minLon = n.lon;
      if (n.lon > maxLon) maxLon = n.lon;
    });
    if (selectedFacility) {
      minLat = Math.min(minLat, selectedFacility.lat);
      maxLat = Math.max(maxLat, selectedFacility.lat);
      minLon = Math.min(minLon, selectedFacility.lon);
      maxLon = Math.max(maxLon, selectedFacility.lon);
    }
    fitBounds(minLat, maxLat, minLon, maxLon, { animate, maxZoom: 16.4 });
  } else if (bounds) {
    fitBounds(bounds.minLat, bounds.maxLat, bounds.minLon, bounds.maxLon, {
      animate,
      maxZoom: 14.8,
      padOverride: { left: 48, right: 64, top: 68, bottom: 56 }
    });
  }
}

function zoomBy(delta, anchorX = canvas.clientWidth / 2, anchorY = canvas.clientHeight / 2) {
  cancelAnimation();
  const nextZoom = clampZoom(camera.zoom + delta);
  if (Math.abs(nextZoom - camera.zoom) < 0.001) return;

  const before = screenToLatLon(anchorX, anchorY);
  camera.zoom = nextZoom;
  const afterScale = worldPixelSize(camera.zoom);
  const beforeWx = lonToWorldX(before.lon) * afterScale;
  const beforeWy = latToWorldY(before.lat) * afterScale;

  camera.centerLon = worldXToLon((beforeWx - (anchorX - canvas.clientWidth / 2)) / afterScale);
  camera.centerLat = worldYToLat((beforeWy - (anchorY - canvas.clientHeight / 2)) / afterScale);
  drawMap();
}

// ----------------- Distance & Heap A* -----------------

function haversine(pointA, pointB) {
  const earthRadius = 6371000;
  const deltaLat = ((pointB.lat - pointA.lat) * Math.PI) / 180;
  const deltaLon = ((pointB.lon - pointA.lon) * Math.PI) / 180;
  const value =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos((pointA.lat * Math.PI) / 180) *
      Math.cos((pointB.lat * Math.PI) / 180) *
      Math.sin(deltaLon / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(Math.min(1, value)));
}

// Routing is done in Python (astar.py). This only asks the server for the result.
function findAStarRoute(start, goal) {
  if (!start || !goal) return null;
  const map = isLiveCityLoaded
    ? `lat=${userLocation.lat}&lon=${userLocation.lon}`
    : `city=${$("city-select").value}`;
  const request = new XMLHttpRequest();
  request.open("GET", `/api/route?${map}&start=${start.id}&goal=${goal.id}`, false);
  try {
    request.send();
  } catch {
    return null;
  }
  if (request.status !== 200) return null;
  const data = JSON.parse(request.responseText);
  if (!data.path) return null;
  const byId = new Map(graph.map((node) => [node.id, node]));
  const toNodes = (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
  return {
    path: toNodes(data.path),
    distance: data.distance,
    explored: data.explored,
    exploredNodes: toNodes(data.explored_ids)
  };
}

function findNearestRoadNode(lat, lon) {
  let closestNode = null;
  let smallestDist = Infinity;
  const target = { lat, lon };
  for (let i = 0; i < graph.length; i += 1) {
    const node = graph[i];
    const dLat = node.lat - target.lat;
    const dLon = node.lon - target.lon;
    const approx = dLat * dLat + dLon * dLon;
    if (approx < smallestDist) {
      smallestDist = approx;
      closestNode = node;
    }
  }
  return closestNode;
}

// ----------------- OSM XML parser (roads + node/way facilities) -----------------

function parseTags(element) {
  const tags = {};
  const tagEls = element.getElementsByTagName("tag");
  for (let i = 0; i < tagEls.length; i += 1) {
    tags[tagEls[i].getAttribute("k")] = tagEls[i].getAttribute("v");
  }
  return tags;
}

function classifyFacility(tags) {
  if (tags.amenity === "hospital" || tags.healthcare === "hospital") return "hospital";
  if (tags.amenity === "pharmacy" || tags.healthcare === "pharmacy") return "pharmacy";
  return null;
}

function deduplicateFacilities(list) {
  const kept = [];
  list.forEach((item) => {
    const normName = (item.name || "").trim().toLowerCase();
    const isDup = kept.some((existing) => {
      const dist = haversine(existing, item);
      if (normName && normName === (existing.name || "").trim().toLowerCase() && dist < 140) return true;
      if (!item.hasRealName && dist < 45) return true;
      return false;
    });
    if (!isDup) kept.push(item);
  });
  return kept;
}

function parseRoadNetwork(xmlText) {
  const xml = new DOMParser().parseFromString(xmlText, "application/xml");
  if (xml.querySelector("parsererror")) {
    throw new Error("Invalid OpenStreetMap XML data.");
  }

  const nodes = new Map();
  const rawFacilities = { hospital: [], pharmacy: [] };

  const nodeEls = xml.getElementsByTagName("node");
  for (let i = 0; i < nodeEls.length; i += 1) {
    const el = nodeEls[i];
    const id = el.getAttribute("id");
    const lat = Number(el.getAttribute("lat"));
    const lon = Number(el.getAttribute("lon"));
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const node = { id, lat, lon, edges: [] };
    nodes.set(id, node);

    if (el.getElementsByTagName("tag").length > 0) {
      const tags = parseTags(el);
      const type = classifyFacility(tags);
      if (type) {
        const name = tags.name || tags["name:en"] || "";
        rawFacilities[type].push({
          id: `n-${id}`,
          lat,
          lon,
          type,
          name: name || (type === "hospital" ? "Hospital (unnamed)" : "Pharmacy (unnamed)"),
          hasRealName: Boolean(name),
          phone: tags.phone || tags["contact:phone"] || "",
          emergency: tags.emergency === "yes"
        });
      }
    }
  }

  const segments = [];
  const labelCandidates = new Map(); // street name -> longest segment for label placement
  const wayEls = xml.getElementsByTagName("way");

  for (let i = 0; i < wayEls.length; i += 1) {
    const way = wayEls[i];
    const tags = parseTags(way);
    const ndEls = way.getElementsByTagName("nd");
    const roadType = tags.highway;

    // 1. Building/campus-based hospitals and pharmacies (very common in OSM!)
    const facType = classifyFacility(tags);
    if (facType) {
      let lat = NaN;
      let lon = NaN;
      const centerEl = way.getElementsByTagName("center")[0];
      if (centerEl) {
        lat = Number(centerEl.getAttribute("lat"));
        lon = Number(centerEl.getAttribute("lon"));
      } else {
        let sumLat = 0, sumLon = 0, count = 0;
        for (let j = 0; j < ndEls.length; j += 1) {
          const refNode = nodes.get(ndEls[j].getAttribute("ref"));
          if (refNode) {
            sumLat += refNode.lat;
            sumLon += refNode.lon;
            count += 1;
          }
        }
        if (count > 0) {
          lat = sumLat / count;
          lon = sumLon / count;
        }
      }
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        const name = tags.name || tags["name:en"] || "";
        rawFacilities[facType].push({
          id: `w-${way.getAttribute("id")}`,
          lat,
          lon,
          type: facType,
          name: name || (facType === "hospital" ? "Hospital (unnamed)" : "Pharmacy (unnamed)"),
          hasRealName: Boolean(name),
          phone: tags.phone || tags["contact:phone"] || "",
          emergency: tags.emergency === "yes"
        });
      }
    }

    // 2. Drivable roads
    if (!roadType || !DRIVABLE_ROADS.has(roadType)) continue;
    const style = ROAD_STYLES[roadType];
    const onewayVal = tags.oneway;
    const isForwardOnly = onewayVal === "yes" || onewayVal === "1" || onewayVal === "true";
    const isReverseOnly = onewayVal === "-1";
    const roadName = tags.name || "";

    const refs = [];
    for (let j = 0; j < ndEls.length; j += 1) {
      const ref = ndEls[j].getAttribute("ref");
      const n = nodes.get(ref);
      if (n) refs.push(n);
    }
    if (refs.length < 2) continue;

    for (let j = 1; j < refs.length; j += 1) {
      const from = refs[j - 1];
      const to = refs[j];
      if (from.id === to.id) continue;
      const dist = haversine(from, to);
      if (!isReverseOnly) from.edges.push({ to, cost: dist });
      if (!isForwardOnly) to.edges.push({ to: from, cost: dist });
      segments.push({ a: from, b: to, type: roadType, rank: style.rank });
    }

    // Save one good label placement per named major/medium road
    if (roadName && style.rank >= 2 && refs.length >= 2) {
      let totalLen = 0;
      for (let j = 1; j < refs.length; j += 1) totalLen += haversine(refs[j - 1], refs[j]);
      const existing = labelCandidates.get(roadName);
      if (!existing || totalLen > existing.len) {
        const mid = Math.floor(refs.length / 2);
        const p1 = refs[Math.max(0, mid - 1)];
        const p2 = refs[Math.min(refs.length - 1, mid)];
        labelCandidates.set(roadName, {
          name: roadName,
          lat: (p1.lat + p2.lat) / 2,
          lon: (p1.lon + p2.lon) / 2,
          rank: style.rank,
          len: totalLen
        });
      }
    }
  }

  const usableNodes = [];
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  nodes.forEach((node) => {
    if (node.edges.length > 0) {
      usableNodes.push(node);
      if (node.lat < minLat) minLat = node.lat;
      if (node.lat > maxLat) maxLat = node.lat;
      if (node.lon < minLon) minLon = node.lon;
      if (node.lon > maxLon) maxLon = node.lon;
    }
  });

  if (!usableNodes.length) {
    throw new Error("No drivable roads found in this map extract.");
  }

  // Sort segments by importance so major roads always paint on top of minor roads
  segments.sort((x, y) => x.rank - y.rank);

  bounds = { minLat, maxLat, minLon, maxLon };
  roadSegments = segments;
  roadLabels = [...labelCandidates.values()].filter((l) => l.len >= 90);
  facilities = {
    hospital: deduplicateFacilities(rawFacilities.hospital),
    pharmacy: deduplicateFacilities(rawFacilities.pharmacy)
  };
  return usableNodes;
}

// ----------------- Tile Basemap Renderer -----------------

function getOsmTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached) {
    // refresh LRU order
    tileCache.delete(key);
    tileCache.set(key, cached);
    return cached;
  }

  const entry = { img: new Image(), loaded: false, failed: false };
  entry.img.onload = () => {
    entry.loaded = true;
    tilesLoadedCount += 1;
    drawMap();
  };
  entry.img.onerror = () => {
    entry.failed = true;
  };
  entry.img.src = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;

  tileCache.set(key, entry);
  if (tileCache.size > MAX_CACHED_TILES) {
    const oldestKey = tileCache.keys().next().value;
    tileCache.delete(oldestKey);
  }
  return entry;
}

function drawTileLayer(w, h) {
  const z = Math.max(MIN_ZOOM, Math.min(18, Math.round(camera.zoom)));
  const n = Math.pow(2, z);
  const scale = worldPixelSize(camera.zoom);
  const tilePx = (scale / n);

  const cx = lonToWorldX(camera.centerLon) * scale;
  const cy = latToWorldY(camera.centerLat) * scale;
  const topLeftX = cx - w / 2;
  const topLeftY = cy - h / 2;

  const minTx = Math.floor(topLeftX / tilePx);
  const maxTx = Math.floor((topLeftX + w) / tilePx);
  const minTy = Math.max(0, Math.floor(topLeftY / tilePx));
  const maxTy = Math.min(n - 1, Math.floor((topLeftY + h) / tilePx));

  let drawnAny = false;
  for (let tx = minTx; tx <= maxTx; tx += 1) {
    const wrappedX = ((tx % n) + n) % n;
    for (let ty = minTy; ty <= maxTy; ty += 1) {
      const dx = Math.floor(tx * tilePx - topLeftX);
      const dy = Math.floor(ty * tilePx - topLeftY);
      const size = Math.ceil(tilePx) + 1;
      const tile = getOsmTile(z, wrappedX, ty);
      if (tile.loaded) {
        ctx.drawImage(tile.img, dx, dy, size, size);
        drawnAny = true;
      } else {
        // Check parent tile so zooming stays crisp while child tile loads
        const pz = z - 1;
        if (pz >= MIN_ZOOM) {
          const px = wrappedX >> 1;
          const py = ty >> 1;
          const parent = tileCache.get(`${pz}/${px}/${py}`);
          if (parent?.loaded) {
            const sx = (wrappedX % 2) * 128;
            const sy = (ty % 2) * 128;
            ctx.drawImage(parent.img, sx, sy, 128, 128, dx, dy, size, size);
            drawnAny = true;
          }
        }
      }
    }
  }
  return drawnAny;
}

// ----------------- Vector Road Renderer -----------------

function drawVectorRoads(w, h, subtleOverlay = false) {
  const zoomScale = Math.max(0.55, Math.min(2.6, Math.pow(1.28, camera.zoom - 13.5)));
  const minRank = camera.zoom < 12.2 ? 3 : camera.zoom < 13.2 ? 2 : 1;

  // Group segments by road type so we do far fewer stroke() calls (butter-smooth pan/zoom!)
  const grouped = new Map();
  for (let i = 0; i < roadSegments.length; i += 1) {
    const seg = roadSegments[i];
    if (seg.rank < minRank) continue;
    const [x1, y1] = latLonToScreen(seg.a.lat, seg.a.lon);
    const [x2, y2] = latLonToScreen(seg.b.lat, seg.b.lon);
    if ((x1 < -30 && x2 < -30) || (x1 > w + 30 && x2 > w + 30) || (y1 < -30 && y2 < -30) || (y1 > h + 30 && y2 > h + 30)) {
      continue;
    }
    let arr = grouped.get(seg.type);
    if (!arr) {
      arr = [];
      grouped.set(seg.type, arr);
    }
    arr.push(x1, y1, x2, y2);
  }

  const orderedTypes = Object.keys(ROAD_STYLES).sort((a, b) => ROAD_STYLES[a].rank - ROAD_STYLES[b].rank);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (subtleOverlay) {
    ctx.save();
    ctx.globalAlpha = 0.22;
    orderedTypes.forEach((type) => {
      const coords = grouped.get(type);
      if (!coords || ROAD_STYLES[type].rank < 2) return;
      ctx.beginPath();
      for (let i = 0; i < coords.length; i += 4) {
        ctx.moveTo(coords[i], coords[i + 1]);
        ctx.lineTo(coords[i + 2], coords[i + 3]);
      }
      ctx.strokeStyle = "#6737d8";
      ctx.lineWidth = Math.max(0.7, ROAD_STYLES[type].baseWidth * zoomScale * 0.45);
      ctx.stroke();
    });
    ctx.restore();
    return;
  }

  // Pass 1: road casings
  orderedTypes.forEach((type) => {
    const coords = grouped.get(type);
    if (!coords) return;
    const style = ROAD_STYLES[type];
    ctx.beginPath();
    for (let i = 0; i < coords.length; i += 4) {
      ctx.moveTo(coords[i], coords[i + 1]);
      ctx.lineTo(coords[i + 2], coords[i + 3]);
    }
    ctx.strokeStyle = style.casing;
    ctx.lineWidth = style.baseWidth * zoomScale + 1.4;
    ctx.stroke();
  });

  // Pass 2: road fills
  orderedTypes.forEach((type) => {
    const coords = grouped.get(type);
    if (!coords) return;
    const style = ROAD_STYLES[type];
    ctx.beginPath();
    for (let i = 0; i < coords.length; i += 4) {
      ctx.moveTo(coords[i], coords[i + 1]);
      ctx.lineTo(coords[i + 2], coords[i + 3]);
    }
    ctx.strokeStyle = style.color;
    ctx.lineWidth = Math.max(0.8, style.baseWidth * zoomScale);
    ctx.stroke();
  });

  // Pass 3: street labels when zoomed in
  if (camera.zoom >= 14.1) {
    const minLabelRank = camera.zoom >= 15.3 ? 2 : 3;
    const placed = [];
    ctx.font = "600 10.5px system-ui, -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    roadLabels.forEach((lbl) => {
      if (lbl.rank < minLabelRank) return;
      const [x, y] = latLonToScreen(lbl.lat, lbl.lon);
      if (x < 40 || x > w - 40 || y < 40 || y > h - 40) return;
      if (placed.some((p) => Math.hypot(p.x - x, p.y - y) < 88)) return;
      placed.push({ x, y });
      ctx.lineWidth = 3;
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.strokeText(lbl.name, x, y);
      ctx.fillStyle = "#4b5563";
      ctx.fillText(lbl.name, x, y);
    });
  }
}

function drawFacilityMarker(fac, isSelected, isHovered) {
  const [x, y] = latLonToScreen(fac.lat, fac.lon);
  if (x < -40 || x > canvas.clientWidth + 40 || y < -40 || y > canvas.clientHeight + 40) return;

  const isHospital = fac.type === "hospital";
  const isPreferredType = fac.type === selectedFacilityType;
  const radius = isSelected ? 12 : isHovered ? 10.5 : isPreferredType ? 8.5 : 6.2;

  ctx.save();
  ctx.globalAlpha = isSelected || isHovered || isPreferredType ? 1 : 0.72;

  // Soft shadow
  ctx.beginPath();
  ctx.arc(x, y + 1.5, radius + 1.5, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(23,17,77,0.22)";
  ctx.fill();

  if (isHospital) {
    // Rounded diamond/circle badge for hospitals
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? "#c9184a" : "#ed4c67";
    ctx.fill();
    ctx.lineWidth = isSelected ? 3 : 2;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    const arm = radius * 0.48;
    const thick = Math.max(2, radius * 0.25);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x - arm, y - thick / 2, arm * 2, thick);
    ctx.fillRect(x - thick / 2, y - arm, thick, arm * 2);
  } else {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = isSelected ? "#4c1d95" : "#7048d7";
    ctx.fill();
    ctx.lineWidth = isSelected ? 3 : 2;
    ctx.strokeStyle = "#ffffff";
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.font = `800 ${Math.round(radius * 1.15)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("P", x, y + 0.5);
  }

  // Name label when zoomed in, selected, or hovered
  const showLabel = isSelected || isHovered || (isPreferredType && camera.zoom >= 14.9 && fac.hasRealName);
  if (showLabel) {
    const label = fac.name.length > 26 ? `${fac.name.slice(0, 25)}…` : fac.name;
    ctx.font = `${isSelected ? "800" : "700"} 11px system-ui, -apple-system, sans-serif`;
    const metrics = ctx.measureText(label);
    const padX = 6;
    const boxW = metrics.width + padX * 2;
    const boxH = 18;
    const lx = x - boxW / 2;
    const ly = y - radius - boxH - 5;

    ctx.fillStyle = isSelected ? "#17114df0" : "rgba(255,255,255,0.93)";
    ctx.beginPath();
    ctx.roundRect(lx, ly, boxW, boxH, 5);
    ctx.fill();
    if (!isSelected) {
      ctx.strokeStyle = "#d8cff8";
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.fillStyle = isSelected ? "#ffffff" : "#17114d";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, x, ly + boxH / 2 + 0.5);
  }

  ctx.restore();
}

function drawPin(lat, lon, color, label) {
  const [x, y] = latLonToScreen(lat, lon);
  ctx.save();
  // Halo pulse ring
  ctx.beginPath();
  ctx.arc(x, y, 13, 0, Math.PI * 2);
  ctx.fillStyle = `${color}33`;
  ctx.fill();

  ctx.beginPath();
  ctx.arc(x, y, 7.5, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  if (label) {
    ctx.font = "800 11px system-ui, -apple-system, sans-serif";
    const textW = ctx.measureText(label).width;
    const bx = x + 12;
    const by = y - 11;
    ctx.fillStyle = "rgba(255,255,255,0.95)";
    ctx.beginPath();
    ctx.roundRect(bx, by, textW + 12, 20, 6);
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#17114d";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, bx + 6, by + 10.5);
  }
  ctx.restore();
}

function updateScaleBar() {
  const bar = $("scale-bar");
  if (!bar) return;
  const latRad = (camera.centerLat * Math.PI) / 180;
  const metresPerPx = (156543.03392 * Math.cos(latRad)) / Math.pow(2, camera.zoom);
  const targetPx = 68;
  const rawMetres = metresPerPx * targetPx;
  const niceSteps = [25, 50, 100, 200, 500, 1000, 2000, 5000, 10000];
  let chosen = niceSteps[0];
  for (let i = 0; i < niceSteps.length; i += 1) {
    if (niceSteps[i] <= rawMetres * 1.35) chosen = niceSteps[i];
  }
  const widthPx = Math.max(28, Math.min(110, Math.round(chosen / metresPerPx)));
  const span = bar.querySelector("span");
  const label = bar.querySelector("small");
  if (span) span.style.width = `${widthPx}px`;
  if (label) label.textContent = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
}

function drawMap() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h || !graph.length) return;

  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = mapLayer === "street" ? "#e8ecef" : "#edf3ec";
  ctx.fillRect(0, 0, w, h);

  let hasTiles = false;
  if (mapLayer === "street") {
    hasTiles = drawTileLayer(w, h);
  }

  // In Graph mode OR as fallback before tiles arrive, render crisp hierarchical vector roads
  if (mapLayer === "graph" || !hasTiles) {
    drawVectorRoads(w, h, false);
  } else if (camera.zoom >= 15.2) {
    // Very light purple graph alignment overlay when deeply zoomed into Street view
    drawVectorRoads(w, h, true);
  }

  // Optional A* explored nodes visualization
  if (showExploredNodes && currentRoute?.exploredNodes?.length) {
    ctx.save();
    ctx.fillStyle = "rgba(155, 87, 242, 0.38)";
    for (let i = 0; i < currentRoute.exploredNodes.length; i += 1) {
      const n = currentRoute.exploredNodes[i];
      const [nx, ny] = latLonToScreen(n.lat, n.lon);
      if (nx < -6 || nx > w + 6 || ny < -6 || ny > h + 6) continue;
      ctx.beginPath();
      ctx.arc(nx, ny, camera.zoom >= 15 ? 3 : 2.1, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  // Draw the A* route with crisp white casing + purple stroke
  if (currentRoute?.path?.length >= 2) {
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    currentRoute.path.forEach((node, idx) => {
      const [x, y] = latLonToScreen(node.lat, node.lon);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = "rgba(255,255,255,0.94)";
    ctx.lineWidth = 9.5;
    ctx.stroke();

    ctx.strokeStyle = "#6737d8";
    ctx.lineWidth = 5.5;
    ctx.stroke();
    ctx.restore();
  }

  // Draw pharmacies & hospitals (preferred type on top)
  const otherType = selectedFacilityType === "hospital" ? "pharmacy" : "hospital";
  [otherType, selectedFacilityType].forEach((type) => {
    facilities[type].forEach((fac) => {
      if (selectedFacility && fac.id === selectedFacility.id) return;
      drawFacilityMarker(fac, false, hoveredFacility?.id === fac.id);
    });
  });
  if (selectedFacility) {
    drawFacilityMarker(selectedFacility, true, hoveredFacility?.id === selectedFacility.id);
  }

  // Draw start and custom end pins
  if (startNode) {
    const startLat = startSource === "gps" && userLocation ? userLocation.lat : startNode.lat;
    const startLon = startSource === "gps" && userLocation ? userLocation.lon : startNode.lon;
    drawPin(startLat, startLon, "#0f9f7f", startLabel);
  }
  if (endNode && !selectedFacility) {
    drawPin(endNode.lat, endNode.lon, "#d63b5a", "Destination");
  }

  updateScaleBar();
}

function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  canvas.width = Math.round(rect.width * dpr);
  canvas.height = Math.round(rect.height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawMap();
}

// ----------------- Nearest Facilities, Best Option & Dropdown -----------------

function formatDistance(metres) {
  if (!Number.isFinite(metres)) return "—";
  if (metres < 1000) return `${Math.round(metres)} m`;
  return `${(metres / 1000).toFixed(2)} km`;
}

function estimateMinutes(metres) {
  return Math.max(1, Math.round((metres / 1000 / 35) * 60));
}

function getReferencePoint() {
  if (startSource === "gps" && userLocation) return { lat: userLocation.lat, lon: userLocation.lon, basis: "From your location" };
  if (startNode) return { lat: startNode.lat, lon: startNode.lon, basis: "From chosen start" };
  if (bounds) {
    return {
      lat: (bounds.minLat + bounds.maxLat) / 2,
      lon: (bounds.minLon + bounds.maxLon) / 2,
      basis: "From map center"
    };
  }
  return { lat: camera.centerLat, lon: camera.centerLon, basis: "From map center" };
}

function computeRankedFacilities(useAStarForTop = false) {
  const list = facilities[selectedFacilityType] || [];
  const ref = getReferencePoint();

  if (!list.length) {
    rankedFacilities = [];
    renderDestinationControls(ref.basis);
    return;
  }

  const byStraightLine = list
    .map((fac) => ({
      ...fac,
      straightDist: haversine(ref, fac),
      roadDist: null,
      route: null,
      isRoad: false
    }))
    .sort((a, b) => a.straightDist - b.straightDist);

  // Use true A* road distance for the top 6 closest candidates so Best Option is genuinely shortest by road!
  if (useAStarForTop && startNode) {
    const checkCount = byStraightLine.length;
    for (let i = 0; i < checkCount; i += 1) {
      const candidate = byStraightLine[i];
      const facNode = findNearestRoadNode(candidate.lat, candidate.lon);
      if (!facNode) continue;
      const res = findAStarRoute(startNode, facNode, i === 0);
      if (res) {
        candidate.roadDist = res.distance;
        candidate.roadNode = facNode;
        candidate.route = res;
        candidate.isRoad = true;
      }
    }
    byStraightLine.sort((a, b) => {
      const da = a.isRoad ? a.roadDist : a.straightDist * 10 + 100000;
      const db = b.isRoad ? b.roadDist : b.straightDist * 10 + 100000;
      return da - db;
    });
  }

  rankedFacilities = byStraightLine;
  renderDestinationControls(ref.basis);
}

function renderDestinationControls(basisLabel) {
  const typeCap = selectedFacilityType === "hospital" ? "Hospital" : "Pharmacy";
  const typePlural = selectedFacilityType === "hospital" ? "hospitals" : "pharmacies";

  // 1. Real destination <select> dropdown
  const select = $("destination-select");
  const prevVal = selectedDestinationId;
  select.innerHTML = "";

  const autoOpt = document.createElement("option");
  autoOpt.value = NEAREST_VALUE;
  autoOpt.textContent = rankedFacilities.length
    ? `Nearest ${typeCap} (Auto · ${rankedFacilities[0].name})`
    : `Nearest ${typeCap} (Automatic)`;
  select.appendChild(autoOpt);

  rankedFacilities.forEach((fac) => {
    const opt = document.createElement("option");
    opt.value = fac.id;
    const dist = fac.isRoad ? fac.roadDist : fac.straightDist;
    opt.textContent = `${fac.name} — ${formatDistance(dist)}`;
    select.appendChild(opt);
  });

  const stillExists = prevVal === NEAREST_VALUE || rankedFacilities.some((f) => f.id === prevVal);
  selectedDestinationId = stillExists ? prevVal : NEAREST_VALUE;
  select.value = selectedDestinationId;

  $("destination-hint").textContent = rankedFacilities.length
    ? `${rankedFacilities.length} ${typePlural} available — pick one to route directly.`
    : `No mapped ${typePlural} found in this area. Try switching tabs or clicking the map.`;

  // 2. Best option card
  $("best-basis").textContent = basisLabel;
  const thumb = $("best-thumb");
  thumb.textContent = selectedFacilityType === "hospital" ? "✚" : "P";
  thumb.classList.toggle("is-pharmacy", selectedFacilityType === "pharmacy");
  $("nearest-list-heading").textContent = `Nearby ${typePlural}`;
  $("nearest-list-count").textContent = rankedFacilities.length ? `Top ${Math.min(5, rankedFacilities.length)}` : "";

  const listEl = $("nearest-list");
  listEl.innerHTML = "";

  if (!rankedFacilities.length) {
    delete $("best-option-card").dataset.facilityId;
    $("best-option-card").classList.remove("is-selected");
    $("best-facility-name").textContent = `No mapped ${selectedFacilityType} found`;
    $("best-facility-meta").textContent = "Try switching destination type";
    $("best-facility-detail").textContent = "You can still click any point on the map.";
    const empty = document.createElement("li");
    empty.className = "nearest-empty";
    empty.textContent = `No ${typePlural} mapped in this extract.`;
    listEl.appendChild(empty);
    return;
  }

  // Highlight active facility or top ranked #1
  const best = rankedFacilities[0];
  const displayed = (selectedFacility && rankedFacilities.find((f) => f.id === selectedFacility.id)) || best;
  const distVal = displayed.isRoad ? displayed.roadDist : displayed.straightDist;
  const mins = estimateMinutes(distVal);
  const isBest = displayed.id === best.id;

  $("best-facility-name").textContent = displayed.name;
  $("best-facility-meta").textContent = isBest
    ? displayed.isRoad ? "★ Shortest A* road route" : `★ Nearest ${selectedFacilityType} (straight-line)`
    : `Selected ${selectedFacilityType} · OpenStreetMap`;
  $("best-facility-detail").textContent = displayed.isRoad
    ? `${formatDistance(distVal)} by road · ~${mins} min`
    : `${formatDistance(distVal)} away · click to route`;
  $("best-option-card").classList.toggle("is-selected", Boolean(selectedFacility && displayed.id === selectedFacility.id));
  $("best-option-card").dataset.facilityId = displayed.id;

  // 3. Clickable ranked list (top 5 nearest)
  rankedFacilities.slice(0, 5).forEach((fac, idx) => {
    const li = document.createElement("li");
    li.className = "nearest-item";
    const btn = document.createElement("button");
    btn.type = "button";
    if (selectedFacility?.id === fac.id) btn.classList.add("is-active");
    const d = fac.isRoad ? fac.roadDist : fac.straightDist;
    const sub = fac.isRoad ? `~${estimateMinutes(d)} min by road` : "Tap to calculate route";
    btn.innerHTML = `
      <span class="nearest-rank">${idx + 1}</span>
      <span style="min-width:0">
        <span class="nearest-name" style="display:block">${escapeHtml(fac.name)}</span>
        <span class="nearest-sub">${sub}</span>
      </span>
      <span class="nearest-dist">${formatDistance(d)}</span>
    `;
    btn.addEventListener("click", () => routeToFacility(fac.id));
    li.appendChild(btn);
    listEl.appendChild(li);
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

// ----------------- Routing Actions -----------------

function ensureStartNode() {
  if (startNode) return true;
  if (userLocation && isLocationInsideBounds(userLocation.lat, userLocation.lon)) {
    startNode = findNearestRoadNode(userLocation.lat, userLocation.lon);
    startSource = "gps";
    startLabel = "You";
    return Boolean(startNode);
  }
  if (bounds) {
    startNode = findNearestRoadNode((bounds.minLat + bounds.maxLat) / 2, (bounds.minLon + bounds.maxLon) / 2);
    startSource = "center";
    startLabel = "Start";
    return Boolean(startNode);
  }
  return false;
}

function isLocationInsideBounds(lat, lon, padDeg = 0.03) {
  if (!bounds) return false;
  return (
    lat >= bounds.minLat - padDeg &&
    lat <= bounds.maxLat + padDeg &&
    lon >= bounds.minLon - padDeg &&
    lon <= bounds.maxLon + padDeg
  );
}

function displayRoute(res, destName, noteText) {
  currentRoute = res;
  if (!res) {
    $("route-title").textContent = "No road route found";
    $("distance").textContent = "—";
    $("explored").textContent = "—";
    $("travel-time").textContent = "—";
    $("route-note").textContent = "These two points appear to be on disconnected road segments. Pick a closer road point.";
    drawMap();
    return;
  }

  const mins = estimateMinutes(res.distance);
  $("route-title").textContent = destName ? `To ${destName}` : "Custom A* route";
  $("distance").textContent = formatDistance(res.distance);
  $("explored").textContent = res.explored.toLocaleString();
  $("travel-time").textContent = `${mins} min`;
  $("route-note").textContent =
    noteText || "Calculated with A* over OpenStreetMap roads. Estimate assumes a 35 km/h urban emergency average.";
  $("mode-text").textContent = customTwoPointMode
    ? "Two-point mode · click start"
    : "Click map to move start · drag to explore";

  // Automatically zoom in smoothly to show the full route!
  fitRouteView(true);
}

function routeToNearestFacility(shouldZoom = true) {
  if (!graph.length || !ensureStartNode()) return;
  computeRankedFacilities(true);

  if (!rankedFacilities.length) {
    selectedFacility = null;
    endNode = null;
    currentRoute = null;
    $("route-title").textContent = `No ${selectedFacilityType} found`;
    $("route-note").textContent = `No mapped ${selectedFacilityType}s in this area. Switch tabs or use two-point mode.`;
    drawMap();
    return;
  }

  const best = rankedFacilities.find((f) => f.isRoad) || rankedFacilities[0];
  selectedFacility = best;
  selectedDestinationId = NEAREST_VALUE;
  $("destination-select").value = NEAREST_VALUE;
  endNode = best.roadNode || findNearestRoadNode(best.lat, best.lon);

  const res = best.route || findAStarRoute(startNode, endNode, true);
  // Make sure explored nodes are captured for the winning route
  const fullRes = res && res.exploredNodes?.length ? res : findAStarRoute(startNode, endNode, true);
  currentRoute = fullRes;

  renderDestinationControls(getReferencePoint().basis);
  if (shouldZoom) {
    displayRoute(fullRes, best.name);
  } else {
    drawMap();
  }
}

function routeToFacility(facilityId) {
  if (!graph.length || !ensureStartNode()) return;
  const fac = facilities[selectedFacilityType].find((f) => f.id === facilityId);
  if (!fac) return;

  selectedFacility = fac;
  selectedDestinationId = fac.id;
  $("destination-select").value = fac.id;
  endNode = findNearestRoadNode(fac.lat, fac.lon);

  const res = findAStarRoute(startNode, endNode, true);
  if (res) {
    // refresh road distance info on ranked list
    const existing = rankedFacilities.find((r) => r.id === fac.id);
    if (existing) {
      existing.roadDist = res.distance;
      existing.isRoad = true;
      existing.roadNode = endNode;
      existing.route = res;
    }
  }
  renderDestinationControls(getReferencePoint().basis);
  displayRoute(res, fac.name);
}

function handleFindRouteClick() {
  if (!graph.length) return;
  if (selectedDestinationId && selectedDestinationId !== NEAREST_VALUE) {
    if (!startNode && !userLocation) {
      useCurrentLocation(false);
      return;
    }
    routeToFacility(selectedDestinationId);
  } else if (startNode) {
    routeToNearestFacility(true);
  } else {
    // Automatically connect current location so user doesn't have to pick a start point manually!
    useCurrentLocation(false);
  }
}

function resetRoute(keepLocation = false) {
  endNode = null;
  selectedFacility = null;
  selectedDestinationId = NEAREST_VALUE;
  currentRoute = null;
  twoPointStep = "start";

  if (!keepLocation) {
    startNode = null;
    startSource = "center";
    startLabel = "Start";
  }

  $("destination-select").value = NEAREST_VALUE;
  $("route-title").textContent = "Choose a start point";
  $("distance").textContent = "—";
  $("explored").textContent = "—";
  $("travel-time").textContent = "—";
  $("route-note").textContent = `Allow location access or click anywhere on the map to find the nearest ${selectedFacilityType} automatically.`;
  $("mode-text").textContent = customTwoPointMode ? "Click start point on map" : "Click map to set start · drag to pan";

  computeRankedFacilities(false);
  fitRouteView(true);
}

// ----------------- Data Loading (Local + Backend + Direct Overpass Fallback) -----------------

function updateHeaderStatus(text, tone = "ready") {
  $("header-status-text").textContent = text;
  const pill = $("header-status-pill");
  pill.classList.toggle("is-warn", tone === "warn");
  pill.classList.toggle("is-error", tone === "error");
}

function setCityDropdownToLive(cityName) {
  const select = $("city-select");
  let opt = select.querySelector(`option[value="${LIVE_OPTION_VALUE}"]`);
  if (!opt) {
    opt = document.createElement("option");
    opt.value = LIVE_OPTION_VALUE;
    select.insertBefore(opt, select.firstChild);
  }
  opt.textContent = `📍 ${cityName} (Live area)`;
  select.value = LIVE_OPTION_VALUE;
}

async function loadCity(cityKey = $("city-select").value) {
  if (cityKey === LIVE_OPTION_VALUE) return;
  const city = cities[cityKey];
  if (!city) return;

  isLiveCityLoaded = false;
  $("map-message").hidden = false;
  $("map-message").textContent = `Loading ${city.name} road network…`;
  $("data-status").textContent = "Loading local OSM extract…";

  try {
    let response = await fetch(city.file);
    if (!response.ok) {
      response = await fetch(city.file.split("/").pop());
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const xmlText = await response.text();
    graph = parseRoadNetwork(xmlText);
    activeCityName = city.name;
    $("active-city").textContent = `${city.name} road network`;
    $("data-status").textContent = `${graph.length.toLocaleString()} nodes · ${facilities.hospital.length} hospitals · ${facilities.pharmacy.length} pharmacies`;
    $("map-message").hidden = true;
    updateHeaderStatus("Road network ready", "ready");

    startNode = null;
    endNode = null;
    selectedFacility = null;
    currentRoute = null;
    startSource = "center";
    startLabel = "Start";
    resizeCanvas();
    fitRouteView(false);
    computeRankedFacilities(false);
  } catch (error) {
    const isFileProtocol = window.location.protocol === "file:";
    $("map-message").textContent = isFileProtocol
      ? "Opened as a local file (file://). Run `python -m http.server 8080` or `uvicorn server:app --port 7860` and open http://localhost:8080."
      : "Could not load road data. Make sure the local server is running.";
    $("data-status").textContent = "Road data unavailable";
    updateHeaderStatus("Data unavailable", "error");
    console.error(error);
  }
}

function liveCacheKey(lat, lon) {
  return `routeaid_live_v2_${lat.toFixed(2)}_${lon.toFixed(2)}`;
}

async function reverseGeocodeBrowser(lat, lon) {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&format=jsonv2&zoom=10`
    );
    if (!res.ok) return "Your current area";
    const data = await res.json();
    const addr = data.address || {};
    return addr.city || addr.town || addr.city_district || addr.municipality || addr.county || addr.state || "Your current area";
  } catch {
    return "Your current area";
  }
}

function overpassJsonToXmlString(elements) {
  const esc = (v) => String(v).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const uniqueNodes = new Map();
  elements.forEach((item) => {
    if (item.type === "node") {
      const prev = uniqueNodes.get(item.id);
      if (item.tags || !prev) uniqueNodes.set(item.id, item);
    }
  });

  const parts = ['<?xml version="1.0" encoding="UTF-8"?><osm version="0.6" generator="RouteAid-Browser">'];
  uniqueNodes.forEach((n) => {
    if (n.tags && Object.keys(n.tags).length) {
      parts.push(`<node id="${n.id}" lat="${n.lat}" lon="${n.lon}">`);
      Object.entries(n.tags).forEach(([k, v]) => parts.push(`<tag k="${esc(k)}" v="${esc(v)}"/>`));
      parts.push("</node>");
    } else {
      parts.push(`<node id="${n.id}" lat="${n.lat}" lon="${n.lon}"/>`);
    }
  });
  elements.forEach((item) => {
    if (item.type !== "way") return;
    parts.push(`<way id="${item.id}">`);
    (item.nodes || []).forEach((ref) => parts.push(`<nd ref="${ref}"/>`));
    Object.entries(item.tags || {}).forEach(([k, v]) => parts.push(`<tag k="${esc(k)}" v="${esc(v)}"/>`));
    if (item.center) parts.push(`<center lat="${item.center.lat}" lon="${item.center.lon}"/>`);
    parts.push("</way>");
  });
  parts.push("</osm>");
  return parts.join("");
}

async function fetchLiveOverpassFromBrowser(lat, lon) {
  const key = liveCacheKey(lat, lon);
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Date.now() - parsed.ts < LOCAL_CACHE_TTL_MS && parsed.xml) {
        return { xml: parsed.xml, city: parsed.city || "Your current area", cache: "cached" };
      }
    }
  } catch {
    // ignore storage errors
  }

  const query = `
    [out:json][timeout:40];
    (
      way(around:${LIVE_RADIUS_METRES},${lat},${lon})
        [highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"];
      node(around:${LIVE_RADIUS_METRES},${lat},${lon})[amenity~"^(hospital|pharmacy)$"];
      way(around:${LIVE_RADIUS_METRES},${lat},${lon})[amenity~"^(hospital|pharmacy)$"];
      node(around:${LIVE_RADIUS_METRES},${lat},${lon})[healthcare~"^(hospital|pharmacy)$"];
      way(around:${LIVE_RADIUS_METRES},${lat},${lon})[healthcare~"^(hospital|pharmacy)$"];
    );
    out body center;
    >;
    out skel qt;
  `;

  let lastErr = null;
  for (const mirror of OVERPASS_MIRRORS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35000);
      const res = await fetch(mirror, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8" },
        body: `data=${encodeURIComponent(query)}`,
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`Overpass HTTP ${res.status}`);
      const json = await res.json();
      if (!json.elements?.length) throw new Error("Empty Overpass response");
      const xml = overpassJsonToXmlString(json.elements);
      const city = await reverseGeocodeBrowser(lat, lon);
      try {
        localStorage.setItem(key, JSON.stringify({ ts: Date.now(), city, xml }));
      } catch {
        // localStorage quota exceeded on very dense city — safe to ignore
      }
      return { xml, city, cache: "live" };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("All Overpass mirrors failed.");
}

async function loadActualCityArea(lat, lon) {
  $("map-message").hidden = false;
  $("map-message").textContent = "Downloading live road map for your city…";
  $("data-status").textContent = "Detecting your city and fetching local roads…";
  updateHeaderStatus("Loading your city…", "warn");

  let xmlText = null;
  let city = "Your current area";
  let sourceLabel = "live";

  // 1. Try the fast FastAPI backend first (when running via server.py / Docker)
  try {
    const response = await fetch(`/api/location-data?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
    if (response.ok) {
      xmlText = await response.text();
      const encCity = response.headers.get("X-RouteAid-City");
      city = encCity ? decodeURIComponent(encCity) : city;
      sourceLabel = response.headers.get("X-RouteAid-Cache") === "hit" ? "cached" : "live";
    }
  } catch {
    // Static server / no backend — silently fall through to direct Overpass fetch
  }

  // 2. Fallback: fetch directly from Overpass API mirrors in the browser!
  if (!xmlText) {
    const browserData = await fetchLiveOverpassFromBrowser(lat, lon);
    xmlText = browserData.xml;
    city = browserData.city;
    sourceLabel = browserData.cache;
  }

  graph = parseRoadNetwork(xmlText);
  isLiveCityLoaded = true;
  activeCityName = city;
  setCityDropdownToLive(city);
  $("active-city").textContent = `${city} · live map`;
  $("data-status").textContent = `${city} · ${graph.length.toLocaleString()} nodes · ${facilities.hospital.length} hospitals · ${facilities.pharmacy.length} pharmacies (${sourceLabel})`;
  $("map-message").hidden = true;
  updateHeaderStatus(`Live: ${city}`, "ready");
  resizeCanvas();
  return city;
}

function findNearestBundledCity(lat, lon) {
  let bestKey = null;
  let bestDist = Infinity;
  Object.entries(cities).forEach(([key, city]) => {
    const d = haversine({ lat, lon }, { lat: city.centre[0], lon: city.centre[1] });
    if (d < bestDist) {
      bestDist = d;
      bestKey = key;
    }
  });
  return bestDist <= 60000 ? bestKey : null;
}

function setLocationButtonState(state, text) {
  const btn = $("location-route");
  btn.classList.toggle("is-connected", state === "connected");
  btn.classList.toggle("is-loading", state === "loading");
  $("location-label").textContent = text;
  $("location-icon").textContent = state === "connected" ? "●" : state === "loading" ? "◌" : "◎";
}

function useCurrentLocation(isAuto = false) {
  if (locateInProgress) return;
  if (!navigator.geolocation) {
    if (!isAuto) $("location-status").textContent = "This browser does not support location access.";
    return;
  }

  locateInProgress = true;
  setLocationButtonState("loading", "Finding your location…");
  $("location-status").textContent = "Requesting browser location to download your city map automatically…";

  navigator.geolocation.getCurrentPosition(
    async (position) => {
      const { latitude, longitude } = position.coords;
      userLocation = { lat: latitude, lon: longitude, city: null };

      try {
        const city = await loadActualCityArea(latitude, longitude);
        userLocation.city = city;
        setLocationButtonState("connected", `Connected · ${city}`);
        $("location-status").textContent = `Using your live GPS location in ${city}. Click to refresh.`;

        startNode = findNearestRoadNode(latitude, longitude);
        startSource = "gps";
        startLabel = "You";
        routeToNearestFacility(true);
      } catch (error) {
        console.error(error);
        $("map-message").hidden = true;
        const nearbyKey = findNearestBundledCity(latitude, longitude);
        if (nearbyKey) {
          $("city-select").value = nearbyKey;
          await loadCity(nearbyKey);
          userLocation.city = cities[nearbyKey].name;
          setLocationButtonState("connected", `Connected · ${cities[nearbyKey].name}`);
          $("location-status").textContent = `Live download unavailable — using bundled ${cities[nearbyKey].name} map.`;
          startNode = findNearestRoadNode(latitude, longitude);
          startSource = "gps";
          startLabel = "You";
          routeToNearestFacility(true);
        } else {
          setLocationButtonState("idle", "Use my current location");
          $("location-status").textContent = "Live download failed (check internet). You can still explore the bundled cities.";
          updateHeaderStatus("Offline demo mode", "warn");
        }
      } finally {
        locateInProgress = false;
      }
    },
    () => {
      locateInProgress = false;
      setLocationButtonState("idle", "Use my current location");
      $("location-status").textContent = isAuto
        ? "Location not shared — click anywhere on the map to choose a starting point."
        : "Location permission denied. Allow location in your browser or click the map.";
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 180000 }
  );
}

async function autoConnectLocationOnStart() {
  if (!navigator.geolocation) return;
  try {
    if (navigator.permissions?.query) {
      const status = await navigator.permissions.query({ name: "geolocation" });
      if (status.state === "denied") {
        $("location-status").textContent = "Location blocked in browser — click the map to choose a start point.";
        return;
      }
      // Auto-connect immediately when granted, or politely prompt once if not decided yet
      if (status.state === "granted" || status.state === "prompt") {
        useCurrentLocation(true);
        return;
      }
    }
  } catch {
    // browsers without Permissions API: politely try auto-locating once
    useCurrentLocation(true);
  }
}

// ----------------- Facility Tab & Mode Controls -----------------

function setFacilityType(type) {
  selectedFacilityType = type;
  const isHosp = type === "hospital";
  $("hospital-tab").classList.toggle("is-active", isHosp);
  $("pharmacy-tab").classList.toggle("is-active", !isHosp);
  $("hospital-tab").setAttribute("aria-selected", String(isHosp));
  $("pharmacy-tab").setAttribute("aria-selected", String(!isHosp));

  selectedDestinationId = NEAREST_VALUE;
  selectedFacility = null;
  currentRoute = null;
  endNode = null;

  // Keep user's connected location or chosen start point!
  if (startNode) {
    routeToNearestFacility(true);
  } else if (userLocation && isLocationInsideBounds(userLocation.lat, userLocation.lon)) {
    startNode = findNearestRoadNode(userLocation.lat, userLocation.lon);
    startSource = "gps";
    startLabel = "You";
    routeToNearestFacility(true);
  } else {
    computeRankedFacilities(false);
    drawMap();
  }
}

function setMapLayer(layer) {
  mapLayer = layer;
  $("layer-street").classList.toggle("is-active", layer === "street");
  $("layer-graph").classList.toggle("is-active", layer === "graph");
  drawMap();
}

function toggleTwoPointMode() {
  customTwoPointMode = !customTwoPointMode;
  twoPointStep = "start";
  const btn = $("custom-mode-btn");
  btn.classList.toggle("is-active", customTwoPointMode);
  btn.setAttribute("aria-pressed", String(customTwoPointMode));
  canvas.classList.toggle("is-crosshair", customTwoPointMode);
  $("mode-text").textContent = customTwoPointMode
    ? "Two-point mode · click start"
    : "Click map to set start · drag to pan";
}

// ----------------- Hit Testing & Canvas Gestures (Mouse + Touch) -----------------

function findFacilityAtScreen(sx, sy, hitRadius = 15) {
  const preferred = facilities[selectedFacilityType] || [];
  const other = facilities[selectedFacilityType === "hospital" ? "pharmacy" : "hospital"] || [];
  const all = [...preferred, ...other];
  let best = null;
  let bestDist = hitRadius;
  for (let i = 0; i < all.length; i += 1) {
    const f = all[i];
    const [fx, fy] = latLonToScreen(f.lat, f.lon);
    const d = Math.hypot(fx - sx, fy - sy);
    if (d <= bestDist) {
      bestDist = d;
      best = f;
    }
  }
  return best;
}

function handleMapClick(sx, sy) {
  if (!graph.length) return;

  // 1. Direct click on a hospital or pharmacy marker routes straight to it!
  const clickedFac = findFacilityAtScreen(sx, sy, 16);
  if (clickedFac && !customTwoPointMode) {
    if (clickedFac.type !== selectedFacilityType) {
      selectedFacilityType = clickedFac.type;
      const isHosp = clickedFac.type === "hospital";
      $("hospital-tab").classList.toggle("is-active", isHosp);
      $("pharmacy-tab").classList.toggle("is-active", !isHosp);
      $("hospital-tab").setAttribute("aria-selected", String(isHosp));
      $("pharmacy-tab").setAttribute("aria-selected", String(!isHosp));
    }
    ensureStartNode();
    routeToFacility(clickedFac.id);
    return;
  }

  const { lat, lon } = screenToLatLon(sx, sy);
  const snapped = findNearestRoadNode(lat, lon);
  if (!snapped) return;

  if (customTwoPointMode) {
    if (twoPointStep === "start") {
      startNode = snapped;
      startSource = "map";
      startLabel = "Start";
      endNode = null;
      selectedFacility = null;
      currentRoute = null;
      twoPointStep = "end";
      $("mode-text").textContent = "Two-point mode · click destination";
      $("route-note").textContent = "Now click any second location on the map to route to it.";
      computeRankedFacilities(false);
      drawMap();
    } else {
      endNode = snapped;
      selectedFacility = null;
      twoPointStep = "start";
      const res = findAStarRoute(startNode, endNode, true);
      displayRoute(res, null, "Custom point-to-point A* shortest road path.");
    }
    return;
  }

  // Default smart mode: clicking a start point IMMEDIATELY updates Best Option + routes to nearest!
  startNode = snapped;
  startSource = "map";
  startLabel = "Start";
  if (selectedDestinationId && selectedDestinationId !== NEAREST_VALUE) {
    routeToFacility(selectedDestinationId);
  } else {
    routeToNearestFacility(true);
  }
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 && e.pointerType === "mouse") return;
  cancelAnimation();
  canvas.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size === 1) {
    dragState = {
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false
    };
    pinchState = null;
  } else if (activePointers.size === 2) {
    const pts = [...activePointers.values()];
    const rect = canvas.getBoundingClientRect();
    const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
    const midY = (pts[0].y + pts[1].y) / 2 - rect.top;
    pinchState = {
      startDist: Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y)),
      startZoom: camera.zoom,
      lastMidX: midX,
      lastMidY: midY
    };
    dragState = null;
  }
});

canvas.addEventListener("pointermove", (e) => {
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;

  if (activePointers.has(e.pointerId)) {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  // Two-finger pinch zoom & pan on touchscreens
  if (activePointers.size === 2 && pinchState) {
    const pts = [...activePointers.values()];
    const dist = Math.max(10, Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y));
    const midX = (pts[0].x + pts[1].x) / 2 - rect.left;
    const midY = (pts[0].y + pts[1].y) / 2 - rect.top;

    // Pan by midpoint delta
    const scale = worldPixelSize(camera.zoom);
    const dx = midX - pinchState.lastMidX;
    const dy = midY - pinchState.lastMidY;
    camera.centerLon = worldXToLon(lonToWorldX(camera.centerLon) - dx / scale);
    camera.centerLat = worldYToLat(latToWorldY(camera.centerLat) - dy / scale);

    // Zoom anchored at midpoint
    const targetZoom = clampZoom(pinchState.startZoom + Math.log2(dist / pinchState.startDist));
    const anchor = screenToLatLon(midX, midY);
    camera.zoom = targetZoom;
    const newScale = worldPixelSize(camera.zoom);
    camera.centerLon = worldXToLon((lonToWorldX(anchor.lon) * newScale - (midX - canvas.clientWidth / 2)) / newScale);
    camera.centerLat = worldYToLat((latToWorldY(anchor.lat) * newScale - (midY - canvas.clientHeight / 2)) / newScale);

    pinchState.lastMidX = midX;
    pinchState.lastMidY = midY;
    suppressClickUntil = performance.now() + 300;
    drawMap();
    return;
  }

  // Single-finger / mouse drag pan
  if (dragState) {
    const totalMove = Math.hypot(e.clientX - dragState.startX, e.clientY - dragState.startY);
    if (totalMove > 5) {
      dragState.moved = true;
      canvas.style.cursor = "";
      canvas.classList.add("is-dragging");
      $("map-tooltip").hidden = true;
    }
    if (dragState.moved) {
      const dx = e.clientX - dragState.lastX;
      const dy = e.clientY - dragState.lastY;
      const scale = worldPixelSize(camera.zoom);
      camera.centerLon = worldXToLon(lonToWorldX(camera.centerLon) - dx / scale);
      camera.centerLat = worldYToLat(latToWorldY(camera.centerLat) - dy / scale);
      dragState.lastX = e.clientX;
      dragState.lastY = e.clientY;
      drawMap();
    }
    return;
  }

  // Desktop hover tooltip on facilities
  if (e.pointerType === "mouse" && graph.length) {
    const fac = findFacilityAtScreen(sx, sy, 14);
    if (fac?.id !== hoveredFacility?.id) {
      hoveredFacility = fac;
      drawMap();
    }
    const tip = $("map-tooltip");
    if (fac) {
      const [fx, fy] = latLonToScreen(fac.lat, fac.lon);
      tip.textContent = fac.name;
      tip.style.left = `${fx}px`;
      tip.style.top = `${fy - 10}px`;
      tip.hidden = false;
      canvas.style.cursor = "pointer";
    } else {
      tip.hidden = true;
      canvas.style.cursor = customTwoPointMode ? "crosshair" : "grab";
    }
  }
});

function endPointer(e) {
  const wasDragging = dragState?.moved;
  const rect = canvas.getBoundingClientRect();
  const isTap = activePointers.size === 1 && dragState && !wasDragging && performance.now() > suppressClickUntil;

  activePointers.delete(e.pointerId);
  if (activePointers.size < 2) pinchState = null;
  if (activePointers.size === 0) {
    dragState = null;
    canvas.classList.remove("is-dragging");
  }
  if (wasDragging) suppressClickUntil = performance.now() + 80;
  if (isTap) {
    handleMapClick(e.clientX - rect.left, e.clientY - rect.top);
  }
}

canvas.addEventListener("pointerup", endPointer);
canvas.addEventListener("pointercancel", endPointer);
canvas.addEventListener("pointerleave", () => {
  $("map-tooltip").hidden = true;
  canvas.style.cursor = "";
  if (hoveredFacility) {
    hoveredFacility = null;
    drawMap();
  }
});

canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const delta = e.deltaY < 0 ? 0.55 : -0.55;
    zoomBy(delta, e.clientX - rect.left, e.clientY - rect.top);
  },
  { passive: false }
);

canvas.addEventListener("dblclick", (e) => {
  const rect = canvas.getBoundingClientRect();
  zoomBy(1.1, e.clientX - rect.left, e.clientY - rect.top);
});

// ----------------- Wire Up UI Controls -----------------

$("zoom-in").addEventListener("click", () => zoomBy(0.9));
$("zoom-out").addEventListener("click", () => zoomBy(-0.9));
$("zoom-fit").addEventListener("click", () => fitRouteView(true));

$("layer-street").addEventListener("click", () => setMapLayer("street"));
$("layer-graph").addEventListener("click", () => setMapLayer("graph"));
$("toggle-explored").addEventListener("click", () => {
  showExploredNodes = !showExploredNodes;
  $("toggle-explored").classList.toggle("is-active", showExploredNodes);
  drawMap();
});

$("summary-toggle").addEventListener("click", () => {
  const card = $("route-summary");
  const collapsed = card.classList.toggle("is-collapsed");
  $("summary-toggle").textContent = collapsed ? "+" : "−";
  $("summary-toggle").setAttribute("aria-label", collapsed ? "Expand route panel" : "Collapse route panel");
});

$("custom-mode-btn").addEventListener("click", toggleTwoPointMode);

$("city-select").addEventListener("change", (e) => {
  if (e.target.value === LIVE_OPTION_VALUE && userLocation) {
    loadActualCityArea(userLocation.lat, userLocation.lon).then(() => {
      startNode = findNearestRoadNode(userLocation.lat, userLocation.lon);
      startSource = "gps";
      startLabel = "You";
      routeToNearestFacility(true);
    });
  } else {
    loadCity(e.target.value);
  }
});

$("destination-select").addEventListener("change", (e) => {
  const val = e.target.value;
  selectedDestinationId = val;
  if (!graph.length) return;
  if (val === NEAREST_VALUE) {
    if (startNode || userLocation) routeToNearestFacility(true);
  } else {
    if (startNode || userLocation) {
      routeToFacility(val);
    } else {
      ensureStartNode();
      routeToFacility(val);
    }
  }
});

$("best-option-card").addEventListener("click", () => {
  const facId = $("best-option-card").dataset.facilityId;
  if (facId) routeToFacility(facId);
});

$("find-route").addEventListener("click", handleFindRouteClick);
$("clear-route").addEventListener("click", () => resetRoute(false));
$("map-clear").addEventListener("click", () => resetRoute(false));
$("location-route").addEventListener("click", () => useCurrentLocation(false));
$("map-location").addEventListener("click", () => useCurrentLocation(false));
$("hospital-tab").addEventListener("click", () => setFacilityType("hospital"));
$("pharmacy-tab").addEventListener("click", () => setFacilityType("pharmacy"));

window.addEventListener("resize", resizeCanvas);

// Register service worker (network-first so updates always apply cleanly)
if ("serviceWorker" in navigator && window.location.protocol !== "file:") {
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

// Start: load default bundled city right away, then auto-connect live GPS if permitted
loadCity().then(() => {
  autoConnectLocationOnStart();
});
