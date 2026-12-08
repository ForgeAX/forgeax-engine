// Worker pool shared by the split Vitest runners: groups start in the given
// order, at most `concurrency` run at once, and the first failure stops new
// launches while already running groups finish. Exclusive groups drain active
// work and finish before the next parallel batch starts.
export async function runGroups({
  groups,
  concurrency,
  runGroupImpl,
  order,
  isExclusive = () => false,
  canOverlap = () => true,
}) {
  const results = Array(groups.length);
  const schedule = order ?? groups.map((_group, index) => index);
  if (
    schedule.length !== groups.length ||
    schedule.some((index) => !Number.isInteger(index) || index < 0 || index >= groups.length) ||
    new Set(schedule).size !== groups.length
  ) {
    throw new Error('group schedule must contain every group index exactly once');
  }
  async function runBatch(batch) {
    let nextIndex = 0;
    let firstError = null;
    const active = new Set();
    async function execute(index, slot) {
      try {
        results[index] = await runGroupImpl(groups[index], index, slot);
      } catch (error) {
        firstError ??= error;
      }
    }
    async function worker(slot) {
      while (firstError === null && nextIndex < batch.length) {
        if (active.size > 0 && !canOverlap(groups[batch[nextIndex]])) {
          await Promise.race(active);
          continue;
        }
        const work = execute(batch[nextIndex++], slot);
        active.add(work);
        await work;
        active.delete(work);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, batch.length) }, (_entry, slot) => worker(slot)),
    );
    if (firstError !== null) throw firstError;
  }

  let batch = [];
  for (const index of schedule) {
    if (isExclusive(groups[index], index)) {
      await runBatch(batch);
      batch = [];
      results[index] = await runGroupImpl(groups[index], index);
    } else batch.push(index);
  }
  await runBatch(batch);
  return results;
}
