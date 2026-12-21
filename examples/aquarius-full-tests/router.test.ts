/**
 * Example comprehensive TypeScript test suite for Aquarius Router.
 * Covers 14 active Mainnet entrypoints (swap, swap_chained, swap_chained_strict_receive,
 * swap_strict_receive, swap_split, deposit, withdraw, claim, fill_liquidity,
 * config_pool_rewards, distribute_outstanding_reward, pool_gauge_schedule_reward,
 * get_pools, estimate_swap) and dynamically emits a runtime coverage manifest
 * via `RuntimeCoverageRecorder` during execution.
 */
import {
  createLocalAquariusStub,
  executeAquariusFullDemoSuite,
} from '../../dist/index.js';

export const AQUARIUS_ROUTER_ID =
  'CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK';

export async function runFullAquariusTests(
  manifestOutputPath = '.syzygy-cache/demo-runtime-manifest.json',
): Promise<{ testsPassed: number; manifestPath: string }> {
  const routerClient = createLocalAquariusStub();
  await routerClient.swap({ amount: 1_000_000n });
  await routerClient.swap_chained({ swaps_chain: ['XLM', 'USDC'], in_amount: 1_000_000n });
  await routerClient.swap_chained_strict_receive({
    swaps_chain: ['XLM', 'USDC'],
    out_amount: 500_000n,
  });
  await routerClient.swap_strict_receive({ out_amount: 500_000n });
  await routerClient.swap_split({ parts: 2, in_amount: 1_000_000n });
  await routerClient.deposit({ desired_amounts: [100n, 100n] });
  await routerClient.withdraw({ share_amount: 50n });
  await routerClient.claim({ user: 'GUSER' });
  await routerClient.fill_liquidity({ desired_amounts: [250n, 250n] });
  await routerClient.config_pool_rewards({ pool: 'POOL_XLM_USDC', tps: 100n });
  await routerClient.distribute_outstanding_reward({ pool: 'POOL_XLM_USDC' });
  await routerClient.pool_gauge_schedule_reward({ pool: 'POOL_XLM_USDC', amount: 5_000n });
  await routerClient.get_pools();
  await routerClient.estimate_swap({ amount: 1_000n });

  return executeAquariusFullDemoSuite(AQUARIUS_ROUTER_ID, manifestOutputPath);
}
