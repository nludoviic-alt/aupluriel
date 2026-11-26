import { getDb } from "../src/lib/db.server";
import {
  loadBotConfig,
  startBotForUser,
  stopBotForUser,
  updateConfigForUser,
  type AutoTraderConfig,
  type Preset,
} from "../src/lib/bot-engine.server";

const USER_ID = 2;

function patchPreset(preset: Preset, patch: Partial<AutoTraderConfig>) {
  const current = loadBotConfig(USER_ID, preset);
  if (!current) throw new Error(`Configuration absente: ${preset}`);
  updateConfigForUser(USER_ID, preset, {
    ...current,
    ...patch,
    mode: "demo",
    stakeMode: "fixed",
    autoRollbackEnabled: true,
  });
}

async function main() {
  const before = getDb().prepare(
    "SELECT preset, enabled, paused_until FROM bot_state WHERE user_id = ? AND preset IN ('vol75','flux24','crash') ORDER BY preset",
  ).all(USER_ID);
  console.log("before", JSON.stringify(before));

  // Bad recent PF: stop scanning and leave the configuration auditable.
  stopBotForUser(USER_ID, "flux24", "Ludo2027: PF 0.59, suspension prudente");

  // Keep only the historically healthier Vol75 confidence band.
  patchPreset("vol75", {
    minConfidence: 80,
    minTfAgreement: 4,
    stakeUsd: 2,
    maxDailyLossUsd: 6,
    maxTradesPerDay: 20,
    maxConsecutiveLosses: 3,
    cooldownMinutes: 15,
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
  });

  // Add the best sufficiently-sampled historical index segment in demo only.
  patchPreset("crash", {
    symbols: ["CRASH900"],
    excludedSymbols: [],
    minConfidence: 80,
    minTfAgreement: 4,
    stakeUsd: 2,
    maxDailyLossUsd: 6,
    maxTradesPerDay: 20,
    maxConsecutiveLosses: 3,
    cooldownMinutes: 15,
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
  });

  await startBotForUser(USER_ID, "vol75", loadBotConfig(USER_ID, "vol75")!);
  await startBotForUser(USER_ID, "crash", loadBotConfig(USER_ID, "crash")!);

  const after = getDb().prepare(
    "SELECT preset, enabled, paused_until, config FROM bot_state WHERE user_id = ? AND preset IN ('vol75','flux24','crash') ORDER BY preset",
  ).all(USER_ID) as Array<{ preset: string; enabled: number; paused_until: number | null; config: string }>;
  console.log("after", JSON.stringify(after.map((row) => ({
    preset: row.preset,
    enabled: row.enabled,
    paused_until: row.paused_until,
    config: (() => {
      const c = JSON.parse(row.config);
      return {
        mode: c.mode,
        symbols: c.symbols,
        minConfidence: c.minConfidence,
        minTfAgreement: c.minTfAgreement,
        stakeUsd: c.stakeUsd,
        maxDailyLossUsd: c.maxDailyLossUsd,
        maxTradesPerDay: c.maxTradesPerDay,
        autoRollbackEnabled: c.autoRollbackEnabled,
      };
    })(),
  }))));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
