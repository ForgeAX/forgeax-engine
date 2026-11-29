import { readFileSync } from 'node:fs';

// Reclaimable file cache should not displace a worker. Use counters from the
// same cgroup generation; CPU-only or inaccessible cgroups keep the static budget.
export function availableRunnerMemory(resources, read = readFileSync) {
  if (!resources.containerized) return resources.memoryBytes;
  for (const [directory, limitFile, usageFile, cacheKey] of [
    ['/sys/fs/cgroup', 'memory.max', 'memory.current', 'inactive_file'],
    [
      '/sys/fs/cgroup/memory',
      'memory.limit_in_bytes',
      'memory.usage_in_bytes',
      'total_inactive_file',
    ],
  ]) {
    try {
      const limit = Number(read(`${directory}/${limitFile}`, 'utf8').trim());
      const usage = Number(read(`${directory}/${usageFile}`, 'utf8').trim());
      if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(usage) || usage < 0)
        continue;
      const stats = read(`${directory}/memory.stat`, 'utf8');
      const cache = Number(stats.match(new RegExp(`^${cacheKey} (\\d+)$`, 'm'))?.[1] ?? 0);
      return Math.max(0, Math.min(limit, resources.memoryBytes) - Math.max(0, usage - cache));
    } catch {
      // The other hierarchy may own the available memory controller.
    }
  }
  return resources.memoryBytes;
}
