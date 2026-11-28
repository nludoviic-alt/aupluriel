import { getDb } from "../src/lib/db.server";
import { loadBotConfig, updateConfigForUser, type AutoTraderConfig } from "../src/lib/bot-engine.server";
import { backfillLatchedStrategy } from "../src/lib/loss-streak-circuit-breaker.server";

const USER_ID = 2;

function patchPreset(preset: "crash" | "vol75" | "flux24", patch: Partial<AutoTraderConfig>) {
  const current = loadBotConfig(USER_ID, preset);
  if (!current) throw new Error(`Configuration absente pour ${preset}`);
  updateConfigForUser(USER_ID, preset, {
    ...current,
    ...patch,
    mode: "demo",
    stakeMode: "fixed",
    autoRollbackEnabled: true,
  });
}

function main() {
  console.log("=== 1. Ajustement preset crash (CRASH900 : TP=10%, SL=20%, maxHoldMinutes=30) ===");
  patchPreset("crash", {
    symbols: ["CRASH900"],
    excludedSymbols: [],
    stakeUsd: 2,
    maxDailyLossUsd: 6,
    takeProfitPctOfStake: 10,
    stopLossPctOfStake: 20,
    maxHoldMinutes: 30,
    minConfidence: 75,
    maxConfidence: 89,
    minTfAgreement: 3,
    maxConsecutiveLosses: 3,
    cooldownMinutes: 15,
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
  });

  console.log("=== 2. Ajustement preset vol75 (1HZ75V : minConfidence=80) ===");
  patchPreset("vol75", {
    symbols: ["1HZ75V"],
    excludedSymbols: [],
    minConfidence: 80,
    maxConfidence: 89,
    minTfAgreement: 3,
    stakeUsd: 1,
    maxDailyLossUsd: 4,
    maxConsecutiveLosses: 3,
    cooldownMinutes: 15,
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
  });

  console.log("=== 3. Configuration & activation preset flux24 sur 1HZ50V uniquement ===");
  patchPreset("flux24", {
    enabled: true,
    symbols: ["1HZ50V"],
    excludedSymbols: [],
    minConfidence: 80,
    maxConfidence: 100,
    minTfAgreement: 1,
    stakeUsd: 1,
    maxDailyLossUsd: 4,
    maxTradesPerDay: 25,
    maxConsecutiveLosses: 3,
    cooldownMinutes: 15,
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
  });

  getDb()
    .prepare("UPDATE bot_state SET enabled = 1, paused_until = NULL, updated_at = unixepoch() WHERE user_id = ? AND preset = 'flux24'")
    .run(USER_ID);

  console.log("=== 4. Resynchronisation loss_streak_state avec bot_trades ===");
  const resyncedCrash = backfillLatchedStrategy(USER_ID, "demo::CRASH_ENGINE");
  const resyncedVol75 = backfillLatchedStrategy(USER_ID, "demo::VOL75_1S_TREND_PULLBACK");
  const resyncedFlux24 = backfillLatchedStrategy(USER_ID, "demo::FLUX24_M1_MICRO_PULLBACK");
  console.log("loss_streak_state resync:", JSON.stringify({ resyncedCrash, resyncedVol75, resyncedFlux24 }));

  const rows = getDb().prepare(
    `SELECT preset, enabled,
      json_extract(config, '$.symbols') as symbols,
      json_extract(config, '$.stakeUsd') as stakeUsd,
      json_extract(config, '$.maxDailyLossUsd') as maxDailyLossUsd,
      json_extract(config, '$.takeProfitPctOfStake') as tpPct,
      json_extract(config, '$.stopLossPctOfStake') as slPct,
      json_extract(config, '$.maxHoldMinutes') as maxHold,
      json_extract(config, '$.minConfidence') as minConf,
      json_extract(config, '$.maxConfidence') as maxConf,
      json_extract(config, '$.minTfAgreement') as minTf
     FROM bot_state WHERE user_id = ? AND preset IN ('crash', 'vol75', 'flux24') ORDER BY preset`,
  ).all(USER_ID);
  console.log("bot_state updated:", JSON.stringify(rows, null, 2));
}

main();
