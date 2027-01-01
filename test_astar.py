from astar import astar

# three points close together, so straight lines are shorter than the roads
nodes = {"A": (0, 0), "B": (0, 0.001), "C": (0, 0.002)}
roads = {"A": [("B", 200), ("C", 900)], "B": [("C", 200)]}

path, distance, _ = astar(nodes, roads, "A", "C")
assert path == ["A", "B", "C"] and distance == 400
assert astar(nodes, roads, "C", "A")[0] is None      # one-way: no way back
print("All tests passed")
