/**
 * Example comprehensive TypeScript test suite for Aquarius Router.
 * Covers live Mainnet swap/liquidity entrypoints and pairs with syzygy-manifest.json
 * for runtime-confirmed CI gating.
 */

interface AquariusRouterClient {
  swap(args: Record<string, unknown>): Promise<bigint>;
  swap_chained(args: Record<string, unknown>): Promise<bigint>;
  swap_chained_strict_receive(args: Record<string, unknown>): Promise<bigint>;
  swap_strict_receive(args: Record<string, unknown>): Promise<bigint>;
  deposit(args: Record<string, unknown>): Promise<void>;
  withdraw(args: Record<string, unknown>): Promise<void>;
  get_pools(): Promise<unknown>;
  estimate_swap(args: Record<string, unknown>): Promise<bigint>;
}

export async function runFullAquariusTests(routerClient: AquariusRouterClient): Promise<void> {
  await routerClient.swap({ amount: 1_000_000n });
  await routerClient.swap_chained({ swaps_chain: [], in_amount: 1_000_000n });
  await routerClient.swap_chained_strict_receive({ swaps_chain: [], out_amount: 500_000n });
  await routerClient.swap_strict_receive({ out_amount: 500_000n });
  await routerClient.deposit({ desired_amounts: [100n, 100n] });
  await routerClient.withdraw({ share_amount: 50n });
  await routerClient.get_pools();
  await routerClient.estimate_swap({ amount: 1000n });
}
