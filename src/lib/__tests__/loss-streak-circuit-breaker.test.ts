import assert from "node:assert/strict";
import test from "node:test";
import { getDb } from "../db.server";
import { setFeatureFlag } from "../feature-flags.server";
import { evaluateRiskCheck } from "../risk-manager.server";
import {
  evaluateLossStreakGate,
  getLossStreakState,
  recordTradeOutcome,
} from "../loss-streak-circuit-breaker.server";

let nextUserId = 500_000;

function makeTestUser(label: string): number {
  const db = getDb();
  const email = `test-loss-streak-${label}-${nextUserId}@example.invalid`;
  db.prepare(
    "INSERT INTO users (email, username, password_hash, status) VALUES (?, ?, 'x', 'approved')",
  ).run(email, `test-loss-streak-${label}-${nextUserId}`);
  const { id } = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as { id: number };
  nextUserId++;
  return id;
}

function insertTrade(userId: number, preset: string, strategy: string, status: "won" | "lost", time: number, profit = status === "won" ? 1 : -1) {
  getDb()
    .prepare(`
      INSERT INTO bot_trades (id, user_id, time, symbol, direction, stake, status, profit, strategy, preset)
      VALUES (?, ?, ?, 'TESTSYM', 'CALL', 1, ?, ?, ?, ?)
    `)
    .run(`trd_${userId}_${time}_${Math.random().toString(36).slice(2, 6)}`, userId, time, status, profit, strategy, preset);
}

function cleanup(userId: number) {
  const db = getDb();
  db.prepare("DELETE FROM loss_streak_state WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM bot_trades WHERE user_id = ?").run(userId);
  db.prepare("DELETE FROM users WHERE id = ?").run(userId);
}

test("A: 0 loss -> NORMAL, gate allows at full stake", () => {
  const userId = makeTestUser("a");
  try {
    const state = getLossStreakState(userId, "TEST_ENGINE");
    assert.equal(state.state, "NORMAL");
    const gate = evaluateLossStreakGate(userId, "TEST_ENGINE");
    assert.equal(gate.allow, true);
    assert.equal(gate.stakeMultiplier, 1.0);
  } finally {
    cleanup(userId);
  }
});

test("B/C: 1 then 2 losses stay NORMAL (no PAUSED before the 3rd)", () => {
  const userId = makeTestUser("bc");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    assert.equal(getLossStreakState(userId, "TEST_ENGINE").state, "NORMAL");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const state = getLossStreakState(userId, "TEST_ENGINE");
    assert.equal(state.state, "NORMAL");
    assert.equal(state.lossStreakCount, 2);
  } finally {
    cleanup(userId);
  }
});

test("D: 3rd consecutive loss triggers PAUSED with a future resume_at", () => {
  const userId = makeTestUser("d");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const state = getLossStreakState(userId, "TEST_ENGINE");
    assert.equal(state.state, "PAUSED");
    assert.equal(state.lossStreakCount, 3);
    assert.ok(state.resumeAt !== null && state.resumeAt > Date.now());
  } finally {
    cleanup(userId);
  }
});

test("E: PAUSED before resume_at rejects the next signal", () => {
  const userId = makeTestUser("e");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const gate = evaluateLossStreakGate(userId, "TEST_ENGINE");
    assert.equal(gate.allow, false);
    assert.equal(gate.reason, "RISK_LOSS_STREAK");
  } finally {
    cleanup(userId);
  }
});

test("F: PAUSED after resume_at has elapsed transitions to RECOVERY", () => {
  const userId = makeTestUser("f");
  try {
    // Seed a PAUSED row directly with a resume_at already in the past —
    // simulates a real strategy latched hours/days ago.
    const now = Date.now();
    const pastLoss = now - 60 * 60_000;
    insertTrade(userId, "test", "TEST_ENGINE", "lost", pastLoss - 2000);
    insertTrade(userId, "test", "TEST_ENGINE", "lost", pastLoss - 1000);
    insertTrade(userId, "test", "TEST_ENGINE", "lost", pastLoss);
    getDb()
      .prepare(`
        INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, paused_at, resume_at, recovery_trades_used, last_loss_at, updated_at)
        VALUES (?, 'TEST_ENGINE', 'PAUSED', 3, ?, ?, 0, ?, ?)
      `)
      .run(userId, pastLoss, pastLoss + 1000, pastLoss, now);
    const gate = evaluateLossStreakGate(userId, "TEST_ENGINE");
    assert.equal(gate.allow, true);
    assert.equal(gate.stakeMultiplier, 0.5);
    assert.equal(getLossStreakState(userId, "TEST_ENGINE").state, "RECOVERY");
  } finally {
    cleanup(userId);
  }
});

test("G: RECOVERY win returns to NORMAL with streak reset to 0", () => {
  const userId = makeTestUser("g");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    // Force straight into RECOVERY without waiting on a real timer.
    getDb()
      .prepare("UPDATE loss_streak_state SET state = 'RECOVERY', recovery_trades_used = 0 WHERE user_id = ? AND strategy = ?")
      .run(userId, "TEST_ENGINE");
    const gateBefore = evaluateLossStreakGate(userId, "TEST_ENGINE");
    assert.equal(gateBefore.allow, true);
    assert.equal(gateBefore.stakeMultiplier, 0.5);

    recordTradeOutcome(userId, "TEST_ENGINE", "won");
    const state = getLossStreakState(userId, "TEST_ENGINE");
    assert.equal(state.state, "NORMAL");
    assert.equal(state.lossStreakCount, 0);
    assert.equal(state.recoveryTradesUsed, 0);
  } finally {
    cleanup(userId);
  }
});

test("H: RECOVERY loss escalates to streak 4 with a longer pause", () => {
  const userId = makeTestUser("h");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const pausedAfter3 = getLossStreakState(userId, "TEST_ENGINE");
    const pauseMs3 = pausedAfter3.resumeAt! - pausedAfter3.pausedAt!;

    getDb()
      .prepare("UPDATE loss_streak_state SET state = 'RECOVERY', recovery_trades_used = 0 WHERE user_id = ? AND strategy = ?")
      .run(userId, "TEST_ENGINE");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");

    const state = getLossStreakState(userId, "TEST_ENGINE");
    assert.equal(state.state, "PAUSED");
    assert.equal(state.lossStreakCount, 4);
    const pauseMs4 = state.resumeAt! - state.pausedAt!;
    assert.ok(pauseMs4 > pauseMs3, "4th-loss pause must be strictly longer than the 3rd-loss pause");
  } finally {
    cleanup(userId);
  }
});

test("I: rejected candidates never touch the streak (gate is read-only outside outcomes)", () => {
  const userId = makeTestUser("i");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const before = getLossStreakState(userId, "TEST_ENGINE").lossStreakCount;
    evaluateLossStreakGate(userId, "TEST_ENGINE");
    evaluateLossStreakGate(userId, "TEST_ENGINE");
    evaluateLossStreakGate(userId, "TEST_ENGINE");
    const after = getLossStreakState(userId, "TEST_ENGINE").lossStreakCount;
    assert.equal(after, before);
  } finally {
    cleanup(userId);
  }
});

test("J: multi-user isolation — identical strategy name, independent state", () => {
  const userA = makeTestUser("multiuser-a");
  const userB = makeTestUser("multiuser-b");
  try {
    recordTradeOutcome(userA, "SHARED_ENGINE", "lost");
    recordTradeOutcome(userA, "SHARED_ENGINE", "lost");
    recordTradeOutcome(userA, "SHARED_ENGINE", "lost");
    assert.equal(getLossStreakState(userA, "SHARED_ENGINE").state, "PAUSED");
    assert.equal(getLossStreakState(userB, "SHARED_ENGINE").state, "NORMAL");
  } finally {
    cleanup(userA);
    cleanup(userB);
  }
});

test("K: multi-strategy isolation for the same user", () => {
  const userId = makeTestUser("multistrat");
  try {
    recordTradeOutcome(userId, "STRAT_ONE", "lost");
    recordTradeOutcome(userId, "STRAT_ONE", "lost");
    recordTradeOutcome(userId, "STRAT_ONE", "lost");
    recordTradeOutcome(userId, "STRAT_TWO", "lost");
    assert.equal(getLossStreakState(userId, "STRAT_ONE").state, "PAUSED");
    assert.equal(getLossStreakState(userId, "STRAT_TWO").state, "NORMAL");
    assert.equal(getLossStreakState(userId, "STRAT_TWO").lossStreakCount, 1);
  } finally {
    cleanup(userId);
  }
});

test("L: restart simulation — PAUSED state restored unchanged on next process read", () => {
  const userId = makeTestUser("restart-paused");
  try {
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    recordTradeOutcome(userId, "TEST_ENGINE", "lost");
    const before = getLossStreakState(userId, "TEST_ENGINE");
    // Simulate a fresh process: the module's reconciled-pairs cache isn't
    // cleared here (single test process), but reconciliation is idempotent
    // — re-reading must return the exact same persisted state, not rebuild.
    const after = getLossStreakState(userId, "TEST_ENGINE");
    assert.deepEqual(after, before);
  } finally {
    cleanup(userId);
  }
});

test("M: feature flag OFF preserves the old permanent-latch behavior in evaluateRiskCheck", () => {
  const userId = makeTestUser("flag-off");
  setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
  try {
    const now = Date.now();
    insertTrade(userId, "test", "OLD_LATCH_ENGINE", "lost", now - 3000);
    insertTrade(userId, "test", "OLD_LATCH_ENGINE", "lost", now - 2000);
    insertTrade(userId, "test", "OLD_LATCH_ENGINE", "lost", now - 1000);
    const input = {
      userId, preset: "test" as any, strategyId: "OLD_LATCH_ENGINE", symbol: "TESTSYM",
      direction: "CALL" as const, confidenceScore: 80, currentEquity: 1000, currentBalance: 1000,
    };
    const result = evaluateRiskCheck(input);
    assert.equal(result.decision, "REJECTED");
    assert.equal(result.reason, "RISK_LOSS_STREAK");
    // Old behavior never recovers on its own — call again, still rejected.
    const result2 = evaluateRiskCheck(input);
    assert.equal(result2.decision, "REJECTED");
  } finally {
    setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
    cleanup(userId);
  }
});

test("N: AUTO_SHADOW is checked before the loss-streak circuit breaker and takes priority", () => {
  const userId = makeTestUser("auto-shadow");
  setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", true);
  const db = getDb();
  try {
    const now = Date.now();
    insertTrade(userId, "test", "SHADOWED_ENGINE", "lost", now - 3000);
    insertTrade(userId, "test", "SHADOWED_ENGINE", "lost", now - 2000);
    insertTrade(userId, "test", "SHADOWED_ENGINE", "lost", now - 1000);
    db.prepare(`
      INSERT INTO strategy_performance_drift (strategy, strategy_version, symbol, risk_state, risk_multiplier)
      VALUES ('SHADOWED_ENGINE', 'V1', 'TESTSYM', 'SHADOW', 0)
    `).run();
    const input = {
      userId, preset: "test" as any, strategyId: "SHADOWED_ENGINE", symbol: "TESTSYM",
      direction: "CALL" as const, confidenceScore: 80, currentEquity: 1000, currentBalance: 1000,
    };
    const result = evaluateRiskCheck(input);
    assert.equal(result.reason, "STRATEGY_AUTO_SHADOW");
    assert.notEqual(result.reason, "RISK_LOSS_STREAK");
  } finally {
    setFeatureFlag("RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED", false);
    db.prepare("DELETE FROM strategy_performance_drift WHERE strategy = 'SHADOWED_ENGINE'").run();
    cleanup(userId);
  }
});

test("O: reconciliation does NOT emit false-positive LOSS_STREAK_STATE_MISMATCH when streak=0 and stored retains historical last_loss_at", () => {
  const userId = makeTestUser("no-false-mismatch");
  const db = getDb();
  try {
    const now = Date.now();
    const oldLossAt = now - 60_000;
    const recentWinAt = now - 10_000;
    insertTrade(userId, "crash", "CRASH_NO_FALSE_MISMATCH", "lost", oldLossAt);
    insertTrade(userId, "crash", "CRASH_NO_FALSE_MISMATCH", "won", recentWinAt);
    db.prepare(`
      INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, last_loss_at, last_win_at, updated_at)
      VALUES (?, 'demo::CRASH_NO_FALSE_MISMATCH', 'NORMAL', 0, ?, ?, ?)
    `).run(userId, oldLossAt, recentWinAt, now);

    const state = getLossStreakState(userId, "CRASH_NO_FALSE_MISMATCH", "demo");
    assert.equal(state.state, "NORMAL");
    assert.equal(state.lossStreakCount, 0);

    const alerts = db.prepare(
      `SELECT COUNT(*) AS n FROM safety_alerts WHERE user_id = ? AND alert_type = 'LOSS_STREAK_STATE_MISMATCH'`,
    ).get(userId) as { n: number };
    assert.equal(alerts.n, 0, "must not fire mismatch alert when both stored and computed streaks are 0");
  } finally {
    db.prepare("DELETE FROM safety_alerts WHERE user_id = ?").run(userId);
    cleanup(userId);
  }
});

test("P: reconciliation STILL emits LOSS_STREAK_STATE_MISMATCH on real streak divergence", () => {
  const userId = makeTestUser("real-mismatch");
  const db = getDb();
  try {
    const now = Date.now();
    insertTrade(userId, "crash", "CRASH_REAL_MISMATCH", "lost", now - 20_000);
    insertTrade(userId, "crash", "CRASH_REAL_MISMATCH", "lost", now - 10_000);
    db.prepare(`
      INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, last_loss_at, updated_at)
      VALUES (?, 'demo::CRASH_REAL_MISMATCH', 'NORMAL', 0, NULL, ?)
    `).run(userId, now);

    const state = getLossStreakState(userId, "CRASH_REAL_MISMATCH", "demo");
    assert.equal(state.lossStreakCount, 2);

    const alerts = db.prepare(
      `SELECT COUNT(*) AS n FROM safety_alerts WHERE user_id = ? AND alert_type = 'LOSS_STREAK_STATE_MISMATCH'`,
    ).get(userId) as { n: number };
    assert.equal(alerts.n, 1, "must still alert on actual divergence");
  } finally {
    db.prepare("DELETE FROM safety_alerts WHERE user_id = ?").run(userId);
    cleanup(userId);
  }
});

test("Q/R/S: reconciliation STILL alerts when streak=0 hides corrupted timestamps or PAUSED/RECOVERY state", () => {
  const userQ = makeTestUser("corrupted-q");
  const userR = makeTestUser("corrupted-r");
  const userS = makeTestUser("corrupted-s");
  const db = getDb();
  try {
    const now = Date.now();
    // Q: zero trades in bot_trades (lastWinAt=null) but stored has non-null last_loss_at
    db.prepare(`
      INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, last_loss_at, last_win_at, updated_at)
      VALUES (?, 'demo::CORRUPT_NO_TRADES', 'NORMAL', 0, ?, NULL, ?)
    `).run(userQ, now - 5000, now);
    getLossStreakState(userQ, "CORRUPT_NO_TRADES", "demo");

    // R: stored.last_loss_at > lastWinAt
    insertTrade(userR, "crash", "CORRUPT_NEWER_LOSS", "won", now - 20_000);
    db.prepare(`
      INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, last_loss_at, last_win_at, updated_at)
      VALUES (?, 'demo::CORRUPT_NEWER_LOSS', 'NORMAL', 0, ?, ?, ?)
    `).run(userR, now - 5_000, now - 20_000, now);
    getLossStreakState(userR, "CORRUPT_NEWER_LOSS", "demo");

    // S: stored.state === 'PAUSED' with streak=0 and non-null last_loss_at
    insertTrade(userS, "crash", "CORRUPT_PAUSED_ZERO", "won", now - 10_000);
    db.prepare(`
      INSERT INTO loss_streak_state (user_id, strategy, state, loss_streak_count, paused_at, resume_at, last_loss_at, last_win_at, updated_at)
      VALUES (?, 'demo::CORRUPT_PAUSED_ZERO', 'PAUSED', 0, ?, ?, ?, ?, ?)
    `).run(userS, now - 20_000, now + 60_000, now - 20_000, now - 10_000, now);
    getLossStreakState(userS, "CORRUPT_PAUSED_ZERO", "demo");

    for (const [label, uid] of [["Q", userQ], ["R", userR], ["S", userS]] as const) {
      const alerts = db.prepare(
        `SELECT COUNT(*) AS n FROM safety_alerts WHERE user_id = ? AND alert_type = 'LOSS_STREAK_STATE_MISMATCH'`,
      ).get(uid) as { n: number };
      assert.equal(alerts.n, 1, `case ${label} must trigger LOSS_STREAK_STATE_MISMATCH`);
    }
  } finally {
    for (const uid of [userQ, userR, userS]) {
      db.prepare("DELETE FROM safety_alerts WHERE user_id = ?").run(uid);
      cleanup(uid);
    }
  }
});
