import test from "node:test";
import assert from "node:assert/strict";

process.env.DB_PATH = ":memory:";

test("reconciliation classifies known broker P&L as won/lost, keeps unknown/non-finite as closed, and updates loss streak", async () => {
  const { getDb } = await import("../db.server");
  const { reconcileUserPositions } = await import("../trade-reconciliation-engine.server");
  const { setFeatureFlag } = await import("../feature-flags.server");
  const { getLossStreakState } = await import("../loss-streak-circuit-breaker.server");

  const db = getDb();
  db.exec("PRAGMA foreign_keys = OFF");
  setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", true);

  const userId = 900_001;
  try {
    const ins = db.prepare(
      `INSERT INTO bot_trades (id,user_id,time,symbol,direction,stake,status,contract_id,preset,strategy,mode)
       VALUES (?,?,?,?,?,?,'open',?,'crash','CRASH_ENGINE_REC1','demo')`,
    );
    const now = Date.now();
    ins.run("rec_win", userId, now - 6000, "CRASH900", "MULTDOWN", 2, "111");
    ins.run("rec_loss", userId, now - 5000, "CRASH900", "MULTDOWN", 2, "222");
    ins.run("rec_zero", userId, now - 4000, "CRASH900", "MULTDOWN", 2, "223");
    ins.run("rec_unknown", userId, now - 3000, "CRASH900", "MULTDOWN", 2, "333");
    ins.run("rec_nan", userId, now - 2000, "CRASH900", "MULTDOWN", 2, "334");
    ins.run("rec_inf", userId, now - 1500, "CRASH900", "MULTDOWN", 2, "335");
    ins.run("rec_open", userId, now - 1000, "CRASH900", "MULTDOWN", 2, "444");

    const open = [
      { id: "rec_win", symbol: "CRASH900", derivContractId: "111", openPrice: 2 },
      { id: "rec_loss", symbol: "CRASH900", derivContractId: "222", openPrice: 2 },
      { id: "rec_zero", symbol: "CRASH900", derivContractId: "223", openPrice: 2 },
      { id: "rec_unknown", symbol: "CRASH900", derivContractId: "333", openPrice: 2 },
      { id: "rec_nan", symbol: "CRASH900", derivContractId: "334", openPrice: 2 },
      { id: "rec_inf", symbol: "CRASH900", derivContractId: "335", openPrice: 2 },
      { id: "rec_open", symbol: "CRASH900", derivContractId: "444", openPrice: 2 },
    ];
    const live = [{ contract_id: "444", symbol: "CRASH900", buy_price: 2, profit: 0 }];

    const report = reconcileUserPositions(
      userId,
      "crash",
      open,
      live,
      new Map([
        ["111", 0.4],
        ["222", -0.35],
        ["223", 0],
        ["334", Number.NaN],
        ["335", Number.POSITIVE_INFINITY],
      ]),
    );

    assert.equal(report.reconciledOrphans, 6);

    const row = (id: string) =>
      db.prepare("SELECT status,profit,exit_reason,closed_at FROM bot_trades WHERE id=?").get(id) as {
        status: string;
        profit: number;
        exit_reason: string | null;
        closed_at: number | null;
      };

    const winRow = row("rec_win");
    assert.equal(winRow.status, "won");
    assert.equal(winRow.profit, 0.4);
    assert.equal(winRow.exit_reason, "RECONCILED_CLOSED_BY_BROKER");
    assert.ok(winRow.closed_at !== null && winRow.closed_at > 0);

    const lossRow = row("rec_loss");
    assert.equal(lossRow.status, "lost");
    assert.equal(lossRow.profit, -0.35);
    assert.equal(lossRow.exit_reason, "RECONCILED_CLOSED_BY_BROKER");
    assert.ok(lossRow.closed_at! > winRow.closed_at!, "closed_at must be strictly monotonic across orphans");

    const zeroRow = row("rec_zero");
    assert.equal(zeroRow.status, "lost");
    assert.equal(zeroRow.profit, 0);
    assert.equal(zeroRow.exit_reason, "RECONCILED_CLOSED_BY_BROKER");
    assert.ok(zeroRow.closed_at! > lossRow.closed_at!);

    for (const id of ["rec_unknown", "rec_nan", "rec_inf"]) {
      const r = row(id);
      assert.equal(r.status, "closed", `${id} must stay closed`);
      assert.equal(r.profit, 0, `${id} must store 0`);
      assert.equal(r.exit_reason, "RECONCILED_PROFIT_UNKNOWN", `${id} must be tagged unknown`);
      assert.ok(r.closed_at !== null && r.closed_at > 0);
    }

    assert.equal(row("rec_open").status, "open");

    // Win, then -0.35 loss, then 0 loss -> loss streak = 2 (unknown/NaN/Inf did NOT increment)
    const streakState = getLossStreakState(userId, "CRASH_ENGINE_REC1", "demo");
    assert.equal(streakState.lossStreakCount, 2);
    assert.equal(streakState.state, "NORMAL");
  } finally {
    setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
    db.prepare("DELETE FROM loss_streak_state WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM bot_trades WHERE user_id = ?").run(userId);
  }
});

test("reconciliation is idempotent and never overwrites a concurrently settled trade", async () => {
  const { getDb } = await import("../db.server");
  const { reconcileUserPositions } = await import("../trade-reconciliation-engine.server");
  const { setFeatureFlag } = await import("../feature-flags.server");
  const { getLossStreakState } = await import("../loss-streak-circuit-breaker.server");

  const db = getDb();
  db.exec("PRAGMA foreign_keys = OFF");
  setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", true);

  const userId = 900_002;
  try {
    const now = Date.now();
    // Simulate a trade already settled by subscribeContract while reconciliation awaited Deriv
    db.prepare(
      `INSERT INTO bot_trades (id,user_id,time,closed_at,symbol,direction,stake,status,profit,exit_reason,contract_id,preset,strategy,mode)
       VALUES ('already_settled', ?, ?, ?, 'CRASH900', 'MULTDOWN', 2, 'won', 0.55, 'TAKE_PROFIT', '555', 'crash', 'CRASH_ENGINE_REC2', 'demo')`,
    ).run(userId, now - 5000, now - 1000);

    // Stale open snapshot passed with empty realProfits (worst-case profit_table lag)
    const report = reconcileUserPositions(
      userId,
      "crash",
      [{ id: "already_settled", symbol: "CRASH900", derivContractId: "555", openPrice: 2 }],
      [],
      new Map(),
    );

    assert.equal(report.reconciledOrphans, 0);
    assert.equal(report.status, "OK");

    const row = db
      .prepare("SELECT status, profit, exit_reason FROM bot_trades WHERE id = 'already_settled'")
      .get() as { status: string; profit: number; exit_reason: string };
    assert.deepEqual(row, { status: "won", profit: 0.55, exit_reason: "TAKE_PROFIT" });

    // Feature flag OFF should still update bot_trades without mutating loss_streak_state
    setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
    db.prepare(
      `INSERT INTO bot_trades (id,user_id,time,symbol,direction,stake,status,contract_id,preset,strategy,mode)
       VALUES ('flag_off_loss', ?, ?, 'CRASH900', 'MULTDOWN', 2, 'open', '666', 'crash', 'CRASH_ENGINE_FLAG_OFF', 'demo')`,
    ).run(userId, now);

    const report2 = reconcileUserPositions(
      userId,
      "crash",
      [{ id: "flag_off_loss", symbol: "CRASH900", derivContractId: "666", openPrice: 2 }],
      [],
      new Map([["666", -0.4]]),
    );
    assert.equal(report2.reconciledOrphans, 1);
    const flagOffTrade = db
      .prepare("SELECT status, profit, exit_reason FROM bot_trades WHERE id = 'flag_off_loss'")
      .get() as { status: string; profit: number; exit_reason: string };
    assert.deepEqual(flagOffTrade, { status: "lost", profit: -0.4, exit_reason: "RECONCILED_CLOSED_BY_BROKER" });
    const lssRow = db
      .prepare("SELECT * FROM loss_streak_state WHERE user_id = ? AND strategy = 'demo::CRASH_ENGINE_FLAG_OFF'")
      .get(userId);
    assert.equal(lssRow, undefined, "flag OFF must not write loss_streak_state");
    // Re-running with same stale snapshot must be a no-op
    const report3 = reconcileUserPositions(
      userId,
      "crash",
      [{ id: "flag_off_loss", symbol: "CRASH900", derivContractId: "666", openPrice: 2 }],
      [],
      new Map(),
    );
    assert.equal(report3.reconciledOrphans, 0);
    assert.equal(getLossStreakState(userId, "CRASH_ENGINE_REC2", "demo").lossStreakCount, 0);
  } finally {
    setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
    db.prepare("DELETE FROM loss_streak_state WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM bot_trades WHERE user_id = ?").run(userId);
  }
});
