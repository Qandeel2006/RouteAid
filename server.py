"""RouteAid backend for Hugging Face Docker Spaces and local execution.

The frontend sends a location only after the visitor allows browser permission.
The server resolves the real city, downloads a compact 3.5 km routing area around
that location (including both point and building-polygon hospitals/pharmacies),
and caches both the OSM XML and city metadata.
"""

from __future__ import annotations

import hashlib
import io
import json
import threading
import time
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import quote

import requests
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from astar import astar
from graph_loader import load_map

APP_NAME = "RouteAid/2.0 (educational emergency routing demonstrator)"
ROUTE_RADIUS_METRES = 3500
CACHE_TTL_SECONDS = 7 * 24 * 60 * 60
BASE_DIR = Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "data_cache"
try:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    _probe = CACHE_DIR / ".write_probe"
    _probe.write_text("ok", encoding="utf-8")
    _probe.unlink(missing_ok=True)
except OSError:
    CACHE_DIR = Path("/tmp/routeaid_cache")
    CACHE_DIR.mkdir(parents=True, exist_ok=True)

OVERPASS_MIRRORS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
)

app = FastAPI(title="RouteAid", docs_url=None, redoc_url=None, openapi_url=None)
cache_lock = threading.Lock()
last_geocode_request = 0.0


def safe_city_name(latitude: float, longitude: float) -> str:
    """Reverse-geocode once, respecting Nominatim rate limits. Never raises."""
    global last_geocode_request

    try:
        with cache_lock:
            wait = 1.05 - (time.monotonic() - last_geocode_request)
            if wait > 0:
                time.sleep(wait)
            last_geocode_request = time.monotonic()

        response = requests.get(
            "https://nominatim.openstreetmap.org/reverse",
            params={"lat": latitude, "lon": longitude, "format": "jsonv2", "zoom": 10},
            headers={"User-Agent": APP_NAME},
            timeout=15,
        )
        response.raise_for_status()
        address = response.json().get("address", {})
        return (
            address.get("city")
            or address.get("town")
            or address.get("city_district")
            or address.get("municipality")
            or address.get("county")
            or address.get("state")
            or "Your current area"
        )
    except requests.RequestException:
        return "Your current area"


def cache_paths(latitude: float, longitude: float) -> tuple[Path, Path]:
    """Round GPS values so nearby visitors reuse one compact local-area cache."""
    cache_key = f"v2,{latitude:.3f},{longitude:.3f},{ROUTE_RADIUS_METRES}"
    digest = hashlib.sha256(cache_key.encode()).hexdigest()[:20]
    return CACHE_DIR / f"{digest}.osm", CACHE_DIR / f"{digest}.meta.json"


def osm_json_to_xml(elements: list[dict[str, Any]]) -> bytes:
    """Convert Overpass JSON into the OSM XML format used by app.js."""
    root = ET.Element("osm", version="0.6", generator="RouteAid")
    unique_nodes: dict[int, dict[str, Any]] = {}

    for item in elements:
        if item.get("type") == "node":
            existing = unique_nodes.get(item["id"], {})
            # A facility can occur once with tags and once as a road skeleton node.
            # Keep the richer record so hospital/pharmacy information is not lost.
            if item.get("tags") or not existing:
                unique_nodes[item["id"]] = item

    for item in unique_nodes.values():
        node = ET.SubElement(
            root,
            "node",
            id=str(item["id"]),
            lat=str(item["lat"]),
            lon=str(item["lon"]),
        )
        for key, value in item.get("tags", {}).items():
            ET.SubElement(node, "tag", k=str(key), v=str(value))

    for item in elements:
        if item.get("type") == "way":
            way = ET.SubElement(root, "way", id=str(item["id"]))
            for node_id in item.get("nodes", []):
                ET.SubElement(way, "nd", ref=str(node_id))
            for key, value in item.get("tags", {}).items():
                ET.SubElement(way, "tag", k=str(key), v=str(value))
            center = item.get("center")
            if isinstance(center, dict) and "lat" in center and "lon" in center:
                ET.SubElement(way, "center", lat=str(center["lat"]), lon=str(center["lon"]))

    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def download_local_route_area(latitude: float, longitude: float) -> bytes:
    """Fetch roads and nearby hospitals/pharmacies (nodes and ways) using mirror fallback."""
    query = f"""
    [out:json][timeout:45];
    (
      way(around:{ROUTE_RADIUS_METRES},{latitude},{longitude})
        [highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"];
      node(around:{ROUTE_RADIUS_METRES},{latitude},{longitude})[amenity~"^(hospital|pharmacy)$"];
      way(around:{ROUTE_RADIUS_METRES},{latitude},{longitude})[amenity~"^(hospital|pharmacy)$"];
      node(around:{ROUTE_RADIUS_METRES},{latitude},{longitude})[healthcare~"^(hospital|pharmacy)$"];
      way(around:{ROUTE_RADIUS_METRES},{latitude},{longitude})[healthcare~"^(hospital|pharmacy)$"];
    );
    out body center;
    >;
    out skel qt;
    """
    last_error: Exception | None = None
    for mirror in OVERPASS_MIRRORS:
        try:
            response = requests.post(
                mirror,
                data={"data": query},
                headers={"User-Agent": APP_NAME},
                timeout=65,
            )
            response.raise_for_status()
            elements = response.json().get("elements", [])
            if elements:
                return osm_json_to_xml(elements)
        except (requests.RequestException, ValueError) as error:
            last_error = error
            continue

    raise HTTPException(
        status_code=503,
        detail="Overpass map mirrors are temporarily unavailable. Please try again shortly.",
    ) from last_error


@app.get("/api/health")
def health() -> dict[str, str]:
    return {"status": "ok", "service": "routeaid"}


@app.get("/api/location-data")
def location_data(
    lat: float = Query(..., ge=-90, le=90),
    lon: float = Query(..., ge=-180, le=180),
) -> Response:
    """Return a cached or freshly downloaded OSM XML routing area for a permitted location."""
    osm_path, meta_path = cache_paths(lat, lon)
    now = time.time()

    if osm_path.exists() and now - osm_path.stat().st_mtime < CACHE_TTL_SECONDS:
        xml_data = osm_path.read_bytes()
        city = "Your current area"
        if meta_path.exists():
            try:
                city = json.loads(meta_path.read_text(encoding="utf-8")).get("city") or city
            except (OSError, ValueError):
                pass
        cache_status = "hit"
    else:
        xml_data = download_local_route_area(lat, lon)
        city = safe_city_name(lat, lon)
        try:
            osm_path.write_bytes(xml_data)
            meta_path.write_text(json.dumps({"city": city, "lat": lat, "lon": lon}), encoding="utf-8")
        except OSError:
            pass
        cache_status = "miss"

    return Response(
        content=xml_data,
        media_type="application/xml",
        headers={
            "X-RouteAid-City": quote(city, safe=""),
            "X-RouteAid-Cache": cache_status,
            "Cache-Control": "public, max-age=3600",
        },
    )


@lru_cache(maxsize=3)
def city_graph(city: str):
    return load_map(map_file(f"{city}-roads.osm"))


@lru_cache(maxsize=3)
def live_graph(lat: float, lon: float):
    return load_map(io.BytesIO(location_data(lat, lon).body))


@app.get("/api/route")
def route(start: str, goal: str, city: str | None = None,
          lat: float | None = None, lon: float | None = None) -> dict:
    """Run our Python A* between two road nodes."""
    if city in ("abbottabad", "haripur", "islamabad"):
        nodes, roads, _ = city_graph(city)
    elif lat is not None and lon is not None:
        nodes, roads, _ = live_graph(lat, lon)
    else:
        raise HTTPException(status_code=400, detail="Choose a map.")
    if start not in nodes or goal not in nodes:
        raise HTTPException(status_code=404, detail="Point is not on this map.")
    path, distance, explored = astar(nodes, roads, start, goal)
    return {"path": path, "distance": distance, "explored": len(explored),
            "explored_ids": explored[:3000]}


# --- Serve the map files and icon even when they are not in folders ---
from fastapi.middleware.gzip import GZipMiddleware

app.add_middleware(GZipMiddleware)   # compresses the large map files


def map_file(name: str) -> Path:
    inside_folder = BASE_DIR / "data" / name
    return inside_folder if inside_folder.is_file() else BASE_DIR / name


@app.get("/data/{name}")
def map_data(name: str) -> FileResponse:
    if name not in ("abbottabad-roads.osm", "haripur-roads.osm", "islamabad-roads.osm"):
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(map_file(name), media_type="application/xml")


@app.get("/docs/routeaid-icon.svg")
def icon() -> FileResponse:
    return FileResponse(BASE_DIR / "routeaid-icon.svg", media_type="image/svg+xml")


PUBLIC_FILES = {
    "index.html": "text/html; charset=utf-8",
    "styles.css": "text/css; charset=utf-8",
    "app.js": "application/javascript; charset=utf-8",
    "manifest.webmanifest": "application/manifest+json; charset=utf-8",
    "sw.js": "application/javascript; charset=utf-8",
}


@app.get("/")
def homepage() -> FileResponse:
    return FileResponse(BASE_DIR / "index.html", media_type="text/html; charset=utf-8")


@app.get("/{filename}")
def public_asset(filename: str) -> FileResponse:
    media_type = PUBLIC_FILES.get(filename)
    if not media_type:
        raise HTTPException(status_code=404, detail="Not found")
    target = BASE_DIR / filename
    if not target.is_file():
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(target, media_type=media_type)


# Expose only bundled map extracts and icons (never server.py or data_cache).
if (BASE_DIR / "data").is_dir():
    app.mount("/data", StaticFiles(directory=str(BASE_DIR / "data")), name="data")
if (BASE_DIR / "docs").is_dir():
    app.mount("/docs", StaticFiles(directory=str(BASE_DIR / "docs")), name="docs")
