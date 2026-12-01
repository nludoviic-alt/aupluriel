import test from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";

function makeCandles(startEpoch: number, stepSec: number, n: number) {
  return Array.from({ length: n }, (_, i) => {
    const epoch = startEpoch + i * stepSec;
    return { epoch, open: 100, high: 101, low: 99, close: 100.5 };
  });
}

test("fetchCandlesPaginated keeps paging across market-closed gaps even when page < 1000", async () => {
  const { fetchCandlesPaginated } = await import("../deriv.server");
  const calls: Array<{ count: number; end: number | "latest" }> = [];
  // Simulate 3 pages separated by weekend/rollover gaps: 132 + 37 + 80 = 249 candles
  const pages = [
    makeCandles(1_700_300_000, 3600, 132),
    makeCandles(1_700_100_000, 3600, 37),
    makeCandles(1_699_700_000, 3600, 80),
  ];

  const result = await fetchCandlesPaginated(220, "latest", async (reqCount, pageEnd) => {
    calls.push({ count: reqCount, end: pageEnd });
    return pages[calls.length - 1] ?? [];
  });

  assert.equal(result.length, 220);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].end, "latest");
  assert.equal(calls[1].end, 1_700_300_000 - 1);
  assert.equal(calls[2].end, 1_700_100_000 - 1);
  // Page 2+ widens the calendar request window (>= 600 bars) to bridge weekend gaps cleanly
  assert.ok(calls[1].count >= 600);
  // Strictly ascending chronological order
  for (let i = 1; i < result.length; i++) {
    assert.ok(result[i].epoch > result[i - 1].epoch);
  }
});

test("fetchCandlesPaginated stops cleanly on empty page, zero progress, or page cap", async () => {
  const { fetchCandlesPaginated } = await import("../deriv.server");

  // 1. Empty second page stops immediately
  let callsEmpty = 0;
  const resEmpty = await fetchCandlesPaginated(200, "latest", async () => {
    callsEmpty++;
    return callsEmpty === 1 ? makeCandles(1_700_000_000, 60, 50) : [];
  });
  assert.equal(resEmpty.length, 50);
  assert.equal(callsEmpty, 2);

  // 2. Duplicate epochs (no progress) stops immediately
  let callsDup = 0;
  const dupPage = makeCandles(1_700_000_000, 60, 40);
  const resDup = await fetchCandlesPaginated(200, "latest", async () => {
    callsDup++;
    return dupPage;
  });
  assert.equal(resDup.length, 40);
  assert.equal(callsDup, 2);

  // 3. Respects MAX_CANDLE_PAGES upper bound (8)
  let callsCap = 0;
  const resCap = await fetchCandlesPaginated(500, "latest", async () => {
    callsCap++;
    return makeCandles(1_700_000_000 - callsCap * 100_000, 60, 10);
  });
  assert.equal(callsCap, 8);
  assert.equal(resCap.length, 80);
});

test("fetchCandlesPaginated sanitizes invalid counts, NaN/non-positive epochs, and out-of-range pages", async () => {
  const { fetchCandlesPaginated } = await import("../deriv.server");

  let calls = 0;
  const neverCalled = async () => {
    calls++;
    return [];
  };
  assert.deepEqual(await fetchCandlesPaginated(0, "latest", neverCalled), []);
  assert.deepEqual(await fetchCandlesPaginated(-5, "latest", neverCalled), []);
  assert.deepEqual(await fetchCandlesPaginated(Number.NaN, "latest", neverCalled), []);
  assert.deepEqual(await fetchCandlesPaginated(Number.POSITIVE_INFINITY, "latest", neverCalled), []);
  assert.equal(calls, 0);

  // Fractional count normalized via Math.floor, NaN/<=0 epochs filtered out
  let seenReqCount = 0;
  const resBadEpochs = await fetchCandlesPaginated(5.9, "latest", async (reqCount) => {
    seenReqCount = reqCount;
    return [
      { epoch: Number.NaN, open: 1, high: 1, low: 1, close: 1 },
      { epoch: 0, open: 1, high: 1, low: 1, close: 1 },
      { epoch: -10, open: 1, high: 1, low: 1, close: 1 },
      ...makeCandles(1_700_000_000, 60, 5),
    ];
  });
  assert.equal(seenReqCount, 5);
  assert.equal(resBadEpochs.length, 5);
  assert.ok(resBadEpochs.every((c) => Number.isFinite(c.epoch) && c.epoch > 0));

  // Page returning candles newer than pageEnd must be ignored and stop cleanly
  let oobCalls = 0;
  const resOob = await fetchCandlesPaginated(20, 1_700_000_000, async () => {
    oobCalls++;
    return makeCandles(1_700_000_500, 60, 10); // all > pageEnd
  });
  assert.equal(oobCalls, 1);
  assert.equal(resOob.length, 0);
});

test("checkGoldTrading detects active dedicated gold preset and counts today trades in ms", async () => {
  const { getDb } = await import("../db.server");
  const { checkGoldTrading } = await import("../health-monitor.server");

  const db = getDb();
  db.exec("PRAGMA foreign_keys = OFF");
  const userId = 900_002;
  try {
    db.prepare("DELETE FROM bot_state WHERE preset = 'gold'").run();
    db.prepare("DELETE FROM bot_trades WHERE symbol = 'frxXAUUSD'").run();
    const offRes = checkGoldTrading();
    assert.equal(offRes.status, "ok");
    assert.match(offRes.detail, /preset Gold dédié arrêté/);

    db.prepare(
      `INSERT INTO bot_state (user_id, preset, enabled, config) VALUES (?, 'gold', 1, '{}')`,
    ).run(userId);
    const now = Date.now();
    const twoDaysAgo = now - 48 * 3600_000;
    const ins = db.prepare(
      `INSERT INTO bot_trades (id,user_id,time,symbol,direction,stake,status,profit,preset)
       VALUES (?,?,?,'frxXAUUSD','MULTUP',1,?,0,'gold')`,
    );
    ins.run("gold_old", userId, twoDaysAgo, "won");
    ins.run("gold_today", userId, now, "won");
    ins.run("gold_err", userId, now, "error");

    const onRes = checkGoldTrading();
    assert.equal(onRes.status, "ok");
    assert.match(onRes.detail, /Preset Gold actif \(1 bot\(s\)\)/);
    assert.match(onRes.detail, /1 trade\(s\) aujourd'hui/);
    assert.match(onRes.detail, /2 au total/);
  } finally {
    db.prepare("DELETE FROM bot_state WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM bot_trades WHERE user_id = ?").run(userId);
  }
});
