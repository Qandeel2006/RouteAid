"""A* search: finds the shortest road route between two points."""
import heapq
from math import radians, sin, cos, asin, sqrt


def haversine(point_a, point_b):
    """Straight-line distance in metres. Each point is (lat, lon)."""
    lat1, lon1 = radians(point_a[0]), radians(point_a[1])
    lat2, lon2 = radians(point_b[0]), radians(point_b[1])
    a = (sin((lat2 - lat1) / 2) ** 2
         + cos(lat1) * cos(lat2) * sin((lon2 - lon1) / 2) ** 2)
    return 2 * 6371000 * asin(sqrt(a))


def astar(nodes, roads, start, goal, use_heuristic=True):
    """Return (path, distance, explored_ids). path is None if no route.

    use_heuristic=False gives Dijkstra's algorithm (h = 0).

    nodes: {node_id: (lat, lon)}
    roads: {node_id: [(neighbour_id, length), ...]}
    """
    queue = [(0, start)]          # (f score, node), smallest f comes out first
    best_g = {start: 0}           # shortest distance found to each node
    parent = {}                   # which node we came from
    visited = {}                  # a dict remembers the order

    while queue:
        _, current = heapq.heappop(queue)
        if current in visited:
            continue
        visited[current] = True

        if current == goal:       # walk backwards to build the path
            path = [current]
            while current in parent:
                current = parent[current]
                path.append(current)
            path.reverse()
            return path, best_g[goal], list(visited)

        for neighbour, length in roads.get(current, []):
            new_g = best_g[current] + length
            if new_g < best_g.get(neighbour, float("inf")):
                best_g[neighbour] = new_g
                parent[neighbour] = current
                h = haversine(nodes[neighbour], nodes[goal]) if use_heuristic else 0
                heapq.heappush(queue, (new_g + h, neighbour))

    return None, None, list(visited)
