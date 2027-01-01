"""Compare A*, Dijkstra, BFS and straight-line nearest on random emergencies."""
import csv
import random
import time

from astar import astar
from baselines import bfs, straight_line_nearest
from graph_loader import load_map
from main import nearest_road_node


def main(filename="data/abbottabad-roads.osm", trials=50):
    nodes, roads, places = load_map(filename)
    if not places:
        print("No hospitals in this map.")
        return
    goals = {name_pos: nearest_road_node(nodes, roads, name_pos[1]) for name_pos in places}
    random.seed(1)                       # same emergencies every run
    rows = []
    for start in random.sample(sorted(roads), min(trials, len(roads))):
        best = None
        for place, goal in goals.items():
            path, distance, _ = astar(nodes, roads, start, goal)
            if path and (best is None or distance < best[0]):
                best = (distance, place, goal)
        if best is None:
            continue
        distance, place, goal = best

        row = {"wrong_hospital": straight_line_nearest(places, nodes[start]) != place}
        for label, use_h in (("astar", True), ("dijkstra", False)):
            began = time.perf_counter()
            _, found, explored = astar(nodes, roads, start, goal, use_h)
            row[label + "_ms"] = (time.perf_counter() - began) * 1000
            row[label + "_m"] = found
            row[label + "_nodes"] = len(explored)
        began = time.perf_counter()
        row["bfs_m"], row["bfs_nodes"] = bfs(roads, start, goal)
        row["bfs_ms"] = (time.perf_counter() - began) * 1000
        rows.append(row)

    if not rows:
        print("No hospital was reachable.")
        return
    with open("results.csv", "w", newline="") as file:
        writer = csv.DictWriter(file, fieldnames=rows[0])
        writer.writeheader()
        writer.writerows(rows)
    print(f"{len(rows)} emergencies")
    for key in rows[0]:
        print(f"average {key}: {sum(r[key] for r in rows) / len(rows):.2f}")


if __name__ == "__main__":
    main()
