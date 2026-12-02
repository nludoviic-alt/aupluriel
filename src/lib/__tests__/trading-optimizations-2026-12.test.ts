import assert from "node:assert/strict";
import test from "node:test";
import { TOXIC_UTC_HOURS, isToxicUtcHour } from "../signal-core";
import {
  evaluateGoldTrendPullbackSignal,
  generateGoldTrendPullbackSignal,
  MIN_GOLD_PULLBACK_H1_CANDLES,
  MIN_GOLD_PULLBACK_M15_CANDLES,
  MIN_GOLD_PULLBACK_M5_CANDLES,
  MIN_GOLD_PULLBACK_M1_CANDLES,
} from "../gold-trend-signal.server";
import type { ServerCandle } from "../deriv.server";

// Enforce isolated in-memory SQLite before dynamically loading any db-dependent module.
process.env.DB_PATH = ":memory:";

function buildTrendingCandles(
  count: number,
  startPrice: number,
  stepPerBar: number,
  spread: number,
  startEpoch: number,
  stepSec: number,
): ServerCandle[] {
  const out: ServerCandle[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = price + stepPerBar;
    const high = Math.max(open, close) + spread * 0.4;
    const low = Math.min(open, close) - spread * 0.4;
    out.push({ epoch: startEpoch + i * stepSec, open, high, low, close });
    price = close;
  }
  return out;
}

function buildBullishGoldPullbackContext(nowSec: number) {
  const h1 = buildTrendingCandles(MIN_GOLD_PULLBACK_H1_CANDLES + 10, 2400, 1.2, 2.0, nowSec - 3600 * 300, 3600);
  const topPrice = h1[h1.length - 1].close;
  const m15 = buildTrendingCandles(MIN_GOLD_PULLBACK_M15_CANDLES + 10, topPrice - 35, 0.5, 1.0, nowSec - 900 * 80, 900);

  const m5: ServerCandle[] = [];
  let p = topPrice - 20;
  for (let i = 0; i < MIN_GOLD_PULLBACK_M5_CANDLES + 10; i++) {
    const delta = i % 3 === 2 ? -0.35 : 0.45;
    const open = p;
    const close = p + delta;
    m5.push({
      epoch: nowSec - 300 * (MIN_GOLD_PULLBACK_M5_CANDLES + 10 - i),
      open,
      high: Math.max(open, close) + 0.35,
      low: Math.min(open, close) - 0.35,
      close,
    });
    p = close;
  }
  const m5Len = m5.length;
  const baseM5 = m5[m5Len - 5].close;
  m5[m5Len - 4] = { epoch: m5[m5Len - 4].epoch, open: baseM5, high: baseM5 + 0.2, low: baseM5 - 1.2, close: baseM5 - 0.9 };
  m5[m5Len - 3] = { epoch: m5[m5Len - 3].epoch, open: baseM5 - 0.9, high: baseM5 - 0.5, low: baseM5 - 2.6, close: baseM5 - 1.7 };
  m5[m5Len - 2] = { epoch: m5[m5Len - 2].epoch, open: baseM5 - 1.7, high: baseM5 - 0.8, low: baseM5 - 2.2, close: baseM5 - 1.1 };
  m5[m5Len - 1] = { epoch: m5[m5Len - 1].epoch, open: baseM5 - 1.1, high: baseM5 - 0.3, low: baseM5 - 1.3, close: baseM5 - 0.4 };

  const m1: ServerCandle[] = [];
  let mp = baseM5 + 0.5;
  for (let i = 0; i < MIN_GOLD_PULLBACK_M1_CANDLES + 10; i++) {
    const delta = i % 2 === 0 ? -0.18 : 0.14;
    const open = mp;
    const close = mp + delta;
    m1.push({
      epoch: nowSec - 60 * (MIN_GOLD_PULLBACK_M1_CANDLES + 10 - i),
      open,
      high: Math.max(open, close) + 0.15,
      low: Math.min(open, close) - 0.15,
      close,
    });
    mp = close;
  }
  const m1Len = m1.length;
  const microRef = m1[m1Len - 8].close;
  for (let k = m1Len - 7; k <= m1Len - 3; k++) {
    const step = k % 2 === 0 ? -0.1 : 0.08;
    m1[k] = {
      epoch: m1[k].epoch,
      open: microRef,
      high: microRef + 0.3,
      low: microRef - 0.3,
      close: microRef + step,
    };
  }
  return { h1, m15, m5, m1, m1Len, microRef };
}

test("IDX_SEASONAL_SYMBOLS excludes OTC_HSI and OTC_DJI and is frozen", async () => {
  const { IDX_SEASONAL_SYMBOLS } = await import("../idx-seasonal.server");
  assert.equal(Object.isFrozen(IDX_SEASONAL_SYMBOLS), true);
  assert.equal(IDX_SEASONAL_SYMBOLS.includes("OTC_HSI"), false);
  assert.equal(IDX_SEASONAL_SYMBOLS.includes("OTC_DJI"), false);
  assert.deepEqual(
    [...IDX_SEASONAL_SYMBOLS].sort(),
    ["OTC_AS51", "OTC_FCHI", "OTC_GDAXI", "OTC_N225", "OTC_NDX", "OTC_SPC", "OTC_SSMI", "OTC_SX5E"],
  );
});

test("TOXIC_UTC_HOURS aligns with 3712-trade audit and unblocks profitable London/NY hours", () => {
  for (const h of [4, 11, 12, 13, 14, 19, 23]) {
    assert.equal(isToxicUtcHour(h).blocked, true, `Hour ${h} UTC must be blocked`);
  }
  for (const h of [7, 8, 15, 16, 21]) {
    assert.equal(isToxicUtcHour(h).blocked, false, `Profitable hour ${h} UTC must NOT be blocked`);
  }
  assert.equal(TOXIC_UTC_HOURS.includes(8), false);
});

test("evaluateGoldTrendPullbackSignal detects 2-bar rejection + BOS trigger without M5 RSI contradiction", () => {
  const { h1, m15, m5, m1, m1Len, microRef } = buildBullishGoldPullbackContext(Math.floor(Date.now() / 1000));
  // Bar -2 (prevTrigger): strong lower rejection wick >= 35% of range
  m1[m1Len - 2] = { epoch: m1[m1Len - 2].epoch, open: microRef, high: microRef + 0.2, low: microRef - 1.2, close: microRef + 0.05 };
  // Bar -1 (trigger): clean BOS above microHigh with solid body >= 35%, NO big wick needed on bar -1 itself
  m1[m1Len - 1] = { epoch: m1[m1Len - 1].epoch, open: microRef + 0.05, high: microRef + 1.25, low: microRef, close: microRef + 1.18 };

  const decision = evaluateGoldTrendPullbackSignal(h1, m15, m5, m1);
  assert.ok(decision.signal, `Expected valid 2-bar Gold pullback signal, got rejection: ${JSON.stringify(decision.rejection)}`);
  assert.equal(decision.signal?.direction, "CALL");
  assert.ok((decision.signal?.confidence ?? 0) >= 85);
  assert.ok(Number.isFinite(decision.signal?.volatilityPct));
  assert.deepEqual(generateGoldTrendPullbackSignal(h1, m15, m5, m1), decision.signal);
});

test("evaluateGoldTrendPullbackSignal preserves 1-bar rejection + BOS regression behavior", () => {
  const { h1, m15, m5, m1, m1Len, microRef } = buildBullishGoldPullbackContext(Math.floor(Date.now() / 1000));
  // Bar -2: neutral small candle (no rejection wick)
  m1[m1Len - 2] = { epoch: m1[m1Len - 2].epoch, open: microRef, high: microRef + 0.2, low: microRef - 0.1, close: microRef + 0.05 };
  // Bar -1: single-bar hammer rejection (>=35% lower wick) + solid body (>=35%) + BOS above microHigh (+0.3)
  m1[m1Len - 1] = { epoch: m1[m1Len - 1].epoch, open: microRef, high: microRef + 1.0, low: microRef - 0.9, close: microRef + 0.95 };

  const decision = evaluateGoldTrendPullbackSignal(h1, m15, m5, m1);
  assert.ok(decision.signal, `Expected valid 1-bar Gold signal, got rejection: ${JSON.stringify(decision.rejection)}`);
  assert.equal(decision.signal?.direction, "CALL");
});

test("evaluateGoldTrendPullbackSignal rejects NaN/corrupted candles instead of propagating NaN volatilityPct", () => {
  const { h1, m15, m5, m1, m1Len, microRef } = buildBullishGoldPullbackContext(Math.floor(Date.now() / 1000));
  m1[m1Len - 2] = { epoch: m1[m1Len - 2].epoch, open: microRef, high: microRef + 0.2, low: microRef - 1.2, close: microRef + 0.05 };
  m1[m1Len - 1] = { epoch: m1[m1Len - 1].epoch, open: microRef + 0.05, high: microRef + 1.25, low: microRef, close: microRef + 1.18 };
  m5[m5.length - 1] = { ...m5[m5.length - 1], high: Number.NaN };

  const decision = evaluateGoldTrendPullbackSignal(h1, m15, m5, m1);
  assert.equal(decision.signal, null);
  assert.equal(decision.rejection?.reason, "INSUFFICIENT_CANDLES");
});

test("evaluateGoldTrendPullbackSignal detects bearish 2-bar rejection + BOS PUT trigger", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const h1 = buildTrendingCandles(MIN_GOLD_PULLBACK_H1_CANDLES + 10, 2900, -1.2, 2.0, nowSec - 3600 * 300, 3600);
  const botPrice = h1[h1.length - 1].close;
  const m15 = buildTrendingCandles(MIN_GOLD_PULLBACK_M15_CANDLES + 10, botPrice + 35, -0.5, 1.0, nowSec - 900 * 80, 900);

  const m5: ServerCandle[] = [];
  let p = botPrice + 20;
  for (let i = 0; i < MIN_GOLD_PULLBACK_M5_CANDLES + 10; i++) {
    const delta = i % 3 === 2 ? 0.35 : -0.45;
    const open = p;
    const close = p + delta;
    m5.push({
      epoch: nowSec - 300 * (MIN_GOLD_PULLBACK_M5_CANDLES + 10 - i),
      open,
      high: Math.max(open, close) + 0.35,
      low: Math.min(open, close) - 0.35,
      close,
    });
    p = close;
  }
  const m5Len = m5.length;
  const baseM5 = m5[m5Len - 5].close;
  m5[m5Len - 4] = { epoch: m5[m5Len - 4].epoch, open: baseM5, high: baseM5 + 1.2, low: baseM5 - 0.2, close: baseM5 + 0.9 };
  m5[m5Len - 3] = { epoch: m5[m5Len - 3].epoch, open: baseM5 + 0.9, high: baseM5 + 2.6, low: baseM5 + 0.5, close: baseM5 + 1.7 };
  m5[m5Len - 2] = { epoch: m5[m5Len - 2].epoch, open: baseM5 + 1.7, high: baseM5 + 2.2, low: baseM5 + 0.8, close: baseM5 + 1.1 };
  m5[m5Len - 1] = { epoch: m5[m5Len - 1].epoch, open: baseM5 + 1.1, high: baseM5 + 1.3, low: baseM5 + 0.3, close: baseM5 + 0.4 };

  const m1: ServerCandle[] = [];
  let mp = baseM5 - 0.5;
  for (let i = 0; i < MIN_GOLD_PULLBACK_M1_CANDLES + 10; i++) {
    const delta = i % 2 === 0 ? 0.18 : -0.14;
    const open = mp;
    const close = mp + delta;
    m1.push({
      epoch: nowSec - 60 * (MIN_GOLD_PULLBACK_M1_CANDLES + 10 - i),
      open,
      high: Math.max(open, close) + 0.15,
      low: Math.min(open, close) - 0.15,
      close,
    });
    mp = close;
  }
  const m1Len = m1.length;
  const microRef = m1[m1Len - 8].close;
  for (let k = m1Len - 7; k <= m1Len - 3; k++) {
    const step = k % 2 === 0 ? 0.1 : -0.08;
    m1[k] = { epoch: m1[k].epoch, open: microRef, high: microRef + 0.3, low: microRef - 0.3, close: microRef + step };
  }
  m1[m1Len - 2] = { epoch: m1[m1Len - 2].epoch, open: microRef, high: microRef + 1.2, low: microRef - 0.2, close: microRef - 0.05 };
  m1[m1Len - 1] = { epoch: m1[m1Len - 1].epoch, open: microRef - 0.05, high: microRef, low: microRef - 1.25, close: microRef - 1.18 };

  const decision = evaluateGoldTrendPullbackSignal(h1, m15, m5, m1);
  assert.ok(decision.signal, `Expected valid bearish 2-bar Gold signal, got rejection: ${JSON.stringify(decision.rejection)}`);
  assert.equal(decision.signal?.direction, "PUT");
  assert.ok((decision.signal?.confidence ?? 0) >= 85);
});

test("evaluateGoldTrendPullbackSignal returns structured rejection when candles are insufficient or H1 is flat", () => {
  const resShort = evaluateGoldTrendPullbackSignal([], [], [], []);
  assert.equal(resShort.signal, null);
  assert.equal(resShort.rejection?.reason, "INSUFFICIENT_CANDLES");

  const nowSec = Math.floor(Date.now() / 1000);
  const flatH1 = buildTrendingCandles(MIN_GOLD_PULLBACK_H1_CANDLES + 10, 2500, 0, 1.0, nowSec - 3600 * 300, 3600);
  const flatM15 = buildTrendingCandles(MIN_GOLD_PULLBACK_M15_CANDLES + 10, 2500, 0, 1.0, nowSec - 900 * 80, 900);
  const flatM5 = buildTrendingCandles(MIN_GOLD_PULLBACK_M5_CANDLES + 10, 2500, 0, 1.0, nowSec - 300 * 80, 300);
  const flatM1 = buildTrendingCandles(MIN_GOLD_PULLBACK_M1_CANDLES + 10, 2500, 0, 1.0, nowSec - 60 * 50, 60);
  const resFlat = evaluateGoldTrendPullbackSignal(flatH1, flatM15, flatM5, flatM1);
  assert.equal(resFlat.signal, null);
  assert.equal(resFlat.rejection?.reason, "NO_H1_TREND");
});

test("findPausedStrategiesForBot surfaces strategy-level PAUSED state and deduplicates strategy === preset", async () => {
  const { getDb } = await import("../db.server");
  const { findPausedStrategiesForBot } = await import("../health-monitor.server");
  const db = getDb();
  const tag = `health_strat_pause_${Date.now()}`;
  const email = `${tag}@example.invalid`;
  db.prepare(
    "INSERT INTO users (email, username, password_hash, status) VALUES (?, ?, 'x', 'approved')",
  ).run(email, tag);
  const { id: userId } = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as { id: number };

  try {
    let t = Date.now() - 200_000;
    const ins = db.prepare(`
      INSERT INTO bot_trades (id, user_id, time, symbol, direction, stake, status, profit, strategy, preset, mode)
      VALUES (?, ?, ?, '1HZ75V', 'MULTDOWN', 1, ?, ?, ?, ?, 'demo')
    `);
    // Case A: Strategy VOL75_1S_TREND_PULLBACK paused while preset-level PF is lifted >1.0
    for (let i = 0; i < 40; i++) ins.run(`${tag}_l_${i}`, userId, t++, "lost", -2, "VOL75_1S_TREND_PULLBACK", "vol75");
    for (let i = 0; i < 10; i++) ins.run(`${tag}_w_${i}`, userId, t++, "won", 1, "VOL75_1S_TREND_PULLBACK", "vol75");
    for (let i = 0; i < 10; i++) ins.run(`${tag}_m_${i}`, userId, t++, "won", 20, "vol75", "vol75");

    const pausedVol = findPausedStrategiesForBot(userId, "vol75", "demo");
    assert.equal(pausedVol.includes(`${userId}:vol75`), false);
    assert.equal(pausedVol.includes(`${userId}:vol75/VOL75_1S_TREND_PULLBACK`), true);

    // Case B: Preset-level AND strategy === preset both paused -> must not duplicate "userId:crash/crash"
    for (let i = 0; i < 40; i++) ins.run(`${tag}_cl_${i}`, userId, t++, "lost", -2, "crash", "crash");
    for (let i = 0; i < 10; i++) ins.run(`${tag}_cw_${i}`, userId, t++, "won", 1, "crash", "crash");

    const pausedCrash = findPausedStrategiesForBot(userId, "crash", "demo");
    assert.deepEqual(pausedCrash, [`${userId}:crash`]);
  } finally {
    db.prepare("DELETE FROM bot_trades WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  }
});
