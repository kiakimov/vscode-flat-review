/** How many Git processes run at the same time while repositories are searched and read. */
export const PARALLEL_LIMIT = 8;

/** Maps the items with at most `limit` calls running at a time, keeping the order of the results. */
export async function mapLimited<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const index = next++;
			results[index] = await map(items[index]);
		}
	});
	await Promise.all(workers);
	return results;
}
