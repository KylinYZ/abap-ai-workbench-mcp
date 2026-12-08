export async function mapReadOperations<T, R>(items: readonly T[], read: (item: T) => Promise<R>, parallel: boolean): Promise<R[]> {
  if (parallel) {
    const outcomes = await Promise.allSettled(items.map(async item => read(item)));
    return outcomes.map(outcome => {
      if (outcome.status === 'rejected') throw outcome.reason;
      return outcome.value;
    });
  }
  const results: R[] = [];
  for (const item of items) results.push(await read(item));
  return results;
}

export async function readPair<A, B>(first: () => Promise<A>, second: () => Promise<B>, parallel: boolean): Promise<[A, B]> {
  if (!parallel) return [await first(), await second()];
  const [left, right] = await Promise.allSettled([Promise.resolve().then(first), Promise.resolve().then(second)]);
  if (left.status === 'rejected') throw left.reason;
  if (right.status === 'rejected') throw right.reason;
  return [left.value, right.value];
}
