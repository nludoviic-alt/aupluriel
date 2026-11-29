import assert from "node:assert/strict";
import test from "node:test";
import { ACTIVE_PRESETS, USER_VISIBLE_PRESETS, lockPresetSymbols, startBotForUser } from "../bot-engine.server";
import { DEFAULT_CONFIG, isSymbolTradeable } from "../signal-core";
import { GOLD_PRESET } from "../autotrader";
import { isOandaSymbol } from "../oanda.server";

test("Multi, Crash, Vol75 and Gold are active while unused presets remain deactivated", () => {
  assert.ok(ACTIVE_PRESETS.includes("crash"));
  assert.ok(ACTIVE_PRESETS.includes("vol75"));
  assert.ok(ACTIVE_PRESETS.includes("scalping"));
  assert.ok(ACTIVE_PRESETS.includes("gold"));
  assert.ok(USER_VISIBLE_PRESETS.includes("gold"));
  assert.ok(!ACTIVE_PRESETS.includes("boom"));
  assert.ok(ACTIVE_PRESETS.includes("default"));
  assert.ok(!ACTIVE_PRESETS.includes("crash900"));
});

test("Gold preset is locked to frxXAUUSD, Deriv Multiplier x20, demo mode, and newsFilter", () => {
  assert.equal(GOLD_PRESET.mode, "demo");
  assert.equal(GOLD_PRESET.broker, "deriv");
  assert.equal(GOLD_PRESET.enableDeriv, true);
  assert.equal(GOLD_PRESET.enableOanda, false);
  assert.equal(GOLD_PRESET.instrumentType, "multiplier");
  assert.equal(GOLD_PRESET.multiplierLevel, 20);
  assert.equal(GOLD_PRESET.atrStopMode, true);
  assert.equal(GOLD_PRESET.atrStopMultiple, 1.2);
  assert.equal(GOLD_PRESET.riskRewardRatio, 2);
  assert.equal(GOLD_PRESET.stakeMode, "fixed");
  assert.equal(GOLD_PRESET.stakeUsd, 1);
  assert.equal(GOLD_PRESET.newsFilter, true);
  assert.deepEqual(GOLD_PRESET.symbols, ["frxXAUUSD"]);
  assert.equal(isSymbolTradeable("frxXAUUSD", "multiplier"), true);

  const locked = lockPresetSymbols("gold", {
    ...DEFAULT_CONFIG,
    mode: "live" as const,
    symbols: ["frxEURUSD"],
    excludedSymbols: ["frxXAUUSD"],
  });
  assert.equal(locked.mode, "demo");
  assert.deepEqual(locked.symbols, ["frxXAUUSD"]);
  assert.deepEqual(locked.excludedSymbols, []);

  // Regression guard: frxXAUUSD is in OANDA_SYMBOL_MAP (isOandaSymbol === true),
  // but since GOLD_PRESET routes to broker="deriv" with enableOanda=false and enableDeriv=true,
  // the scan engine's OANDA-disabled check (gated on config.broker === "oanda") must NOT block it,
  // and the Deriv-disabled check must recognize it as a Deriv-routed symbol.
  const symbol = "frxXAUUSD";
  const broker = GOLD_PRESET.broker as string | undefined;
  assert.equal(isOandaSymbol(symbol), true);
  const blockedByOandaDisabled =
    broker === "oanda" && isOandaSymbol(symbol) && !(GOLD_PRESET.enableOanda ?? true);
  const blockedByDerivDisabled =
    !(broker === "oanda" && isOandaSymbol(symbol)) && !(GOLD_PRESET.enableDeriv ?? true);
  assert.equal(blockedByOandaDisabled, false);
  assert.equal(blockedByDerivDisabled, false);
});

test("stale live Crash config is constrained to demo and CRASH900 without changing risk parameters", () => {
  const saved = { ...DEFAULT_CONFIG, mode: "live" as const, symbols: ["CRASH900"], stakeUsd: 25, takeProfitPctOfStake: 10, stopLossPctOfStake: 10 };
  const config = lockPresetSymbols("crash", saved);
  assert.equal(config.mode, "demo");
  assert.deepEqual(config.symbols, ["CRASH900"]);
  assert.equal(config.stakeUsd, saved.stakeUsd);
  assert.equal(config.takeProfitPctOfStake, saved.takeProfitPctOfStake);
  assert.equal(config.stopLossPctOfStake, saved.stopLossPctOfStake);
  assert.equal(saved.mode, "live");
  assert.deepEqual(saved.symbols, ["CRASH900"]);
});

test("Multi retains its explicitly selected mode", () => {
  const config = { ...DEFAULT_CONFIG, mode: "live" as const };
  assert.equal(lockPresetSymbols("default", config).mode, "live");
});

test("archived V2 is rejected before account access or broker execution", async () => {
  await assert.rejects(startBotForUser(-1, "crash900", DEFAULT_CONFIG), /désactivé/);
});
