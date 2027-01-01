"""Reads an OpenStreetMap .osm file into a road graph and a hospital list."""
import xml.etree.ElementTree as ET

from astar import haversine

ROAD_TYPES = {
    "motorway", "motorway_link", "trunk", "trunk_link", "primary",
    "primary_link", "secondary", "secondary_link", "tertiary",
    "tertiary_link", "unclassified", "residential", "living_street", "service",
}


def get_tags(element):
    return {tag.get("k"): tag.get("v") for tag in element.findall("tag")}


def is_type(tags, kind):
    return tags.get("amenity") == kind or tags.get("healthcare") == kind


def load_map(filename, kind="hospital"):
    """Return (nodes, roads, places). kind is "hospital" or "pharmacy"."""
    root = ET.parse(filename).getroot()
    nodes, roads, places = {}, {}, []

    for node in root.findall("node"):
        position = (float(node.get("lat")), float(node.get("lon")))
        nodes[node.get("id")] = position
        tags = get_tags(node)
        if is_type(tags, kind):
            places.append((tags.get("name", "Unnamed " + kind), position))

    for way in root.findall("way"):
        tags = get_tags(way)
        ids = [nd.get("ref") for nd in way.findall("nd") if nd.get("ref") in nodes]

        # a hospital drawn as a building: use the middle of its outline
        if is_type(tags, kind):
            center = way.find("center")
            if center is not None:
                middle = (float(center.get("lat")), float(center.get("lon")))
                places.append((tags.get("name", "Unnamed " + kind), middle))
            elif ids:
                lat = sum(nodes[i][0] for i in ids) / len(ids)
                lon = sum(nodes[i][1] for i in ids) / len(ids)
                places.append((tags.get("name", "Unnamed " + kind), (lat, lon)))

        if tags.get("highway") not in ROAD_TYPES:
            continue
        oneway = tags.get("oneway")
        for a, b in zip(ids, ids[1:]):
            length = haversine(nodes[a], nodes[b])
            if oneway != "-1":                     # forward direction allowed
                roads.setdefault(a, []).append((b, length))
            if oneway not in ("yes", "1", "true"):  # backward direction allowed
                roads.setdefault(b, []).append((a, length))

    return nodes, roads, places
