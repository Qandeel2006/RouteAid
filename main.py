"""Find the hospital with the shortest road route from an emergency."""
from astar import astar, haversine
from graph_loader import load_map


def nearest_road_node(nodes, roads, point):
    """Snap a (lat, lon) point to the closest node on a road."""
    on_road = set(roads)
    for edges in roads.values():
        on_road.update(neighbour for neighbour, _ in edges)
    return min(on_road, key=lambda i: haversine(nodes[i], point))


def find_best_hospital(nodes, roads, places, emergency):
    """Run A* to every hospital. Return a list sorted by road distance."""
    start = nearest_road_node(nodes, roads, emergency)
    results = []
    for name, position in places:
        goal = nearest_road_node(nodes, roads, position)
        path, distance, explored = astar(nodes, roads, start, goal)
        if path:                              # skip unreachable hospitals
            results.append((distance, name, len(explored), path))
    return sorted(results)


def main():
    try:
        nodes, roads, places = load_map("data/abbottabad-roads.osm")
    except (FileNotFoundError, SyntaxError):
        print("Map file is missing or damaged: data/abbottabad-roads.osm")
        return
    try:
        lat = float(input("Emergency latitude: "))
        lon = float(input("Emergency longitude: "))
    except ValueError:
        print("Please enter numbers only.")
        return
    if not (34.145 <= lat <= 34.195 and 73.215 <= lon <= 73.275):
        print("That point is outside the Abbottabad map.")
        return

    results = find_best_hospital(nodes, roads, places, (lat, lon))
    if not results:
        print("No reachable hospital found.")
        return
    for distance, name, explored, _ in results:
        print(f"{name}: {distance / 1000:.2f} km ({explored} nodes explored)")
    print("Best hospital:", results[0][1])


if __name__ == "__main__":
    main()
