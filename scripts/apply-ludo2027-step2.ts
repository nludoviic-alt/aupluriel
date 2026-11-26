import { getDb } from "../src/lib/db.server";
import { loadBotConfig, updateConfigForUser, type AutoTraderConfig } from "../src/lib/bot-engine.server";

const userId = 2;
const preset = "vol75" as const;
const current = loadBotConfig(userId, preset);
if (!current) throw new Error("Configuration vol75 absente");

updateConfigForUser(userId, preset, {
  ...current,
  mode: "demo",
  minConfidence: 75,
  minTfAgreement: 3,
  stakeUsd: 1,
  maxDailyLossUsd: 4,
  maxTradesPerDay: 20,
  maxConsecutiveLosses: 3,
  cooldownMinutes: 15,
  maxOpenPositions: 1,
  maxSimultaneousTrades: 1,
  autoRollbackEnabled: true,
} as AutoTraderConfig);

const row = getDb().prepare(
  "SELECT enabled, json_extract(config, '$.minConfidence') minConfidence, json_extract(config, '$.minTfAgreement') minTfAgreement, json_extract(config, '$.stakeUsd') stakeUsd, json_extract(config, '$.maxDailyLossUsd') maxDailyLossUsd FROM bot_state WHERE user_id = ? AND preset = ?",
).get(userId, preset);
console.log(JSON.stringify(row));
