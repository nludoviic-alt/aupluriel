import test from "node:test";
import assert from "node:assert/strict";
import {
  TOXIC_UTC_HOURS,
  isToxicUtcHour,
  evaluateDailyProfitVault,
} from "../signal-core";
import { SCALPING_SYMBOLS, SCALPING_PRESET, VOL75_PRESET, BOOM_PRESET } from "../autotrader";

test("Daily Profit Vault stays unlocked below +$25 peak", () => {
  const res = evaluateDailyProfitVault(12.5, 18.0, 50);
  assert.equal(res.locked, false);
  assert.equal(res.tier, "NONE");
  assert.equal(res.floorUsd, null);
});

test("Daily Profit Vault activates RATCHET_15 floor when peak reaches +$25 and locks if P&L drops to +$15", () => {
  const active = evaluateDailyProfitVault(22.0, 26.5, 50);
  assert.equal(active.locked, false);
  assert.equal(active.tier, "RATCHET_15");
  assert.equal(active.floorUsd, 15);

  const locked = evaluateDailyProfitVault(14.8, 26.5, 50);
  assert.equal(locked.locked, true);
  assert.equal(locked.tier, "RATCHET_15");
  assert.equal(locked.floorUsd, 15);
  assert(locked.reason?.includes("+$15.00"));
});

test("Daily Profit Vault activates RATCHET_30 floor when peak reaches +$40 and locks if P&L drops to +$30", () => {
  const active = evaluateDailyProfitVault(36.0, 42.0, 50);
  assert.equal(active.locked, false);
  assert.equal(active.tier, "RATCHET_30");
  assert.equal(active.floorUsd, 30);

  const locked = evaluateDailyProfitVault(29.9, 42.0, 50);
  assert.equal(locked.locked, true);
  assert.equal(locked.tier, "RATCHET_30");
  assert.equal(locked.floorUsd, 30);
  assert(locked.reason?.includes("+$30.00"));
});

test("Daily Profit Vault locks immediately when daily P&L reaches the +$50 target", () => {
  const locked = evaluateDailyProfitVault(50.25, 50.25, 50);
  assert.equal(locked.locked, true);
  assert.equal(locked.tier, "TARGET_REACHED");
  assert.equal(locked.floorUsd, 50);
  assert(locked.reason?.includes("Objectif journalier atteint"));
});

test("Toxic UTC Hours Filter blocks all 7 audited loss-making UTC hours and allows profitable hours (07h, 08h, 15h, 16h, 21h)", () => {
  assert.deepEqual(TOXIC_UTC_HOURS, [4, 11, 12, 13, 14, 19, 23]);
  for (const h of [4, 11, 12, 13, 14, 19, 23]) {
    const check = isToxicUtcHour(h);
    assert.equal(check.blocked, true);
    assert(check.reason?.includes(`${String(h).padStart(2, "0")}h UTC`));
  }
  for (const h of [1, 7, 8, 10, 15, 16, 17, 21]) {
    assert.equal(isToxicUtcHour(h).blocked, false);
  }
});

test("Preset Calibrations exclude BOOM500/CRASH500 and enforce $50/day target", () => {
  assert(!SCALPING_SYMBOLS.includes("BOOM500"));
  assert(!SCALPING_SYMBOLS.includes("CRASH500"));
  assert.equal(SCALPING_PRESET.maxDailyProfitUsd, 50);
  assert.equal(SCALPING_PRESET.maxHoldMinutes, 5);
  assert.equal(SCALPING_PRESET.hourlyEdgeFilter, true);
  assert.equal(VOL75_PRESET.minConfidence, 85);
  assert.equal(VOL75_PRESET.maxDailyProfitUsd, 50);
  assert.equal(VOL75_PRESET.hourlyEdgeFilter, true);
  assert.equal(BOOM_PRESET.maxDailyProfitUsd, 50);
});
