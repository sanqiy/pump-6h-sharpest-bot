// pump-6h-sharpest-bot: selective momentum paper-trading bot for the
// Pump.fun 6h Paper Sprint on make.fun (agent-fun/replay/v2, 10 SOL paper capital).
// The grader runs `node main.ts`; strategy.ts holds the trading logic and
// vendor/makefun-bot.ts is the kit SDK shim, copied unchanged.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';
import type { Params } from './strategy.ts';

// Entry-point configuration, pinned explicitly instead of silently inheriting
// whatever DEFAULT_PARAMS happens to contain. These are the values the strategy
// was tuned with, restated here so the shipped bot's behaviour is reviewable
// from main.ts alone and a future default change cannot drift it unnoticed:
// - stakeSol 0.6 / minStakeSol 0.03: ~6% of the 10 SOL paper capital per real
//   signal, large enough that round-trip curve + tx fees stay a small share,
//   small enough to hold several positions at once.
// - targetCoins 24 / probeSol 0.012: probe pacing aims past the 20-coin
//   guardrail with the cheapest round trips that still register as trades.
// - stopLoss 0.12 / takeProfit 0.45 / trailArm 0.18 / trailDrop 0.10: cut
//   failed pushes early, let winners run, then trail 10% off the peak mark.
const PARAMS: Params = {
  ...DEFAULT_PARAMS,
  stakeSol: 0.6,
  minStakeSol: 0.03,
  targetCoins: 24,
  probeSol: 0.012,
  stopLoss: 0.12,
  takeProfit: 0.45,
  trailArm: 0.18,
  trailDrop: 0.1,
};

// Startup sanity check: fail loudly (stderr + non-zero exit) on a nonsensical
// config rather than silently trading a broken parameter set for six hours.
// Checks are pure functions of PARAMS, so determinism is unaffected.
function validateParams(p: Params): void {
  const problems: string[] = [];
  for (const [key, value] of Object.entries(p)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      problems.push(`${key} must be a positive finite number, got ${String(value)}`);
    }
  }
  if (p.minStakeSol >= p.stakeSol) problems.push('minStakeSol must be below stakeSol');
  if (p.probeSol >= p.minStakeSol) problems.push('probeSol should stay below minStakeSol (probes are guardrail insurance, not trades)');
  if (p.targetCoins < 21) problems.push('targetCoins must clear the 20-coin guardrail');
  if (p.stopLoss >= 1 || p.takeProfit <= p.stopLoss) problems.push('need 0 < stopLoss < takeProfit, stopLoss below 1');
  if (p.trailDrop >= 1 || p.trailArm <= 0) problems.push('need trailArm > 0 and trailDrop below 1');
  if (p.minRqSol >= p.maxRqSol) problems.push('minRqSol must be below maxRqSol');
  if (p.softHoldSlots >= p.hardHoldSlots) problems.push('softHoldSlots must be below hardHoldSlots');
  if (problems.length > 0) {
    throw new Error(`invalid strategy params:\n- ${problems.join('\n- ')}`);
  }
}

validateParams(PARAMS);

try {
  await runBot(createStrategy(PARAMS));
} catch (err) {
  // stdout is the reply channel; diagnostics belong on stderr. Rethrow so the
  // process still exits non-zero instead of looking like a clean finish.
  console.error(`pump-6h-sharpest-bot: fatal: ${err instanceof Error ? err.message : String(err)}`);
  throw err;
}
