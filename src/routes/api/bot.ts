// Control endpoint for the SERVER auto-trader (bot-engine.server.ts) — the
// engine that keeps trading with the app closed / phone locked.
//
// A user can run up to three independent engines at once (2026-08-01):
// Default ("Multi"), Boom, Crash — each with its own bot_state row, own
// config, own risk caps (no shared/aggregate daily-loss cap by design; each
// preset's cap is independent, so worst-case exposure is the SUM of the
// three, not one shared number — a deliberate simplicity-over-safety choice
// made with the user, not an oversight).
import { createFileRoute } from "@tanstack/react-router";
import { getFullUserFromRequest } from "@/lib/auth.server";
import { getDb } from "@/lib/db.server";
import { getPresetRiskMetrics } from "@/lib/risk-manager.server";
import { getLossStreakStatesForPreset } from "@/lib/loss-streak-circuit-breaker.server";
import { getFunnelStats } from "@/lib/signal-funnel.server";
import { getFeatureFlags } from "@/lib/feature-flags.server";
import { getHourlyPerformanceHeatmap } from "@/lib/hourly-performance.server";
import { getDailyRiskSimulation } from "@/lib/daily-risk-simulation.server";
import { getAllStrategyHealthMetrics } from "@/lib/strategy-health.server";
import { executionMonitor } from "@/lib/execution-quality-monitor.server";
import { circuitBreaker } from "@/lib/global-circuit-breaker.server";
import {
  getAllTimeStats,
  getBotRuntime,
  getBotTrades,
  getOpenBotTrades,
  getBrokerBalances,
  getRecentPerformance,
  getTodayStats,
  loadBotConfig,
  startBotForUser,
  stopBotForUser,
  updateConfigForUser,
  getVisiblePresets,
  revalidateBoom900ContractForUser,
  ACTIVE_PRESETS,
  type Preset,
} from "@/lib/bot-engine.server";
import {
  activateStakeScalingTier,
  getStakeScalingEvidence,
  STAKE_SCALING_TIERS,
} from "@/lib/stake-scaling.server";
import { DEFAULT_CONFIG, type AutoTraderConfig } from "@/lib/signal-core";
import {
  BOOM_PRESET,
  BOOM900_PRESET,
  BOOM_V2_PRESET,
  CRASH_PRESET,
  CRASH500_PRESET,
  CRASH900_V2_PRESET,
  GOLD_PRESET,
  GOLD_V2_PRESET,
  LIQUIDITY_PRESET,
  LIQUIDITY_V2_PRESET,
  SCALPING_PRESET,
  SCALPING_V2_PRESET,
  VOL75_PRESET,
  RB100_PRESET,
  VOL50_PRESET,
  FLUX24_PRESET,
} from "@/lib/autotrader";

const PRESETS: Preset[] = [...ACTIVE_PRESETS];
const REPLACED_V1: Partial<Record<Preset, Preset>> = {
  boomv2: "boom",
  scalpingv2: "scalping",
  liquidityv2: "liquidity",
  goldv2: "gold",
};

function isGoldPreset(preset: Preset): boolean {
  return (
    preset === "gold" || preset === "goldv2" || preset === "liquidity" || preset === "liquidityv2"
  );
}

function presetFieldsFor(preset: Preset): Partial<AutoTraderConfig> {
  if (preset === "boom") return BOOM_PRESET;
  if (preset === "boom900") return BOOM900_PRESET;
  if (preset === "vol75") return VOL75_PRESET;
  if (preset === "rb100") return RB100_PRESET;
  if (preset === "vol50") return VOL50_PRESET;
  if (preset === "flux24") return FLUX24_PRESET;
  if (preset === "crash") return CRASH_PRESET;
  if (preset === "crash500") return CRASH500_PRESET;
  if (preset === "scalping") return SCALPING_PRESET;
  if (preset === "liquidity") return LIQUIDITY_PRESET;
  if (preset === "gold") return GOLD_PRESET;
  if (preset === "crash900") return CRASH900_V2_PRESET;
  if (preset === "boomv2") return BOOM_V2_PRESET;
  if (preset === "scalpingv2") return SCALPING_V2_PRESET;
  if (preset === "liquidityv2") return LIQUIDITY_V2_PRESET;
  if (preset === "goldv2") return GOLD_V2_PRESET;
  return DEFAULT_CONFIG;
}

type SharedStatusData = {
  featureFlags: ReturnType<typeof getFeatureFlags>;
  strategyHealth: ReturnType<typeof getAllStrategyHealthMetrics>;
  executionMetrics: ReturnType<typeof executionMonitor.getMetrics>;
  circuitBreaker: ReturnType<typeof circuitBreaker.getState>;
};

// Statements SQLite pré-compilés pour optimiser le temps de réponse de /api/bot (gain x5 à x10 sur la boucle de presets)
let stmtBotState: any = null;
let stmtLastBlock: any = null;
let stmtBlockedSignals: any = null;
let stmtAutoShadow: any = null;
let stmtShadowMetrics: any = null;

function getPreparedStatements() {
  if (!stmtBotState) {
    const db = getDb();
    stmtBotState = db.prepare("SELECT enabled, config FROM bot_state WHERE user_id = ? AND preset = ?");
    // A block is only current while no real trade has been taken since: once
    // the preset opens a position again, an older cooldown/risk-stop row is
    // history, not the preset's state (it kept showing "Pause sécurité" on a
    // preset that was actively trading).
    stmtLastBlock = db.prepare(
      `SELECT status, note, time FROM bot_trades
        WHERE user_id = ? AND preset = ? AND status IN ('risk-stop', 'cooldown', 'error')
          AND time > COALESCE((
            SELECT MAX(time) FROM bot_trades
             WHERE user_id = ? AND preset = ? AND status IN ('pending', 'open', 'won', 'lost', 'closed')
          ), 0)
        ORDER BY time DESC LIMIT 1`
    );
    stmtBlockedSignals = db.prepare(
      `SELECT COUNT(*) AS count FROM signal_rejections WHERE user_id = ? AND preset = ? AND time >= ?`
    );
    stmtAutoShadow = db.prepare(
      `SELECT 1 FROM strategy_performance_drift WHERE risk_state = 'SHADOW' AND strategy LIKE ? LIMIT 1`
    );
    stmtShadowMetrics = db.prepare(
      `SELECT COUNT(*) AS trades,
        COALESCE(SUM(CASE WHEN status IN ('won', 'lost') THEN 1 ELSE 0 END), 0) AS closedOutcomes,
        COALESCE(SUM(CASE WHEN status = 'won' THEN virtual_pnl ELSE 0 END), 0) AS grossWin,
        COALESCE(SUM(CASE WHEN status = 'lost' THEN ABS(virtual_pnl) ELSE 0 END), 0) AS grossLoss,
        COALESCE(AVG(CASE WHEN status IN ('won', 'lost') THEN r_multiple END), 0) AS expectancyR,
        COALESCE(SUM(CASE WHEN status IN ('won', 'lost') THEN virtual_pnl ELSE 0 END), 0) AS hypotheticalPnl,
        COALESCE(AVG(shadow_mae), 0) AS mae,
        COALESCE(AVG(shadow_mfe), 0) AS mfe
      FROM shadow_trades
      WHERE user_id = ? AND preset = ?
        AND block_reason IN ('RISK_LOSS_STREAK', 'RISK_DAILY_DD', 'STRATEGY_AUTO_SHADOW')`
    );
  }
  return { stmtBotState, stmtLastBlock, stmtBlockedSignals, stmtAutoShadow, stmtShadowMetrics };
}

function loadStatusForPreset(userId: number, preset: Preset, shared: SharedStatusData) {
  const stmts = getPreparedStatements();
  const state = stmts.stmtBotState!.get(userId, preset) as { enabled: number; config: string } | undefined;
  const runtime = getBotRuntime(userId, preset);
  const trades = getBotTrades(userId, preset, 20);
  const savedConfig = loadBotConfig(userId, preset);
  const mode: "demo" | "live" = savedConfig?.mode === "live" ? "live" : "demo";

  const today = getTodayStats(userId, preset, mode);
  const allTime = getAllTimeStats(userId, preset, mode);
  const now = Date.now();

  const lastBlock = stmts.stmtLastBlock!.get(userId, preset, userId, preset) as { status: string; note: string | null; time: number } | undefined;
  const blockedSignals = (
    stmts.stmtBlockedSignals!.get(userId, preset, now - 24 * 60 * 60_000) as { count: number }
  ).count;
  const autoShadow = stmts.stmtAutoShadow!.get(`${preset.toUpperCase()}%`);
  const shadowMetrics = stmts.stmtShadowMetrics!.get(userId, preset) as {
    trades: number;
    closedOutcomes: number;
    grossWin: number;
    grossLoss: number;
    expectancyR: number;
    hypotheticalPnl: number;
    mae: number;
    mfe: number;
  };
  // Funnel counters pre-date per-user attribution. They describe the preset
  // engine's production activity, while rejects/shadow/trades above remain
  // strictly scoped to this user.
  const funnelToday = getFunnelStats(preset).reduce(
    (total, row) => ({
      scans: total.scans + row.scans,
      setups: total.setups + row.setups,
      validSignals: total.validSignals + row.validSignals,
      riskApproved: total.riskApproved + row.riskApproved,
      executedTrades: total.executedTrades + row.executedTrades,
    }),
    { scans: 0, setups: 0, validSignals: 0, riskApproved: 0, executedTrades: 0 },
  );
  const phase2Cohort = getDailyRiskSimulation(userId, preset).reduce(
    (best, cohort) => (cohort.outcomes > best.outcomes ? cohort : best),
    { outcomes: 0, eligible: false },
  );
  const brokerRequired = preset === "liquidity" && !!state?.enabled && !runtime.running;
  const operationalStatus = !state?.enabled
    ? "DISABLED"
    : shared.circuitBreaker.isActive
      ? "PAUSED"
      : brokerRequired
      ? "BROKER_CONFIGURATION_REQUIRED"
      : autoShadow
        ? "AUTO_SHADOW"
        : runtime.pausedUntil && runtime.pausedUntil > now
          ? "PAUSED"
          : lastBlock?.status === "cooldown"
            ? "COOLDOWN"
            : "ACTIVE";

  return {
    enabled: !!state?.enabled,
    running: runtime.running,
    mode,
    savedConfig,
    pausedUntil: runtime.pausedUntil,
    lastScan: runtime.lastScan,
    lastError: runtime.lastError,
    todayPnl: today.pnl,
    todayFloatingLoss: today.floatingLoss,
    todayRiskPnl: today.riskPnl,
    todayCount: today.count,
    todayWins: today.wins,
    todayLosses: today.losses,
    todayTotalWon: today.totalWon,
    todayTotalLost: today.totalLost,
    trades,
    openTrades: getOpenBotTrades(userId, preset),
    allTimeStats: allTime,
    riskMetrics: getPresetRiskMetrics(userId, preset),
    lossStreakState: getLossStreakStatesForPreset(userId, preset, mode),
    funnelStats: getFunnelStats(preset),
    featureFlags: shared.featureFlags,
    hourlyPerformance: getHourlyPerformanceHeatmap(preset),
    strategyHealth: shared.strategyHealth,
    executionMetrics: shared.executionMetrics,
    circuitBreaker: shared.circuitBreaker,
    operationalStatus,
    blockReason:
      (shared.circuitBreaker.isActive ? `KILL_SWITCH: ${shared.circuitBreaker.reason ?? "actif"}` : null) ?? runtime.lastError ??
      (brokerRequired
        ? "OANDA_NOT_CONFIGURED"
        : autoShadow
          ? "STRATEGY_AUTO_SHADOW"
          : (lastBlock?.note ?? null)),
    blockedSince: lastBlock?.time ?? null,
    expectedReleaseAt:
      runtime.pausedUntil && runtime.pausedUntil > now ? runtime.pausedUntil : null,
    signalsBlockedCount: blockedSignals,
    funnelToday,
    shadowMetrics: {
      trades: shadowMetrics.trades,
      closedOutcomes: shadowMetrics.closedOutcomes,
      phase2CohortOutcomes: phase2Cohort.outcomes,
      phase2Eligible: phase2Cohort.eligible,
      phase2Remaining: Math.max(0, 20 - phase2Cohort.outcomes),
      hypotheticalPnl: shadowMetrics.hypotheticalPnl,
      profitFactor:
        shadowMetrics.grossLoss > 0
          ? shadowMetrics.grossWin / shadowMetrics.grossLoss
          : shadowMetrics.grossWin > 0
            ? null
            : 0,
      expectancyR: shadowMetrics.expectancyR,
      mae: shadowMetrics.mae,
      mfe: shadowMetrics.mfe,
    },
  };
}

function applyVol75QuantCalibration(userId: number): void {
  const db = getDb();
  const row = db
    .prepare("SELECT config, enabled FROM bot_state WHERE user_id = ? AND preset = 'vol75'")
    .get(userId) as { config: string; enabled: number } | undefined;
  if (!row) return;
  const current = JSON.parse(row.config) as AutoTraderConfig;
  const isAlreadyCalibrated =
    current.stakeUsd === 5 &&
    current.takeProfitPctOfStake === 20 &&
    current.stopLossPctOfStake === 30 &&
    current.minConfidence === 68 &&
    current.multiplierLevel === 50 &&
    current.maxTradesPerDay === 4 &&
    row.enabled === 1;

  if (isAlreadyCalibrated) return;

  const next: AutoTraderConfig = {
    ...current,
    mode: "demo",
    stakeMode: "fixed",
    stakeUsd: 5.0,
    instrumentType: "multiplier",
    multiplierLevel: 50,
    takeProfitPctOfStake: 20, // +20% of $5 = +$1.00 net profit target
    stopLossPctOfStake: 30,   // -30% of $5 = -$1.50 risk (1.5% on $100 account)
    minConfidence: 68,        // Calibrated down from 70/80 to allow strong setups to execute
    minTfAgreement: 3,        // 3-timeframe consensus (M1 + M5 + M15)
    maxTradesPerDay: 4,       // Strictly quality over quantity, low frequency
    maxConsecutiveLosses: 2,  // Hard pause on 2 consecutive losses
    maxDailyLossUsd: 4.0,     // Daily circuit breaker at $4 max
    cooldownMinutes: 45,      // 45 min cooldown after streak loss
    maxOpenPositions: 1,
    maxSimultaneousTrades: 1,
    symbols: ["1HZ75V"],
    excludedSymbols: [],
    enabled: true,
  };

  db.prepare(
    "UPDATE bot_state SET enabled = 1, config = ?, paused_until = NULL, updated_at = unixepoch() WHERE user_id = ? AND preset = 'vol75'",
  ).run(JSON.stringify(next), userId);

  db.prepare(
    "INSERT INTO user_configs (user_id, preset, config, updated_at) VALUES (?, 'vol75', ?, unixepoch()) ON CONFLICT(user_id, preset) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at",
  ).run(userId, JSON.stringify(next));

  db.prepare(
    "UPDATE bot_state SET enabled = 0, updated_at = unixepoch() WHERE user_id = ? AND preset = 'crash'",
  ).run(userId);
  stopBotForUser(userId, "crash", "Désactivé au profit de Vol75 calibré");

  updateConfigForUser(userId, "vol75", next, userId, "user");
  void startBotForUser(userId, "vol75", next).catch(() => {});
  console.log(`[Quant Calibration] Vol75 calibré avec succès pour user ${userId}: Stake=$5, Mult=50x, TP=+$1.00 (+20%), SL=-$1.50 (-30%), minConf=68%, minTf=3`);
}

export const Route = createFileRoute("/api/bot")({
  server: {
    handlers: {
      // Status + recent trades for all three presets, plus shared broker balances.
      GET: async ({ request }) => {
        const user = await getFullUserFromRequest(request);
        if (!user) return json({ error: "Non authentifié" }, 401);

        if (user.id === 4) {
          applyVol75QuantCalibration(user.id);
        }

        const shared: SharedStatusData = {
          featureFlags: getFeatureFlags(),
          strategyHealth: getAllStrategyHealthMetrics(),
          executionMetrics: executionMonitor.getMetrics(),
          circuitBreaker: circuitBreaker.getState(),
        };
        const presets = Object.fromEntries(
          PRESETS.map((p) => [p, loadStatusForPreset(user.id, p, shared)]),
        );
        const brokerBalances = await getBrokerBalances(user.id);

        // Every preset's status is still returned in full above, whatever
        // visiblePresets says — it only drives which MOBILE tabs the
        // Auto-Trader renders, never what the server computes or trades.
        return json({ presets, brokerBalances, visiblePresets: getVisiblePresets(user.id) });
      },

      // start / stop / reset, always scoped to one preset.
      POST: async ({ request }) => {
        const user = await getFullUserFromRequest(request);
        if (!user) return json({ error: "Non authentifié" }, 401);

        const body = (await request.json().catch(() => ({}))) as {
          action?:
            | "start"
            | "stop"
            | "reset"
            | "update"
            | "revalidate-contract"
            | "approve-stake-tier";
          preset?: Preset;
          config?: Partial<AutoTraderConfig>;
          tier?: number;
        };

        if (!PRESETS.includes(body.preset as Preset)) {
          return json({ error: "Preset inconnu." }, 400);
        }
        const preset = body.preset as Preset;

        if (body.action === "revalidate-contract") {
          if (preset !== "boom900") return json({ error: "Revalidation réservée à Boom900." }, 400);
          try {
            return json({
              ok: true,
              preset,
              validation: await revalidateBoom900ContractForUser(user.id),
            });
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
        }

        if (body.action === "approve-stake-tier") {
          const tier = body.tier;
          if (!STAKE_SCALING_TIERS.includes(tier as (typeof STAKE_SCALING_TIERS)[number])) {
            return json({ error: "Palier invalide.", code: "INVALID_STAKE_TIER" }, 400);
          }
          const config = loadBotConfig(user.id, preset) ?? {
            ...DEFAULT_CONFIG,
            ...presetFieldsFor(preset),
          };
          try {
            const evidence = getStakeScalingEvidence(user.id, preset);
            const approval = activateStakeScalingTier({
              userId: user.id,
              preset,
              tier: tier as (typeof STAKE_SCALING_TIERS)[number],
              config,
              evidence,
            });
            return json({ ok: true, preset, approval, evidence });
          } catch (error) {
            return json(
              { error: (error as Error).message, code: "STAKE_SCALING_NOT_APPROVED" },
              409,
            );
          }
        }

        if (body.action === "start") {
          // Config: on reprend la config sauvegardée en DB pour CE preset (via
          // loadBotConfig qui fusionne avec DEFAULT_CONFIG) puis on override
          // avec les champs que l'utilisateur peut ajuster au démarrage (mise,
          // mode). Un preset jamais démarré repart des valeurs canoniques du
          // preset (BOOM_PRESET/CRASH_PRESET/DEFAULT_CONFIG).
          const requested = body.config ?? {};
          const stakeUsd =
            preset === "boom900"
              ? clamp(Number(requested.stakeUsd) || 0.9, 0.1, 0.9)
              : clamp(Number(requested.stakeUsd) || DEFAULT_CONFIG.stakeUsd, 1, 1000);
          const savedConfig = loadBotConfig(user.id, preset) ?? {
            ...DEFAULT_CONFIG,
            ...presetFieldsFor(preset),
          };
          // Plancher : une mise relevée sans relever maxDailyLossUsd en même
          // temps piège le bot après ~1 perte (constaté en prod : mise $18 vs
          // plafond $15, pause jusqu'à minuit après une seule perte normale —
          // même classe d'incohérence que le trailing stop du preset Boom,
          // voir le commentaire sur BOOM_PRESET.trailingStopMinPeakUsd). Le
          // plafond doit couvrir au moins maxConsecutiveLosses pertes à mise
          // pleine, sinon une série normale — pas une dérive — tue la journée.
          const lossFloor =
            stakeUsd * (savedConfig.maxConsecutiveLosses || DEFAULT_CONFIG.maxConsecutiveLosses);
          const maxDailyLossUsd = clamp(
            Math.max(
              Number(requested.maxDailyLossUsd) || DEFAULT_CONFIG.maxDailyLossUsd,
              lossFloor,
            ),
            1,
            500,
          );
          // Scalping never trades real money — it's an isolated experiment
          // (see SCALPING_PRESET's header comment), forced back to demo
          // server-side regardless of what's requested, not just defaulted
          // client-side where a stale draft could slip through.
          const mode =
            preset === "boom" ||
            preset === "boom900" ||
            preset === "vol75" ||
            preset === "rb100" ||
            preset === "vol50" ||
            preset === "flux24" ||
            preset === "crash" || preset === "crash500" ||
            preset === "scalping" ||
            preset === "liquidity" ||
            preset === "gold" ||
            preset === "crash900" ||
            preset.endsWith("v2")
              ? "demo"
              : requested.mode === "live"
                ? "live"
                : "demo";
          const config: AutoTraderConfig = {
            ...savedConfig,
            stakeUsd,
            maxDailyLossUsd,
            mode,
            ...(isGoldPreset(preset)
              ? preset === "gold"
                ? {
                    newsFilter: true,
                    broker: "deriv",
                    enableDeriv: true,
                    enableOanda: false,
                    instrumentType: "multiplier",
                  }
                : {
                    newsFilter: true,
                    broker: "oanda",
                    enableOanda: true,
                    enableDeriv: false,
                    instrumentType: "multiplier",
                  }
              : {}),
          };
          try {
            await startBotForUser(user.id, preset, config);
            // A V2 is a separate hypothesis, not an extra source of exposure.
            // Stop its predecessor's scan only after V2 successfully starts.
            // stopBotForUser deliberately keeps a currently open position
            // subscribed until closure, so no position is orphaned.
            const predecessor = REPLACED_V1[preset];
            if (predecessor)
              stopBotForUser(user.id, predecessor, `Remplacé par ${preset} pour validation isolée`);
          } catch (e) {
            return json({ error: (e as Error).message }, 400);
          }
          return json({
            ok: true,
            running: true,
            preset,
            mode,
            maxDailyLossUsd,
            adjustedLossCap:
              maxDailyLossUsd !==
              clamp(Number(requested.maxDailyLossUsd) || DEFAULT_CONFIG.maxDailyLossUsd, 1, 500),
          });
        }

        if (body.action === "stop") {
          stopBotForUser(user.id, preset, "Arrêté manuellement par l'utilisateur");
          return json({ ok: true, running: false, preset });
        }

        if (body.action === "update") {
          const current = loadBotConfig(user.id, preset) ?? {
            ...DEFAULT_CONFIG,
            ...presetFieldsFor(preset),
          };
          const next: AutoTraderConfig = { ...current, ...(body.config ?? {}) };
          // Defense-in-depth: body.config is untyped request input, so a stale
          // client could still send "simulation" even though TradingMode no
          // longer allows it at compile time.
          if ((next.mode as string) === "simulation") next.mode = "demo";
          if (
            preset === "boom" ||
            preset === "boom900" ||
            preset === "vol75" ||
            preset === "rb100" ||
            preset === "vol50" ||
            preset === "flux24" ||
            preset === "crash" || preset === "crash500" ||
            preset === "scalping" ||
            preset === "liquidity" ||
            preset === "gold" ||
            preset === "crash900" ||
            preset.endsWith("v2")
          )
            next.mode = "demo"; // experimental presets never use real money
          if (isGoldPreset(preset)) {
            next.newsFilter = true;
            next.broker = preset === "gold" ? "deriv" : "oanda";
            next.enableOanda = preset !== "gold";
            next.enableDeriv = preset === "gold";
            next.instrumentType = "multiplier";
          }
          const increasesFrequency =
            Number(next.maxOpenPositions ?? 0) > Number(current.maxOpenPositions ?? 0) ||
            Number(next.maxSimultaneousTrades ?? 0) > Number(current.maxSimultaneousTrades ?? 0);
          if (increasesFrequency) {
            const recent = getRecentPerformance(user.id, preset, 100);
            if (recent.trades === 100 && recent.profitFactor < 1) {
              return json(
                {
                  error: `Augmentation refusée : les 100 derniers trades ${preset} ont un profit factor de ${recent.profitFactor.toFixed(2)} et une espérance de ${recent.expectancy >= 0 ? "+" : ""}$${recent.expectancy.toFixed(2)}.`,
                  code: "NEGATIVE_RECENT_EDGE",
                  recent,
                },
                409,
              );
            }
          }
          // Seed with the pre-change configuration so updateConfigForUser can
          // detect and reject an unapproved stake-tier increase even on a
          // preset that has never been persisted before.
          getDb()
            .prepare(
              `
            INSERT INTO bot_state (user_id, preset, enabled, config, updated_at)
            VALUES (?, ?, 0, ?, unixepoch())
            ON CONFLICT(user_id, preset) DO NOTHING
          `,
            )
            .run(user.id, preset, JSON.stringify(current));
          updateConfigForUser(user.id, preset, next);
          return json({ ok: true, preset, config: next });
        }

        // Reset this ONE preset's config back to its canonical values —
        // replaces the old cross-preset "switch" action now that all three
        // run independently. Money fields (stake/cap/mode) and per-account
        // curation (excludedSymbols/minConfidence/maxConfidence — see
        // /api/admin/user-config) are deliberately preserved, same guarantee
        // as before: a preset reset must never silently move money settings
        // or wipe out an admin-tuned override (bug found in prod 2026-08-01:
        // BOOM600 retraded, minConfidence dropped 80→55 after exactly this
        // kind of reset with no preservation).
        if (body.action === "reset") {
          const current = loadBotConfig(user.id, preset) ?? { ...DEFAULT_CONFIG };
          const {
            stakeUsd,
            maxDailyLossUsd,
            mode,
            symbolMode,
            symbols,
            excludedSymbols,
            minConfidence,
            maxConfidence,
            minTfAgreement,
            maxSimultaneousTrades,
            maxOpenPositions,
          } = current;
          const next: AutoTraderConfig = {
            ...current,
            ...presetFieldsFor(preset),
            stakeUsd,
            maxDailyLossUsd,
            // never real money — see SCALPING_PRESET/LIQUIDITY_PRESET/GOLD_PRESET; the "start" and
            // "update" actions and /api/admin/user-config's resetToCanonical all gate
            // these presets the same way, this one had only checked scalping.
            mode:
              preset === "boom" ||
              preset === "boom900" ||
              preset === "vol75" ||
              preset === "rb100" ||
              preset === "vol50" ||
            preset === "flux24" ||
              preset === "crash" || preset === "crash500" ||
              preset === "scalping" ||
              preset === "liquidity" ||
              preset === "gold" ||
              preset === "crash900" ||
              preset.endsWith("v2")
                ? "demo"
                : mode,
            symbolMode,
            symbols,
            excludedSymbols,
            minConfidence,
            maxConfidence,
            minTfAgreement,
            maxSimultaneousTrades,
            maxOpenPositions,
            ...(isGoldPreset(preset)
              ? preset === "gold"
                ? {
                    newsFilter: true,
                    broker: "deriv",
                    enableDeriv: true,
                    enableOanda: false,
                    instrumentType: "multiplier",
                  }
                : {
                    newsFilter: true,
                    broker: "oanda",
                    enableOanda: true,
                    enableDeriv: false,
                    instrumentType: "multiplier",
                  }
              : {}),
          };

          // updateConfigForUser only UPDATEs — a preset never started has no
          // bot_state row yet, so the reset would silently no-op.
          getDb()
            .prepare(
              `
            INSERT INTO bot_state (user_id, preset, enabled, config, updated_at) VALUES (?, ?, 0, ?, unixepoch())
            ON CONFLICT(user_id, preset) DO NOTHING
          `,
            )
            .run(user.id, preset, JSON.stringify(next));
          updateConfigForUser(user.id, preset, next);
          return json({ ok: true, preset, config: next });
        }

        if (body.action === "execute") {
          const { symbol, direction, stake, durationMinutes } = body as {
            symbol?: string;
            direction?: string;
            stake?: number;
            durationMinutes?: number;
          };
          if (!symbol || !direction) {
            return json({ error: "symbol et direction requis." }, 400);
          }
          const stakeUsd = Number(stake) > 0 ? Number(stake) : 25;
          const duration = Number(durationMinutes) >= 1 ? Number(durationMinutes) : 5;

          const { forceTradeForUser, startBotForUser } = await import("@/lib/bot-engine.server");

          try {
            const log = await forceTradeForUser(user.id, preset, {
              symbol,
              direction: direction as "CALL" | "PUT" | "MULTUP" | "MULTDOWN",
              stake: stakeUsd,
              durationMinutes: duration,
            });
            return json({ ok: true, trade: log });
          } catch (e) {
            // Engine not running yet — start it and execute
            const currentConfig = loadBotConfig(user.id, preset) ?? { ...DEFAULT_CONFIG, ...presetFieldsFor(preset), stakeUsd };
            await startBotForUser(user.id, preset, currentConfig);
            await new Promise((r) => setTimeout(r, 800));
            const log = await forceTradeForUser(user.id, preset, {
              symbol,
              direction: direction as "CALL" | "PUT" | "MULTUP" | "MULTDOWN",
              stake: stakeUsd,
              durationMinutes: duration,
            });
            return json({ ok: true, trade: log });
          }
        }

        return json({ error: "action start|stop|reset|update|execute requise" }, 400);
      },
    },
  },
});

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
