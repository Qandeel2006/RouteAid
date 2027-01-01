"""Simple methods to compare A* against."""
from collections import deque

from astar import haversine


def bfs(roads, start, goal):
    """Fewest road segments, ignoring length. Return (distance, explored)."""
    queue = deque([(start, 0)])
    seen = {start}
    explored = 0
    while queue:
        current, distance = queue.popleft()
        explored += 1
        if current == goal:
            return distance, explored
        for neighbour, length in roads.get(current, []):
            if neighbour not in seen:
                seen.add(neighbour)
                queue.append((neighbour, distance + length))
    return None, explored


def straight_line_nearest(places, point):
    """The hospital that looks closest on the map."""
    return min(places, key=lambda place: haversine(point, place[1]))
