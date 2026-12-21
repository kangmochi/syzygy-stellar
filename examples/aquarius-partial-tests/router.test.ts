/**
 * Example partial TypeScript test suite for Aquarius Router.
 * Intentionally covers only admin/query helpers and misses high-traffic swap entrypoints
 * so `syzygy check --fail-on untested` catches the gap in CI.
 */

interface RouterClient {
  get_pools(): Promise<unknown>;
  estimate_swap(args: Record<string, unknown>): Promise<bigint>;
}

export async function runPartialAquariusTests(routerClient: RouterClient): Promise<void> {
  await routerClient.get_pools();
  await routerClient.estimate_swap({ amount: 1000n });
}
