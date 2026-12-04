type Dependencies = ReadonlyMap<string, readonly string[]>;

/** Tarjan's algorithm on the supplied nodes. A subset of groups can still refer to completed prerequisites. */
export function cyclicComponents(graph: Dependencies): string[][] {
  const index = new Map<string, number>(), low = new Map<string, number>();
  const stack: string[] = [], active = new Set<string>(), cycles: string[][] = [];
  function visit(id: string) {
    index.set(id, index.size);
    low.set(id, index.get(id)!);
    stack.push(id);
    active.add(id);
    for (const dependency of graph.get(id)!) {
      if (!graph.has(dependency)) continue;
      if (!index.has(dependency)) {
        visit(dependency);
        low.set(id, Math.min(low.get(id)!, low.get(dependency)!));
      } else if (active.has(dependency)) {
        low.set(id, Math.min(low.get(id)!, index.get(dependency)!));
      }
    }
    if (low.get(id) !== index.get(id)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      component.push(member);
    } while (member !== id);
    if (component.length > 1 || graph.get(id)!.includes(id)) cycles.push(component);
  }
  for (const id of graph.keys()) if (!index.has(id)) visit(id);
  return cycles;
}

export function orderCyclicOwners(graph: ReadonlyMap<string, Iterable<string>>, compare: (a: string, b: string) => number): Map<string, string[]> {
  const ordered = new Map([...graph].map(([owner, dependencies]) => [owner, [...new Set(dependencies)].sort()]));
  for (const component of cyclicComponents(ordered)) {
    const members = new Set(component);
    component.sort(compare);
    for (const [index, owner] of component.entries()) {
      const external = ordered.get(owner)!.filter(dependency => !members.has(dependency));
      ordered.set(owner, [...external, ...component.slice(0, index)].sort());
    }
  }
  return ordered;
}
