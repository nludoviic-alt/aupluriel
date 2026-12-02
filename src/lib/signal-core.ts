// Pure trading logic shared by the BROWSER engine (autotrader.ts) and the
// SERVER engine (bot-engine.server.ts). Nothing here may touch localStorage,
// WebSocket, window or any other environment-specific API — both engines must
// produce identical decisions from identical inputs.

import { generateSignal } from "./indicators";
import type { GeneratedSignal, SignalComponent } from "./indicators";
import { isSessionActive, SESSION_HOURS, type TradingSession } from "./trading-sessions";
export { currentActiveSessions, SESSION_HOURS, type TradingSession } from "./trading-sessions";

// ─── Sessions ─────────────────────────────────────────────────────────────────

// ─── Contract availability on the Deriv Options Trading API ──────────────────
// - crypto (cry*): MULTIPLIER contracts only — CALL/PUT rise/fall unavailable
// - Boom/Crash (BOOM*/CRASH*): no CALL/PUT either
// - forex/commodities (frx*): CALL/PUT from 15 minutes, session-bound
// - stock indices (OTC_*): CALL/PUT 15m→1h, only during exchange hours
// - synthetic indices (R_*, 1HZ*, JD*, stpRNG, RDBULL/RDBEAR): from 15s, 24/7

/** True when the symbol supports CALL/PUT contracts (what the bot trades). */
export function isCallPutAvailable(symbol: string): boolean {
  return !symbol.startsWith("cry") && !symbol.startsWith("BOOM") && !symbol.startsWith("CRASH");
}

/** Symbols retired from every execution path after a production review.
 * Historical journal rows remain readable, but no automatic or manual order
 * may be created for them, even from a stale saved configuration. */
export const DISABLED_TRADING_SYMBOLS = new Set([
  "BOOM500",
  "BOOM600",
  "BOOM900",
  "BOOM1000",
  "CRASH500",
  "OTC_GDAXI",
]);

export function isTradingSymbolDisabled(symbol: string): boolean {
  return DISABLED_TRADING_SYMBOLS.has(symbol);
}

/**
 * Returns the instrument type for a given symbol, honoring per-symbol overrides.
 * Crypto symbols default to multiplier, everything else defaults to the global
 * instrumentType — unless an explicit override is set.
 */
export function getInstrumentForSymbol(
  symbol: string,
  config: AutoTraderConfig,
): "binary" | "multiplier" {
  if (config.symbolInstrumentOverrides && config.symbolInstrumentOverrides[symbol]) {
    return config.symbolInstrumentOverrides[symbol];
  }
  // Auto-detect: crypto and Boom/Crash can only be multiplier (no Rise/Fall
  // on Deriv for either — confirmed live for Boom 1000, whose Rise/Fall tab
  // doesn't even exist, only Multipliers), forex/commodity can be either.
  if (
    (symbol.startsWith("cry") || symbol.startsWith("BOOM") || symbol.startsWith("CRASH")) &&
    config.instrumentType === "binary"
  ) {
    return "multiplier";
  }
  return config.instrumentType;
}

/**
 * True when the symbol can be traded with the given instrument type.
 * Crypto is Multiplier-only on the Deriv Options API — the old blanket
 * isCallPutAvailable() gate wrongly kept BTC/ETH out of the scan even after
 * Multiplier became the default instrument, which also cost the bot its only
 * 24/7 non-synthetic markets (forex sleeps outside London/NY sessions).
 * Stock indices (OTC_*) are the opposite case: Deriv offers them as CALL/PUT
 * but never as Multiplier — falling through to isCallPutAvailable() here
 * used to say "yes" for Multiplier mode too, so the bot would scan, signal,
 * and attempt real orders on OTC_* that Deriv always rejects with "Trading
 * is not offered for this duration" (a wasted cycle, not a loss, but a
 * symbol that can never actually fill in Multiplier mode).
 * Boom/Crash (symbols starting with BOOM or CRASH) is the same case as
 * crypto — Multiplier-only — so it needs the same explicit branch instead
 * of falling through to isCallPutAvailable(), which would say "not
 * tradeable" for either mode.
 */
export function isSymbolTradeable(
  symbol: string,
  instrumentType: "binary" | "multiplier",
): boolean {
  if (isTradingSymbolDisabled(symbol)) return false;
  if (symbol.startsWith("cry")) return instrumentType === "multiplier";
  if (symbol.startsWith("BOOM") || symbol.startsWith("CRASH"))
    return instrumentType === "multiplier";
  if (symbol.startsWith("OTC_") && instrumentType === "multiplier") return false;
  return isCallPutAvailable(symbol);
}

/** Minimum CALL/PUT contract duration (minutes) allowed for this symbol. */
export function minContractMinutes(symbol: string): number {
  return symbol.startsWith("frx") || symbol.startsWith("OTC_") ? 15 : 5;
}

/** Symbols that trade around the clock (no session/news filtering needed). */
export function is24x7Symbol(symbol: string): boolean {
  return !symbol.startsWith("frx") && !symbol.startsWith("OTC_") && !symbol.startsWith("WLD");
}

// Stock indices only trade during their home exchange's hours — approximated
// by the matching forex session window (backstop: Deriv rejects with
// MarketIsClosed if we're off).
export const INDEX_HOME_SESSION: Record<string, TradingSession> = {
  OTC_N225: "asia",
  OTC_HSI: "asia",
  OTC_AS51: "asia",
  OTC_FTSE: "london",
  OTC_GDAXI: "london",
  OTC_FCHI: "london",
  OTC_AEX: "london",
  OTC_SSMI: "london",
  OTC_SX5E: "london",
  OTC_SPC: "newyork",
  OTC_DJI: "newyork",
  OTC_NDX: "newyork",
};

/**
 * Deriv's OTC_NDX contract has a narrower daily trading window than the
 * generic New York forex session.  Treating the whole 12:00–21:00 UTC session
 * as open caused rejected buy requests after its 20:00 UTC close (the broker
 * reports the next opening at 06:00 UTC).  This is an execution guard, not a
 * signal filter: an unavailable market must never become a journal `error`.
 */
const INDEX_UTC_HOURS: Partial<Record<string, { open: number; close: number }>> = {
  OTC_NDX: { open: 6, close: 20 },
};

function isWithinUtcHours(open: number, close: number): boolean {
  const now = new Date();
  const day = now.getUTCDay();
  // The broker is closed over the weekend for these exchange-backed indices.
  if (day === 0 || day === 6) return false;
  const utcMins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return utcMins >= open * 60 && utcMins < close * 60;
}

export function isInTradingSession(
  sessions: TradingSession[],
  symbol: string,
  edgeMinutes = 0,
): boolean {
  // Crypto MARKETS trade 24/7, but this bot's crypto edge doesn't: live
  // results split sharply by session — trades opened 21h-02h UTC (forex
  // sessions closed, thin flow, indicator signals over noise) account for
  // the bulk of realized losses, while London/NY hours sit near break-even.
  // So crypto follows the configured session windows like forex does.
  if (symbol.startsWith("cry")) return sessions.some((s) => isSessionActive(s, edgeMinutes));

  // Synthetic indices are genuinely sessionless (RNG-generated) — no filter.
  if (is24x7Symbol(symbol)) return true;

  // Stock indices: their home exchange must be open AND enabled in the config
  const home = INDEX_HOME_SESSION[symbol];
  if (home) {
    const hours = INDEX_UTC_HOURS[symbol];
    return (
      sessions.includes(home) &&
      isSessionActive(home, edgeMinutes) &&
      (!hours || isWithinUtcHours(hours.open, hours.close))
    );
  }

  return sessions.some((s) => isSessionActive(s, edgeMinutes));
}

/**
 * Audit production complet (2026-12-01, 3 712 trades fermés démo) :
 * Les 7 créneaux UTC ci-dessous concentrent -919.89$ de pertes nettes avec un
 * Profit Factor entre 0.44 et 0.74 (04h: -$162.75 PF 0.44, 11h: -$188.45 PF 0.44,
 * 12h: -$89.36 PF 0.74, 13h: -$104.92 PF 0.71, 14h: -$196.29 PF 0.55,
 * 19h: -$87.80 PF 0.45, 23h: -$90.31 PF 0.55).
 * Les heures précédemment bloquées sur un ancien sous-échantillon — 07h (+$65.11 PF 1.19),
 * 08h (+$191.11 PF 2.01, 2e meilleure heure + ouverture Londres) et 16h (+$16.39 PF 1.13) —
 * sont débloquées.
 * S'applique aussi aux indices synthétiques 24/7 lorsque hourlyEdgeFilter est activé.
 */
export const TOXIC_UTC_HOURS: readonly number[] = [4, 11, 12, 13, 14, 19, 23];

export function isToxicUtcHour(hourUtc: number): { blocked: boolean; reason?: string } {
  if (TOXIC_UTC_HOURS.includes(hourUtc)) {
    return {
      blocked: true,
      reason: `Créneau horaire toxique bloqué (${String(hourUtc).padStart(2, "0")}h UTC — PF historique <= 0.74)`,
    };
  }
  return { blocked: false };
}

/**
 * Coffre-Fort Journalier (Daily Profit Vault & Ratchet) — Objectif +50$/jour :
 * - À partir de +25$ de pic journalier : plancher verrouillé à +15$ acquis.
 * - À partir de +40$ de pic journalier : plancher verrouillé à +30$ acquis.
 * - À partir de +50$ (ou targetUsd) : objectif journalier atteint, verrouillage complet jusqu'à 00:00 UTC.
 */
export interface DailyProfitVaultVerdict {
  locked: boolean;
  reason?: string;
  tier: "NONE" | "RATCHET_15" | "RATCHET_30" | "TARGET_REACHED";
  floorUsd: number | null;
  targetUsd: number;
}

export function evaluateDailyProfitVault(
  currentDailyPnl: number,
  peakDailyPnl: number,
  targetUsd = 50,
): DailyProfitVaultVerdict {
  const effectiveTarget = targetUsd > 0 ? targetUsd : 50;
  const effectivePeak = Math.max(currentDailyPnl, peakDailyPnl);

  if (currentDailyPnl >= effectiveTarget) {
    return {
      locked: true,
      tier: "TARGET_REACHED",
      floorUsd: effectiveTarget,
      targetUsd: effectiveTarget,
      reason: `🎯 Objectif journalier atteint (+$${currentDailyPnl.toFixed(2)} / +$${effectiveTarget.toFixed(2)}) — gains verrouillés jusqu'à 00:00 UTC`,
    };
  }

  if (effectivePeak >= 40) {
    const floorUsd = 30;
    if (currentDailyPnl <= floorUsd) {
      return {
        locked: true,
        tier: "RATCHET_30",
        floorUsd,
        targetUsd: effectiveTarget,
        reason: `🔒 Coffre-Fort Journalier : pic +$${effectivePeak.toFixed(2)} -> plancher +$${floorUsd.toFixed(2)} touché (+$${currentDailyPnl.toFixed(2)} sécurisés jusqu'à 00:00 UTC)`,
      };
    }
    return {
      locked: false,
      tier: "RATCHET_30",
      floorUsd,
      targetUsd: effectiveTarget,
    };
  }

  if (effectivePeak >= 25) {
    const floorUsd = 15;
    if (currentDailyPnl <= floorUsd) {
      return {
        locked: true,
        tier: "RATCHET_15",
        floorUsd,
        targetUsd: effectiveTarget,
        reason: `🔒 Coffre-Fort Journalier : pic +$${effectivePeak.toFixed(2)} -> plancher +$${floorUsd.toFixed(2)} touché (+$${currentDailyPnl.toFixed(2)} sécurisés jusqu'à 00:00 UTC)`,
      };
    }
    return {
      locked: false,
      tier: "RATCHET_15",
      floorUsd,
      targetUsd: effectiveTarget,
    };
  }

  return {
    locked: false,
    tier: "NONE",
    floorUsd: null,
    targetUsd: effectiveTarget,
  };
}

/**
 * Filtre granulaire SYMBOL + STRATEGY + HOUR_UTC.
 * Ne bloque JAMAIS un symbole ou un synthétique de manière globale/aveugle.
 * Exige un échantillon statistique suffisant (sample >= 30 trades sur ce combiné exact)
 * ET un Profit Factor < 0.80 avant d'appliquer une pause horaire ciblée.
 */
export function isGranularHourBlocked(
  preset: string,
  symbol: string,
  hourUtc: number,
  minSample = 30,
): { blocked: boolean; reason?: string } {
  try {
    // Import lazy pour éviter que signal-core ne soit pas bundlable en client
    const { getDb } = require("./db.server") as typeof import("./db.server");
    const row = getDb()
      .prepare(
        `
      SELECT COUNT(*) as count,
             SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) as wins,
             SUM(CASE WHEN status='lost' THEN 1 ELSE 0 END) as losses,
             SUM(CASE WHEN status='won' THEN profit ELSE 0 END) as gross_win,
             SUM(CASE WHEN status='lost' THEN ABS(profit) ELSE 0 END) as gross_loss
      FROM bot_trades
      WHERE (preset = ? OR strategy = ?) AND symbol = ?
        AND CAST(strftime('%H', datetime(time/1000, 'unixepoch')) AS INTEGER) = ?
        AND status IN ('won', 'lost')
    `,
      )
      .get(preset, preset, symbol, hourUtc) as
      | {
          count: number;
          wins: number;
          losses: number;
          gross_win: number;
          gross_loss: number;
        }
      | undefined;

    if (!row || row.count < minSample) {
      return { blocked: false };
    }

    const pf = row.gross_loss > 0 ? row.gross_win / row.gross_loss : row.gross_win > 0 ? 99 : 0;
    if (pf < 0.8) {
      return {
        blocked: true,
        reason: `Pause horaire ciblée : ${symbol} (${preset}) à ${hourUtc}h UTC — PF ${pf.toFixed(2)} sur ${row.count} trades (échantillon validé)`,
      };
    }
  } catch {
    /* fallback to unblocked on DB read error */
  }

  return { blocked: false };
}

// ─── News macro filter ───────────────────────────────────────────────────────
// Event windows only apply on the days those events actually happen (Fed =
// Wednesday, ECB = Thursday, NFP = first Friday); session-open windows apply
// every weekday. The whole filter is opt-out via config.newsFilter for users
// who WANT to trade the volatile open (higher risk, their call).
interface RiskWindow {
  utcHour: number;
  utcMinute: number;
  durationMinutes: number;
  label: string;
  /** Limit to a UTC weekday (0=Sun … 6=Sat). Absent = every weekday. */
  utcDay?: number;
  /** Additionally require it to be the first such weekday of the month (NFP). */
  firstOfMonth?: boolean;
}

const HIGH_RISK_WINDOWS: RiskWindow[] = [
  { utcHour: 7, utcMinute: 55, durationMinutes: 20, label: "Ouverture Londres" },
  { utcHour: 13, utcMinute: 25, durationMinutes: 20, label: "Ouverture NY" },
  { utcHour: 17, utcMinute: 55, durationMinutes: 15, label: "Fix Londres" },
  { utcHour: 23, utcMinute: 55, durationMinutes: 15, label: "Ouverture Asie" },
  { utcHour: 12, utcMinute: 15, durationMinutes: 30, label: "NFP", utcDay: 5, firstOfMonth: true },
  { utcHour: 12, utcMinute: 15, durationMinutes: 30, label: "ECB", utcDay: 4 },
  { utcHour: 18, utcMinute: 0, durationMinutes: 20, label: "Zone Fed", utcDay: 3 },
];

export function isHighRiskWindow(): { blocked: boolean; reason?: string } {
  const now = new Date();
  const utcHour = now.getUTCHours();
  // Audit VPS (3 414 trades) : les créneaux 04h, 11h, 13h et 14h UTC accumulent >$690 de pertes nettes.
  if ([4, 11, 13, 14].includes(utcHour)) {
    return { blocked: true, reason: `Pause horaire statistique : créneau ${utcHour}h UTC déficitaire (audit VPS)` };
  }
  const utcMins = utcHour * 60 + now.getUTCMinutes();
  // Block on Fridays after 20:00 UTC (low liquidity weekend)
  if (now.getUTCDay() === 5 && utcHour >= 20) {
    return { blocked: true, reason: "Vendredi soir — faible liquidité avant week-end" };
  }
  for (const w of HIGH_RISK_WINDOWS) {
    if (w.utcDay !== undefined && now.getUTCDay() !== w.utcDay) continue;
    if (w.firstOfMonth && now.getUTCDate() > 7) continue;
    const start = w.utcHour * 60 + w.utcMinute;
    if (utcMins >= start && utcMins < start + w.durationMinutes) {
      return { blocked: true, reason: `Fenêtre à risque : ${w.label} (${w.durationMinutes}min)` };
    }
  }
  return { blocked: false };
}

// ─── Config ───────────────────────────────────────────────────────────────────

export type TradingMode = "demo" | "live";

/** How the 4H timeframe can veto a trade whose direction it contradicts. */
export type Veto4hMode = "always" | "strong-only" | "off";

export interface AutoTraderConfig {
  enabled: boolean;
  mode: TradingMode; // demo = Deriv demo account, live = Deriv real money
  stakeUsd: number;
  // Deliberately absent for every existing configuration. A tier is only
  // written by the server-side stake-scaling activation workflow after its
  // evidence checks pass; it never changes stakeUsd by itself.
  stakeScalingApprovedTier?: number;
  durationMinutes: number;
  minConfidence: number;
  // Plafond optionnel (100 = désactivé). Ajouté après analyse du journal réel
  // (aupluriel.com, 2026-08-01) : la tranche ≥90% de confiance est
  // systématiquement négative (-$71.89, -$91.49, -$22.84 sur trois
  // sous-tranches 90-91/92-93/94-95, jamais positive) — les indicateurs sont
  // lagging, un signal "trop parfait" arrive après coup. minConfidence seul
  // ne peut pas exclure ce haut de plage puisque c'est un plancher.
  maxConfidence: number;
  minTfAgreement: number;
  maxDailyLossUsd: number;
  maxTradesPerDay: number;
  symbols: string[];
  // Applied AFTER `symbols`/all-markets candidate selection, in every
  // symbolMode — see the `.filter((s) => !excluded.has(s))` in
  // bot-engine.server.ts's scan loop. A per-account override for a market
  // that's proven to be a net loser on THIS account's own track record,
  // without having to fork the whole strategy into "watchlist" mode to get
  // there. CORRECTNESS TRAP (hit in prod 2026-08-02): if a symbol is ever
  // added back to `symbols` after having been excluded, it must ALSO be
  // removed from `excludedSymbols` — leaving both set silently drops that
  // symbol from every scan with no error, even though the UI/watchlist
  // shows it as active. verify-trading-code's overlap check catches this.
  excludedSymbols: string[];
  // Opt-in safety net (config-rollback-guardian.server.ts, 2026-08-02): if a
  // logged config_changes edit on this preset is followed by a well-sampled
  // profit-factor-under-1 degradation, automatically revert the changed
  // fields to their pre-change values. OFF by default — this reverses a
  // human trading decision, unlike the health-monitor's auto-repairs which
  // only restore already-intended state, so it must be explicitly enabled
  // per preset rather than assumed safe for every account.
  autoRollbackEnabled: boolean;
  initialCapital: number; // starting capital for virtual P&L tracking
  // --- Risk protection ---
  maxConsecutiveLosses: number; // pause the SYMBOL after N consecutive losses on it
  cooldownMinutes: number; // per-symbol pause length after a losing streak
  tradingSessions: TradingSession[]; // only trade during these sessions
  adaptiveStake: boolean; // reduce stake automatically when losing
  premiumOnly: boolean; // only trade PREMIUM-grade signals
  stopOnRisk: boolean; // pause engine (with auto-resume) when a daily risk limit hits
  maxVolatilityPct: number; // skip a symbol when ATR% above this
  maxDailyProfitUsd: number; // pause bot for the day when daily profit >= this (0 = disabled)
  stakeMode: "fixed" | "percent" | "kelly"; // fixed USD, % of balance, or measured-edge Kelly sizing
  stakePercent: number; // % of balance per trade (used when stakeMode = "percent")
  kellyFraction: number; // fractional Kelly safety multiplier (0.5 = half-Kelly) when stakeMode = "kelly"
  sessionEdgeMinutes: number; // skip N minutes at session open/close (avoids fake breakouts)
  trailingStopUsd: number; // pause for the day if P&L drops this much below session peak (0 = disabled)
  // Same idea as trailingStopUsd but proportional: the allowed giveback grows
  // with the size of the day's peak gain instead of being a flat $ amount
  // (e.g. 0.10 = never give back more than 10% of the peak). Only starts
  // once the peak clears trailingStopMinPeakUsd, so an early $2 gain doesn't
  // pause the bot for the rest of the day over a $0.20 wobble.
  trailingStopPct: number; // 0 = disabled
  trailingStopMinPeakUsd: number; // peak daily gain required before trailingStopPct starts protecting it
  blockCorrelated: boolean; // skip correlated pairs when one is already active
  symbolMode: "watchlist" | "all-markets"; // trade only config.symbols, or rank+trade across every eligible market
  maxSimultaneousTrades: number; // cap on how many NEW trades a single scan tick can open
  maxOpenPositions: number; // hard cap on TOTAL concurrently open positions (across all scan ticks) — maxSimultaneousTrades is per-tick only, so successive ticks used to stack positions without bound
  newsFilter: boolean; // block session-open / macro-event windows on session-bound markets
  veto4h: Veto4hMode; // how strictly a contrarian 4H cancels a trade
  minPayoutRatio: number; // skip a trade if the live quoted payout (profit/stake) is below this — a thin payout raises the win rate needed to break even, independent of signal confidence
  vetoDaily: Veto4hMode; // how strictly a contrarian Daily trend cancels a trade ("off" = Daily bias not fetched at all)
  minSymbolWinRate: number; // pause a SYMBOL when its rolling win rate drops below this (0 = disabled)
  symbolWinRateLookback: number; // how many of the symbol's last closed trades the rolling win rate above is computed over
  // --- Instrument: binary (CALL/PUT, fixed expiry) or Multiplier (MULTUP/MULTDOWN, no expiry) ---
  instrumentType: "binary" | "multiplier";
  // Override par symbole : permet de trader l'or en binaire et BTC en multiplicateur
  // simultanément. Si un symbole n'est pas dans la map, instrumentType global est utilisé.
  symbolInstrumentOverrides?: Record<string, "binary" | "multiplier">;
  multiplierLevel: number; // leverage level for Multiplier trades
  stopLossPctOfStake: number; // Multiplier stop-loss, as % of the stake (100 = capped at losing the full stake, same max-loss-per-trade as binary) — used when atrStopMode is off
  takeProfitPctOfStake: number; // Multiplier take-profit, as % of the stake — used when atrStopMode is off
  maxHoldMinutes: number; // force-close a Multiplier position after this long even if neither stop-loss nor take-profit triggered (avoids swap fees / stuck positions)
  // --- ATR-based dynamic stop-loss/take-profit (Multiplier only) ---
  // A flat % of stake is blind to how much the instrument actually moves: at
  // 10x leverage, losing 100% of the stake needs a ~10% price move — on major
  // forex pairs (ATR% typically 0.05-0.2% per 15m candle) that almost never
  // happens from normal price action, so the "stop-loss" rarely does its job.
  // ATR mode ties the stop distance to the symbol's OWN current volatility
  // instead, so it tightens on calm markets and widens on volatile ones.
  atrStopMode: boolean; // off by default — backtest before enabling on a live account
  atrStopMultiple: number; // stop distance = this many multiples of the 15m ATR%
  riskRewardRatio: number; // take-profit distance = stop distance × this ratio
  // --- Broker: which exchange executes the trades ---
  broker: "deriv" | "kraken" | "binance" | "oanda"; // deriv = forex/or binaire+multiplier, kraken/binance = crypto spot, oanda = forex spot
  // --- Broker enable/disable toggles (independent of API key storage) ---
  enableDeriv: boolean; // toggle Deriv without clearing token
  enableKraken: boolean; // toggle Kraken without clearing API keys
  enableBinance: boolean; // toggle Binance without clearing API keys
  enableOanda: boolean; // toggle OANDA without clearing API keys
  // --- Regime detection (ADX-based) ---
  adxFilterMode: "off" | "penalize" | "block"; // block = hard reject when ADX < threshold, penalize = confidence penalty
  adxBlockThreshold: number; // ADX below this = ranging market (default 20)
  adxStrongThreshold: number; // ADX above this = strong trend, confidence boost (default 25)
  // --- Spread/slippage protection ---
  maxSpreadPct: number; // skip trade if bid/ask spread > this % of price (0 = disabled)
  // --- Time-of-day edge detection ---
  hourlyEdgeFilter: boolean; // auto-disable UTC hours with negative P&L over recent trades
  hourlyEdgeLookback: number; // how many trades per hour to track before activating the filter
  // --- Confluence scoring ---
  confluenceMode: "vote" | "weighted"; // vote = binary majority, weighted = quality-weighted score
  // --- Dynamic duration ---
  dynamicDuration: boolean; // adjust contract duration based on ATR (faster on volatile symbols)
  // --- Partial profit taking (Multiplier only) ---
  partialTakeProfitPct: number; // close this % of position when profit reaches 50% of TP (0 = disabled)
  moveSlToBreakeven: boolean; // after partial TP, move stop-loss to entry price
  // --- Dynamic confidence threshold ---
  dynamicMinConfidence: boolean; // adjust minConfidence based on live payout ratio
  dynamicConfidenceMargin: number; // safety margin above breakeven win rate (default 8)
  // --- Progressive stake reduction ---
  progressiveStakeReduction: boolean; // reduce stake gradually after each loss (not just after 3)
}

/**
 * ATR-based stop-loss/take-profit for a Multiplier position, in absolute USD.
 * Multiplier P&L ≈ stake × leverage × price-change%, so a stop distance of
 * `atrMultiple` ATRs (in price %) translates linearly into a $ loss cap.
 * Both legs are capped at the stake itself — Deriv can't take more than that
 * on a Multiplier (deal cancellation / stop-out), so requesting more is a no-op
 * at best and a rejected order at worst.
 */
export function computeAtrStopUsd(
  stakeUsd: number,
  multiplierLevel: number,
  volatilityPct: number,
  atrMultiple: number,
  riskRewardRatio: number,
): { stopLossUsd: number; takeProfitUsd: number } {
  const stopDistancePct = Math.max(0.01, volatilityPct) * atrMultiple; // price % move that hits the stop
  const rawStop = (stakeUsd * (multiplierLevel * stopDistancePct)) / 100;
  // Deriv caps multiplier stop_loss strictly below 90% of stake; 85% leaves a safe buffer.
  const maxAllowedSl = Math.max(0.5, Math.floor(stakeUsd * 0.85 * 100) / 100);
  const stopLossUsd = Math.round(Math.min(maxAllowedSl, Math.max(0.5, rawStop)) * 100) / 100;
  const takeProfitUsd = Math.round(stopLossUsd * riskRewardRatio * 100) / 100;
  return { stopLossUsd, takeProfitUsd };
}

/**
 * Same $ conversion as computeAtrStopUsd, but fed a STRUCTURAL price distance
 * (last swing low/high, from scalping-signal.server.ts) instead of an
 * ATR-derived one — used only by the Scalping preset. `riskAbs`/`rewardAbs`
 * are absolute price distances (not %), converted here so the caller doesn't
 * need to redo the leverage math at the execution site, where entryPrice can
 * have drifted slightly from the one used at signal time.
 */
export function computeStructuralStopUsd(
  stakeUsd: number,
  multiplierLevel: number,
  entryPrice: number,
  riskAbs: number,
  rewardAbs: number,
): { stopLossUsd: number; takeProfitUsd: number } {
  if (entryPrice <= 0)
    return {
      stopLossUsd: Math.max(0.5, stakeUsd * 0.1),
      takeProfitUsd: Math.max(0.75, stakeUsd * 0.15),
    };
  const stopDistancePct = (riskAbs / entryPrice) * 100;
  const rewardDistancePct = (rewardAbs / entryPrice) * 100;
  const rawSl = (stakeUsd * (multiplierLevel * stopDistancePct)) / 100;
  const rawTp = (stakeUsd * (multiplierLevel * rewardDistancePct)) / 100;
  // 2026-09-15: flooring stopLossUsd and takeProfitUsd independently to $0.5
  // silently flattens the intended reward:risk ratio to 1:1 whenever the
  // ATR-scaled distance is small (e.g. CRASH500: audit of its 45 live trades
  // showed stop_loss/take_profit both pinned at exactly $0.5 despite the
  // signal's own riskAbs/rewardAbs implying ~1.3-1.6:1 reward:risk). Scale
  // BOTH by the same factor instead, so the floor is hit without erasing the
  // asymmetry the signal was designed to have. A no-op when neither value
  // needed flooring (scale stays 1).
  const smaller = Math.min(rawSl, rawTp);
  const floorScale = smaller > 0 && smaller < 0.5 ? 0.5 / smaller : 1;
  const maxAllowedSl = Math.max(0.5, Math.floor(stakeUsd * 0.85 * 100) / 100);
  const stopLossUsd = Math.round(Math.min(maxAllowedSl, Math.max(0.5, rawSl * floorScale)) * 100) / 100;
  const takeProfitUsd = Math.round(Math.max(0.5, rawTp * floorScale) * 100) / 100;
  return { stopLossUsd, takeProfitUsd };
}

export const DEFAULT_CONFIG: AutoTraderConfig = {
  // --- Regime detection ---
  adxFilterMode: "block",
  adxBlockThreshold: 20,
  adxStrongThreshold: 25,
  // --- Spread/slippage ---
  maxSpreadPct: 0.15,
  // --- Time-of-day edge ---
  hourlyEdgeFilter: true,
  hourlyEdgeLookback: 5,
  // --- Confluence scoring ---
  confluenceMode: "weighted",
  // --- Dynamic duration ---
  dynamicDuration: true,
  // --- Partial profit taking ---
  partialTakeProfitPct: 50,
  moveSlToBreakeven: true,
  // --- Dynamic confidence threshold ---
  // Off: le seuil dynamique montait au-dessus de 72 selon le payout, ce qui
  // eliminait le bucket <80 qui est le SEUL rentable (62.5% win). Seuil fixe 72.
  dynamicMinConfidence: false,
  dynamicConfidenceMargin: 8,
  // --- Progressive stake reduction ---
  progressiveStakeReduction: true,
  // --- Broker toggles ---
  enableDeriv: true,
  enableKraken: true,
  enableBinance: true,
  enableOanda: false, // retired 2026-08-14 — synthetics-only, OANDA never connects (see OANDA_ENABLED)
  enabled: false,
  mode: "demo",
  stakeUsd: 25,
  durationMinutes: 15,
  // MAJ 2026-08-12 (sweep tune-multi-preset sur bougies historiques Deriv) :
  // minConfidence 75, minTfAgreement 4 → 74.2% WR (+20.1pp edge sur le breakeven 54.1%), +$57.75 P&L sur 31 trades.
  minConfidence: 75,
  // Capé à 89 après audit fusionné (3 414 trades) : la tranche >=90% perd -$130.66 par surconfiance / retard d'entrée.
  maxConfidence: 89,
  minTfAgreement: 4,
  // 75 : 3 pertes consécutives de $25. Pause auto du bot.
  maxDailyLossUsd: 75,
  // 200 (était 50, avant ça 12) : le vrai frein sur le volume de trades n'a
  // jamais été ce plafond — sur 10 jours en prod, le volume réel est de
  // 2-12 trades/jour, le plafond de 50 n'a jamais été atteint. Relevé encore
  // pour ne jamais jeter un signal valide à la poubelle, y compris avec plus
  // de marchés désormais scannés (Or + GBP/USD en Multiplicateur, accord 3/4
  // TF → plus de signaux qualifiés qu'avant). maxDailyLossUsd ($15) reste le
  // vrai garde-fou de risque — ce plafond-ci ne protège de rien en pratique,
  // il évitait juste une boucle de scan qui tournerait pour rien une fois la
  // limite atteinte.
  maxTradesPerDay: 200,
  // Multi filtré après audit VPS production (2026-08-08, 2 446 trades) :
  // Retirés : frxEURUSD (-$16.50, PF 0.22), cryBTCUSD (-$9.04, PF 0.87),
  //   frxGBPUSD (-$6.33, PF 0.77) — tous perdants.
  // Conservés : OTC_NDX (+$99.65, PF 4.52, 24 trades), frxEURGBP (+$27.77,
  //   PF 2.00, 32 trades), frxUSDCAD (-$1.96, PF 0.96, quasi break-even).
  symbols: ["OTC_NDX", "frxEURGBP", "frxUSDCAD"],
  excludedSymbols: [
    "frxXAUUSD",
    "frxXAGUSD",
    "OTC_SPC",
    "cryETHUSD",
    "OTC_N225",
    "frxUSDJPY",
    "frxAUDUSD",
    "frxEURJPY",
    "frxGBPJPY",
    "OTC_GDAXI",
    "frxUSDCHF",
    "OTC_DJI",
    "frxEURUSD",
    "cryBTCUSD",
    "frxGBPUSD",
  ],
  autoRollbackEnabled: false,
  initialCapital: 100,
  maxConsecutiveLosses: 2,
  cooldownMinutes: 45,
  // Londres + New York + Asie : plus d'heures de trading pour trouver des
  // signaux 4/4 TF. La session Asie (23h-08h UTC) ajoute ~9h de fenetre sur
  // les paires forex — moins de volatilite mais plus d'opportunites.
  // Le newsFilter bloque les ouvertures de session les plus volatiles.
  tradingSessions: ["asia", "london", "newyork"],
  adaptiveStake: true,
  // premiumOnly exigeait qu'au moins un timeframe note le signal ≥80 de
  // confiance EN PLUS du seuil moyen (minConfidence 75) et de l'accord
  // multi-timeframes — le deuxième plus gros tueur de fréquence après le
  // veto 4H (déjà assoupli). minConfidence + minTfAgreement + veto 4H
  // suffisent comme filtre qualité ; ce cran-là supprimait des journées
  // entières de trades valides.
  premiumOnly: false,
  stopOnRisk: true,
  // 5 : relevé de 3 à 5 pour accommoder l'or (XAU/USD) dont l'ATR%
  // naturel est de 2-4%, contre 0.5-1.5% pour les paires forex majeures.
  // Avec maxVolatilityPct=3, la plupart des signaux sur l'or étaient bloqués.
  // Le filtre volatilityRatio > 3 (3x la normale de CE marché) reste actif
  // et bloque les pics anormaux spécifiques à chaque symbole.
  maxVolatilityPct: 5,
  // 200 (était 20) : l'ancien seuil de $20 se déclenchait après seulement
  // quelques trades gagnants (ex. +$19,58, +$81,92 observés en prod) et
  // mettait le bot en pause pour le reste de la journée jusqu'à minuit UTC —
  // le facteur limitant réel du nombre de trades/jour, bien avant
  // maxTradesPerDay (50, quasi jamais atteint). Relevé à $200 pour laisser
  // le bot continuer à trader toute la journée dans l'immense majorité des
  // cas. maxDailyLossUsd ($15) reste le vrai garde-fou de perte.
  maxDailyProfitUsd: 200,
  // Fixe $5 : en mode binaire, la perte max = $5 (100% du stake) et le gain
  // = $5 × payout (~$3.75 à 75%). Simple, prévisible, pas de surprise.
  stakeMode: "fixed",
  stakePercent: 1,
  kellyFraction: 0.5,
  sessionEdgeMinutes: 5,
  trailingStopUsd: 0,
  // 10% : ne jamais redonner plus de 10% du pic de gain du jour. N'agit
  // qu'une fois le pic > $10 (trailingStopMinPeakUsd) pour qu'un tout petit
  // gain de départ ne mette pas le bot en pause pour le reste de la journée.
  trailingStopPct: 0.1,
  trailingStopMinPeakUsd: 10,
  blockCorrelated: true,
  symbolMode: "watchlist",
  // 6 (était 3) : pousse plus de volume — plusieurs signaux valides dans un
  // même cycle de scan (60s) ne devraient pas s'auto-éliminer entre eux.
  maxSimultaneousTrades: 2,
  // 10 (était 5) : relevé en même temps que maxSimultaneousTrades pour ne
  // pas juste déplacer le goulot d'étranglement d'un plafond à l'autre.
  // maxDailyLossUsd (perte réalisée) reste le vrai garde-fou de risque — ce
  // plafond-ci ne limite que le nombre de paris ouverts en parallèle, pas
  // la perte max si tous perdent en même temps (ça reste stake × count).
  maxOpenPositions: 3,
  newsFilter: true,
  // A weak counter-trend 4H used to cancel the trade outright — the single
  // biggest signal-frequency killer found in the engine audit. Only a
  // confident (good/premium) 4H veto is honored by default now.
  veto4h: "strong-only",
  // 0.75 au lieu de 0.70 : breakeven win rate = 1/(1+0.75) = 57.1% au lieu de
  // 60.6% avec 0.70. Le bucket <80 avait 62.5% de win rate — au-dessus de 57%.
  // Exiger un payout plus élevé réduit le nombre de trades mais améliore l'EV.
  minPayoutRatio: 0.75,
  // Off: filtre non teste qui contredisait son propre commentaire (disait
  // "off by default" mais etait a "strong-only"). Une couche de filtre en moins
  // qui devrait permettre plus de signaux sans degrader la qualite.
  vetoDaily: "off",
  // Same 35% floor computeAdaptiveStake already uses to cut stake by 75% —
  // here it fully pauses the SYMBOL instead, catching a slow bleed (alternating
  // win/loss) that a pure consecutive-loss streak counter never trips.
  minSymbolWinRate: 0.35,
  symbolWinRateLookback: 10,
  // BINARY (CALL/PUT) pour le forex restant + MULTIPLIER pour BTC, Or et
  // GBP/USD : mode hybride. L'override par symbole permet aux deux modes de
  // coexister : le bot utilise getInstrumentForSymbol() pour déterminer le
  // type à chaque trade.
  instrumentType: "binary",
  symbolInstrumentOverrides: {
    // GBP/USD exclu du panier Multi après audit production (PF 0.77).
    // Or/BTC également exclus. Plus d'override nécessaire.
  },
  multiplierLevel: 20,
  stopLossPctOfStake: 50,
  takeProfitPctOfStake: 100,
  maxHoldMinutes: 720,
  // On: backtested against OANDA's actual SL/TP path (51 trades, 5-day
  // window, backtestOandaSlTpServer). Fixed stopLossPctOfStake/
  // takeProfitPctOfStake never realistically reaches its +100% target within
  // maxHoldMinutes (0/51 target hits) — trades just ride to the time-based
  // exit, PnL -2.55$. ATR-scaled stop/target actually triggers on real
  // moves (25/51 stop-or-target hits) and turned the same sample +6.38$.
  // Applies to BTC only — Or/GBP/USD below use their own fixed, tighter
  // settings (measured separately; ATR mode isn't what was validated for them).
  atrStopMode: true,
  atrStopMultiple: 3.0,
  riskRewardRatio: 1.5,
  broker: "deriv",
};

/**
 * Adaptive Multi-Tier Stake Sizing based on opportunity confidence:
 * - Standard Confidence (80% - 84%) => $5.00
 * - High Confidence (85% - 89%) => $10.00
 * - Maximum Confidence (>= 90%) => $15.00
 */
export function computeOpportunityStake(confidence: number): number {
  if (confidence >= 90) return 15;
  if (confidence >= 85) return 10;
  return 5;
}

/**
 * Per-symbol risk overrides for Multiplier-mode trades — lets an instrument
 * run its OWN measured stop/target/agreement settings instead of inheriting
 * whatever the global AutoTraderConfig fields (tuned for BTC) happen to be.
 * A symbol absent here falls back to the global fields, so adding Or/GBP-USD
 * to symbolInstrumentOverrides above never changes BTC's already-validated
 * ATR behavior.
 */
export interface MultiplierSymbolOverride {
  minTfAgreement?: number;
  atrStopMode?: boolean;
  atrStopMultiple?: number;
  riskRewardRatio?: number;
  stopLossPctOfStake?: number;
  takeProfitPctOfStake?: number;
}

// Backtest 2026-07-25, see symbolInstrumentOverrides comment above for the
// measured numbers. 3/4 TF only makes sense here BECAUSE the wide fixed stop
// (50%) never gets hit by normal noise — the same 3/4 threshold in binary
// CALL/PUT mode was the #1 cause of historical losses (see minTfAgreement
// comment on DEFAULT_CONFIG above) and must stay 4/4 there.
export const MULTIPLIER_SYMBOL_OVERRIDES: Record<string, MultiplierSymbolOverride> = {};

export function getMultiplierOverride(symbol: string): MultiplierSymbolOverride | undefined {
  return MULTIPLIER_SYMBOL_OVERRIDES[symbol];
}

// ─── Shared opportunity decision boundary ──────────────────────────────────
//
// Single source of truth for "is this symbol worth trading" — used by both
// the advisor (opportunities.server.ts, shown on /opportunities and the
// Auto-Trader cockpit) and the live bot (bot-engine.server.ts). Before this
// existed, each side reimplemented its own version of these checks and could
// silently disagree (e.g. the bot enforcing premiumOnly while the advisor
// didn't). Keeping this pure and stats-optional lets the bot call it every
// scan tick without adding a DB query to the hot loop.

export type OpportunityDecision = "take" | "wait" | "avoid";

export type ClassifyReasonCode =
  | "bad-stats"
  | "volatility-abs"
  | "volatility-ratio"
  | "no-direction"
  | "confidence-low"
  | "confidence-high"
  | "agreement-low"
  | "not-premium"
  | "ok";

export interface ClassifyThresholds {
  minConfidence: number;
  maxConfidence: number;
  minTfAgreement: number;
  maxVolatilityPct: number;
  premiumOnly?: boolean;
}

export function classifyOpportunity(
  analysis: Pick<
    SymbolAnalysis,
    "direction" | "confidence" | "agreement" | "volatilityPct" | "volatilityRatio" | "premiumCount"
  >,
  thresholds: ClassifyThresholds,
  badStats = false,
): { decision: OpportunityDecision; reasonCode: ClassifyReasonCode } {
  if (badStats) return { decision: "avoid", reasonCode: "bad-stats" };
  if (analysis.volatilityPct >= thresholds.maxVolatilityPct)
    return { decision: "avoid", reasonCode: "volatility-abs" };
  if (analysis.volatilityRatio >= 3) return { decision: "avoid", reasonCode: "volatility-ratio" };
  if (!analysis.direction) return { decision: "wait", reasonCode: "no-direction" };
  if (analysis.confidence < thresholds.minConfidence)
    return { decision: "wait", reasonCode: "confidence-low" };
  if (analysis.confidence > thresholds.maxConfidence)
    return { decision: "wait", reasonCode: "confidence-high" };
  if (analysis.agreement < thresholds.minTfAgreement)
    return { decision: "wait", reasonCode: "agreement-low" };
  if (thresholds.premiumOnly && analysis.premiumCount < 1)
    return { decision: "wait", reasonCode: "not-premium" };
  return { decision: "take", reasonCode: "ok" };
}

export interface OpportunityStatsSummary {
  trades: number;
  expectancy: number | null;
  profitFactor: number | null;
}

export function isBadStats(stats: OpportunityStatsSummary): boolean {
  if (stats.trades < 10) return false;
  if (stats.expectancy !== null && stats.expectancy < 0) return true;
  return stats.profitFactor !== null && stats.profitFactor < 0.9;
}

export function riskLevelFor(
  analysis: Pick<SymbolAnalysis, "volatilityRatio" | "volatilityPct">,
  stats?: OpportunityStatsSummary,
): "faible" | "modere" | "eleve" {
  const bad = stats ? isBadStats(stats) : false;
  if (analysis.volatilityRatio >= 2.5 || analysis.volatilityPct >= 8 || bad) return "eleve";
  if (
    analysis.volatilityRatio >= 1.5 ||
    analysis.volatilityPct >= 4 ||
    (stats && stats.trades < 10)
  )
    return "modere";
  return "faible";
}

export function explainOpportunity(
  decision: OpportunityDecision,
  analysis: Pick<
    SymbolAnalysis,
    "direction" | "confidence" | "agreement" | "volatilityRatio" | "volatilityPct"
  >,
  thresholds: ClassifyThresholds,
  stats?: OpportunityStatsSummary,
): string[] {
  const reasons: string[] = [];
  if (decision === "take") {
    reasons.push(
      `Signal dans la zone valide (${Math.round(analysis.confidence)}% / ${analysis.agreement} TF).`,
    );
    if (stats && stats.trades >= 10 && stats.expectancy !== null) {
      reasons.push(
        `Historique exploitable: EV ${stats.expectancy >= 0 ? "+" : ""}$${stats.expectancy.toFixed(2)} par trade.`,
      );
    }
    if (analysis.volatilityRatio < 1.5) reasons.push("Volatilite normale pour ce marche.");
  } else if (decision === "wait") {
    if (!analysis.direction) reasons.push("Aucune direction dominante pour le moment.");
    if (analysis.direction && analysis.confidence < thresholds.minConfidence)
      reasons.push(`Confiance sous le seuil ${thresholds.minConfidence}%.`);
    if (analysis.direction && analysis.confidence > thresholds.maxConfidence)
      reasons.push(`Signal trop tardif: confiance au-dessus de ${thresholds.maxConfidence}%.`);
    if (analysis.direction && analysis.agreement < thresholds.minTfAgreement)
      reasons.push(`Accord TF insuffisant (${analysis.agreement}/${thresholds.minTfAgreement}).`);
    if (!reasons.length) reasons.push("Setup incomplet, observation conseillee.");
  } else {
    if (stats && isBadStats(stats)) reasons.push("Historique defavorable sur ce symbole/preset.");
    if (analysis.volatilityRatio >= 2.5)
      reasons.push("Volatilite anormale par rapport a ce marche.");
    if (analysis.volatilityPct >= thresholds.maxVolatilityPct)
      reasons.push(
        `ATR ${analysis.volatilityPct.toFixed(2)}% au-dessus de la limite ${thresholds.maxVolatilityPct}%.`,
      );
    if (!reasons.length) reasons.push("Marche classe a eviter par la configuration.");
  }
  return reasons;
}

export const SCAN_INTERVAL_MS = 60_000;

// ─── Trade log ────────────────────────────────────────────────────────────────

export interface TradeLog {
  id: string;
  time: number;
  symbol: string;
  // MULTUP/MULTDOWN are the Multiplier equivalent of CALL/PUT (no fixed
  // expiry — closes on stop-loss/take-profit/manual sell instead).
  direction: "CALL" | "PUT" | "MULTUP" | "MULTDOWN";
  stake: number;
  payout: number;
  status: "pending" | "open" | "won" | "lost" | "error" | "cooldown" | "risk-stop";
  profit: number;
  confidence: number;
  tfAgreement: number;
  contractId?: number;
  closedAt?: number;
  note?: string;
  /** Internal engine attribution, kept separate from the preset. */
  strategy?: string;
  entryPrice?: number; // price at trade open (for live visual)
  durationMinutes?: number; // contract duration (for live countdown) — binary only
  expiry?: number; // epoch ms when the contract resolves — binary only
  components?: SignalComponent[]; // scoring components that drove this trade — feeds adaptive weight learning on close
  multiplier?: number; // leverage level — Multiplier trades only
  stopLossUsd?: number; // absolute loss level that auto-closes the position — Multiplier trades only
  takeProfitUsd?: number; // absolute profit level that auto-closes the position — Multiplier trades only
  preset?:
    | "default"
    | "boom"
    | "boom900"
    | "vol75"
    | "rb100"
    | "vol50"
    | "flux24"
    | "crash"
    | "crash500"
    | "scalping"
    | "liquidity"
    | "gold"
    | "crash900"
    | "boomv2"
    | "scalpingv2"
    | "liquidityv2"
    | "goldv2"; // preset engine tag
  mode?: "demo" | "live"; // account execution mode
  strategyVersion?: string; // strategy / config version tag (e.g. "V1", "v1.0.0")
  configSnapshot?: Record<string, unknown> | string; // immutable effective preset configuration snapshot at signal time
  indicatorValues?: Record<string, unknown> | string; // raw indicator values, scores, components at signal time
  timeFilterDecision?: Record<string, unknown> | string; // Time Filter evaluation verdict & metadata
  riskManagerDecision?: Record<string, unknown> | string; // Risk Manager V3 evaluation verdict & metadata
  /** Accounting-only snapshot of daily-risk and protection states at signal time. */
  riskObservation?: Record<string, unknown> | string;
  riskVersion?: string; // risk engine version tag (e.g. "R4")
  executionVersion?: string; // execution pipeline version tag (e.g. "E2")
  configHash?: string; // real SHA-256 of the effective config used at execution (hashConfig(), not a static label)
  // Full stake-sizing audit trail (2026-08-13) — lets any trade's sizing
  // decision be reconstructed end to end: requestedStake -> strategy
  // suggestion -> Risk Manager cap -> Deriv broker cap -> what was actually
  // sent. See the Priority 2 MIN() in bot-engine.server.ts.
  requestedStake?: number; // user's own configured ceiling (fixed $ or equity x stakePercent)
  strategySuggestedStake?: number; // accumulated output of Kelly/Level/drift/time-filter/Gold-ATR sizing, pre-ceiling
  riskManagerCap?: number; // Risk Manager V2's maxRiskAllowed for this trade
  derivMaxAllowedStake?: number; // broker-specific hard cap (e.g. Boom900's $0.90), Infinity if none
  stakeSource?: string; // which term won the final MIN(): FIXED_USER_CAP | PERCENT_USER_CAP | KELLY | PROGRESSIVE_REDUCTION | BOOM500_LEVEL | VOL75_LEVEL | RB100_LEVEL | VOL50_LEVEL | DRIFT_MULTIPLIER | TIME_FILTER | GOLD_ATR | RISK_MANAGER | DERIV_CAP
  estimatedMaxLoss?: number;
  riskPctOfEquity?: number;
  stakeScalingTier?: number | null;
  stakeScalingReason?: string;

  // ── Exit-mechanism observability (2026-08-13) ──
  // Set by the engine AT THE MOMENT of closing (never reconstructed later
  // from stored P&L). TAKE_PROFIT/STOP_LOSS classification for Deriv
  // multiplier trades compares realized profit against the ORIGINAL
  // stopLossUsd/takeProfitUsd captured at placement (Deriv's API exposes no
  // direct "closed because of X" field — verified against the official
  // proposal_open_contract schema); MAX_HOLD_TIMEOUT is control-flow ground
  // truth (the engine's own timer fired the sell). PARTIAL_TAKE_PROFIT and
  // BREAKEVEN are never written for Deriv multiplier trades — see
  // partialTpMechanismActive/breakevenMechanismActive below.
  exitReason?:
    | "TAKE_PROFIT"
    | "STOP_LOSS"
    | "PARTIAL_TAKE_PROFIT"
    | "BREAKEVEN"
    | "MAX_HOLD_TIMEOUT"
    | "MANUAL_EXIT"
    | "TRAILING_STOP"
    | "RISK_EXIT"
    | "CONTRACT_EXPIRY"
    | "BROKER_EXIT"
    | "ERROR_EXIT"
    | "OTHER";
  entryTimeMs?: number;
  exitTimeMs?: number;
  holdDurationSeconds?: number;
  configuredMaxHoldSeconds?: number;

  // Continuous MFE/MAE, updated by the Position Monitor on every open-tick;
  // frozen at close. R is relative to the position's own stopLossUsd (risk
  // unit), null when no stop was set for that trade.
  mfeUsd?: number;
  mfeR?: number | null;
  maeUsd?: number;
  maeR?: number | null;
  peakUnrealizedProfit?: number;
  worstUnrealizedLoss?: number;
  profitGivenBack?: number; // peakUnrealizedProfit - finalProfit
  // Execution-cost measurement (added 2026-11-20): unrealized profit on the
  // first tick after the buy (≈ -spread/commission) and ~60 s later.
  firstTickProfit?: number;
  firstTickDelayMs?: number;
  profitAt1m?: number;

  // MAX_HOLD_TIMEOUT-specific
  profitAtTimeout?: number;
  rAtTimeout?: number | null;
  mfeBeforeTimeout?: number;
  maeBeforeTimeout?: number;
  distanceToTpAtExit?: number | null;
  distanceToSlAtExit?: number | null;

  // TAKE_PROFIT-specific
  timeToTpSeconds?: number;
  mfeBeforeTp?: number;
  maeBeforeTp?: number;
  maxProgressTowardTpPct?: number | null; // for trades that never reach TP

  // STOP_LOSS-specific
  timeToSlSeconds?: number;
  mfeBeforeSl?: number;
  maeBeforeSl?: number;
  wasProfitableBeforeSl?: boolean;
  maxProfitBeforeSl?: number;

  // Dead-mechanism documentation (2026-08-13 discovery): *Configured
  // reflects the saved config; *MechanismActive reflects what the engine
  // actually executed. False here means "does not exist in execution", not
  // "condition never triggered" — see execution_capabilities below.
  partialTpConfigured?: boolean;
  partialTpMechanismActive?: boolean;
  breakevenConfigured?: boolean;
  breakevenMechanismActive?: boolean;
  /** What this specific broker/instrument combo actually supported at trade time. */
  executionCapabilities?: {
    partialClose: boolean;
    moveSlAfterEntry: boolean;
    breakeven: boolean;
    trailingStop: boolean;
    maxHoldExit: boolean;
    fullTp: boolean;
    fullSl: boolean;
  };

  /** LEGACY_INCOMPLETE for any trade placed before this instrumentation —
   * never use such a trade to prove an exit-mechanism effect (no ground-truth
   * exit_reason/config_snapshot exists for it). Usable for P&L/WR/PF only. */
  dataQuality?: "INSTRUMENTED" | "LEGACY_INCOMPLETE";

  // Shadow post-exit market observation — analytical only, never read by any
  // trading decision. Populated (when possible) for MAX_HOLD_TIMEOUT exits.
  postExitPrice5m?: number;
  postExitPrice10m?: number;
  postExitPrice20m?: number;
  postExitPrice30m?: number;
  hypotheticalPnl5m?: number;
  hypotheticalPnl10m?: number;
  hypotheticalPnl20m?: number;
  hypotheticalPnl30m?: number;
  shadowCaptureStatus?: "PENDING" | "PARTIAL" | "COMPLETE" | "NOT_APPLICABLE";
}

export type TradeEventHandler = (log: TradeLog, meta?: { cooldownUntil?: number }) => void;
export type RiskStopHandler = (reasons: string[], pausedUntil?: number) => void;

export interface ScanSymbolResult {
  symbol: string;
  action:
    | "open-trade"
    | "session-closed"
    | "no-signal"
    | "low-confidence"
    | "too-confident"
    | "low-agreement"
    | "not-premium"
    | "volatility"
    | "traded"
    | "daily-limit"
    | "cooldown"
    | "correlated"
    | "news-block"
    | "not-tradeable"
    | "low-payout"
    | "risk-pause";
  direction?: "CALL" | "PUT" | null;
  confidence?: number;
  agreement?: number;
  note?: string;
}

export interface ScanResult {
  time: number;
  results: ScanSymbolResult[];
}

export type ScanResultHandler = (result: ScanResult) => void;

// ─── P&L / trade-count helpers ────────────────────────────────────────────────

export function todayPnl(logs: TradeLog[]): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return logs
    .filter((l) => l.time >= start.getTime() && (l.status === "won" || l.status === "lost"))
    .reduce((sum, l) => sum + l.profit, 0);
}

/**
 * Trades that count toward the daily cap: positions actually placed (or being
 * placed). Cooldown markers, risk-stop markers and failed buys previously
 * consumed the budget too — a flaky connection could eat the whole day's
 * allowance without a single position (audit fix).
 */
export function todayTradeCount(logs: TradeLog[]): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return logs.filter(
    (l) =>
      l.time >= start.getTime() &&
      l.stake > 0 &&
      (l.status === "pending" || l.status === "open" || l.status === "won" || l.status === "lost"),
  ).length;
}

export function allTimePnl(logs: TradeLog[]): number {
  return logs
    .filter((l) => l.status === "won" || l.status === "lost")
    .reduce((sum, l) => sum + l.profit, 0);
}

/**
 * Consecutive losses at the head of the log, optionally scoped to one symbol.
 * Without a symbol, a losing streak on ONE instrument would otherwise trip the
 * same counter as every other symbol combined — too aggressive when scanning
 * many markets, and not targeted at whichever symbol is actually failing.
 */
export function countConsecutiveLosses(logs: TradeLog[], symbol?: string): number {
  let count = 0;
  for (const l of logs) {
    if (symbol && l.symbol !== symbol) continue;
    if (l.status === "lost") count++;
    else if (l.status === "won") break;
  }
  return count;
}

/**
 * Rolling win rate for one symbol over its last N closed trades. Complements
 * countConsecutiveLosses: a streak counter resets to 0 on a single win, so a
 * symbol going W-L-W-L-W-L (50% but never 2 losses in a row) sails through
 * the streak gate forever even though it's a coin flip against a payout that
 * needs >50% to break even. This looks at the actual rate instead of a streak.
 */
export function symbolRollingStats(
  logs: TradeLog[],
  symbol: string,
  lookback = 10,
): { trades: number; winRate: number } {
  const closed = logs
    .filter((l) => l.symbol === symbol && (l.status === "won" || l.status === "lost"))
    .slice(0, lookback);
  const wins = closed.filter((l) => l.status === "won").length;
  return { trades: closed.length, winRate: closed.length > 0 ? wins / closed.length : 1 };
}

// ─── Correlation ──────────────────────────────────────────────────────────────

// Pairs that share high exposure — only one from each group should be active at a time.
// All USD majors are one and the same dollar bet (directly or inversely correlated):
// EURUSD PUT + AUDUSD PUT is a doubled stake on USD strength, not two independent trades.
// Gold/silver trade in near-lockstep (both precious metals, same USD-strength
// and risk-sentiment drivers) — same-direction XAUUSD + XAGUSD is a doubled bet.
export const CORRELATION_GROUPS: string[][] = [
  ["frxEURUSD", "frxGBPUSD", "frxAUDUSD", "frxUSDJPY", "frxUSDCAD", "frxUSDCHF"],
  ["frxEURGBP", "frxEURJPY", "frxGBPJPY"],
  ["cryBTCUSD", "cryETHUSD", "cryLTCUSD"],
  ["frxXAUUSD", "frxXAGUSD"],
];

// USD is the BASE currency for these three (price = how many JPY/CAD/CHF per
// USD), so CALL means USD strengthens — the opposite convention from
// EURUSD/GBPUSD/AUDUSD, where USD is the QUOTE currency and CALL means USD
// *weakens*. Comparing raw CALL/PUT across the whole USD-majors group without
// correcting for this mixed convention gets the polarity backwards for any
// cross-type pair: EURUSD CALL + USDCHF PUT are BOTH bets on USD weakness
// (doubled exposure) but look like opposite raw directions, so they used to
// sail past the filter; EURUSD CALL + USDJPY CALL "roughly cancel" (per the
// comment below) but share the same raw direction, so they used to get
// blocked instead — exactly backwards in both cases.
const USD_BASE_PAIRS = new Set(["frxUSDJPY", "frxUSDCAD", "frxUSDCHF"]);

function usdBias(symbol: string, direction: "CALL" | "PUT"): "CALL" | "PUT" {
  return USD_BASE_PAIRS.has(symbol) ? (direction === "CALL" ? "PUT" : "CALL") : direction;
}

// Blocking is direction-aware: two correlated pairs traded in OPPOSITE
// directions aren't a doubled bet (e.g. EURUSD CALL + USDJPY CALL roughly
// cancel — one is long EUR/USD, the other long USD/JPY). Only the SAME
// direction on both doubles the exposure (EURUSD PUT + AUDUSD PUT = both
// long USD). Blanket-blocking regardless of direction was too aggressive
// for a watchlist made up entirely of one correlation group — it collapsed
// to a single concurrent trade for such users.
export function isCorrelatedWithActive(
  symbol: string,
  direction: "CALL" | "PUT",
  activeSymbols: Map<string, "CALL" | "PUT">,
): boolean {
  const group = CORRELATION_GROUPS.find((g) => g.includes(symbol));
  if (!group) return false;
  const bias = usdBias(symbol, direction);
  return group.some((s) => {
    const activeDir = activeSymbols.get(s);
    return s !== symbol && activeDir !== undefined && usdBias(s, activeDir) === bias;
  });
}

// ─── Time-of-day edge detection ───────────────────────────────────────────────

/**
 * Tracks P&L by UTC hour from recent closed trades. After enough samples
 * (hourlyEdgeLookback), hours with negative P&L are flagged as "blocked"
 * so the bot skips them — the live analysis showed 21h-02h UTC generated
 * the bulk of losses while London/NY hours were near break-even.
 */
export function getBlockedHours(logs: TradeLog[], lookback: number): Set<number> {
  const hourlyPnl: Map<number, { pnl: number; count: number }> = new Map();
  for (const l of logs) {
    if (l.status !== "won" && l.status !== "lost") continue;
    const hour = new Date(l.time).getUTCHours();
    const entry = hourlyPnl.get(hour) ?? { pnl: 0, count: 0 };
    entry.pnl += l.profit;
    entry.count++;
    hourlyPnl.set(hour, entry);
  }
  const blocked = new Set<number>();
  for (const [hour, stats] of hourlyPnl) {
    if (stats.count >= lookback && stats.pnl < 0) {
      blocked.add(hour);
    }
  }
  return blocked;
}

export function isHourBlocked(logs: TradeLog[], lookback: number): boolean {
  const blocked = getBlockedHours(logs, lookback);
  const currentHour = new Date().getUTCHours();
  return blocked.has(currentHour);
}

// ─── Progressive stake reduction ──────────────────────────────────────────────

/**
 * Gradual stake reduction after each consecutive loss (per symbol).
 * - 0 losses: full stake
 * - 1 loss:  -25%
 * - 2 losses: -50%
 * - 3+ losses: triggers cooldown (handled by existing maxConsecutiveLosses)
 * More granular than the existing all-or-nothing adaptive stake.
 */
export function computeProgressiveStake(baseStake: number, consecutiveLosses: number): number {
  if (consecutiveLosses <= 0) return baseStake;
  const reduction = Math.min(0.75, consecutiveLosses * 0.25);
  return Math.max(1, Math.round(baseStake * (1 - reduction) * 100) / 100);
}

// ─── Dynamic Stake Scaling by AI Confidence ─────────────────────────────────

/**
 * Scales the stake dynamically according to AI signal confidence and TF agreement:
 * - Confidence >= 80% with 100% TF agreement (4/4 TF) -> 2.0x base stake
 * - Confidence >= 75% -> 1.5x base stake
 * - Confidence 55%-74% -> 1.0x base stake
 */
export function computeConfidenceScaledStake(
  baseStake: number,
  confidence: number,
  tfAgreement: number,
  enabled: boolean = true,
): number {
  if (!enabled || baseStake <= 0) return baseStake;
  if (confidence >= 80 && tfAgreement >= 4) {
    return Math.round(baseStake * 2.0 * 100) / 100;
  }
  if (confidence >= 75) {
    return Math.round(baseStake * 1.5 * 100) / 100;
  }
  return baseStake;
}

// ─── Position Trailing Stop & Auto Break-Even ────────────────────────────────

/**
 * Position-level Trailing Stop & Auto Break-Even logic:
 * When position profit reaches 50% of target profit, set stop-loss to entry price (Break-Even).
 * Trailing Stop maintains a trailing buffer as profit increases.
 */
export function computePositionTrailingStop(
  entryPrice: number,
  currentPrice: number,
  direction: "CALL" | "PUT" | "MULTUP" | "MULTDOWN",
  targetProfitUsd: number,
  currentPnlUsd: number,
  currentStopLossUsd: number,
  autoBreakEvenEnabled: boolean = true,
  trailingStopEnabled: boolean = true,
): { newStopLossUsd: number; isBreakEven: boolean; isTrailing: boolean } {
  let isBreakEven = false;
  let isTrailing = false;
  let newStopLossUsd = currentStopLossUsd;

  // Auto Break-Even: when P&L reaches >= 50% of target profit, move SL to 0 ($0 risk)
  if (autoBreakEvenEnabled && targetProfitUsd > 0 && currentPnlUsd >= targetProfitUsd * 0.5) {
    newStopLossUsd = Math.max(newStopLossUsd, 0);
    isBreakEven = true;
  }

  // Trailing Stop: trailing buffer locking in 70% of peak P&L achieved
  if (trailingStopEnabled && currentPnlUsd > 0) {
    const trailingThreshold = currentPnlUsd * 0.7;
    if (trailingThreshold > newStopLossUsd) {
      newStopLossUsd = Math.round(trailingThreshold * 100) / 100;
      isTrailing = true;
    }
  }

  return { newStopLossUsd, isBreakEven, isTrailing };
}

// ─── Dynamic minConfidence based on payout ────────────────────────────────────

/**
 * Calibrates the minimum confidence threshold against the breakeven win rate
 * implied by the current payout ratio. For a payout of 0.75 (75%), the
 * breakeven win rate is 1/(1+0.75) = 57.1%. We add a safety margin above
 * that to ensure positive expectancy.
 *
 * Formula: minConfidence = breakevenWinRate + safetyMargin
 * Clamped to [55, 85] to stay reasonable.
 */
export function computeDynamicMinConfidence(
  payoutRatio: number,
  safetyMargin: number,
  baseMinConfidence: number,
): number {
  if (payoutRatio <= 0) return baseMinConfidence;
  const breakeven = (1 / (1 + payoutRatio)) * 100;
  const dynamic = breakeven + safetyMargin;
  return Math.round(Math.min(85, Math.max(55, dynamic)));
}

// ─── Confluence scoring ───────────────────────────────────────────────────────

/**
 * Quality-weighted confluence score for a set of TF signals.
 * Instead of a binary majority vote (3/4 or 4/4 TFs), each TF's signal is
 * weighted by its quality grade:
 *   premium = 1.5, good = 1.0, weak = 0.3
 * The weighted scores are summed per direction (BUY/SELL), and the dominant
 * direction wins only if its weighted share exceeds 60%.
 */
export function computeConfluenceScore(tfSignals: TfSignalMap): {
  direction: "CALL" | "PUT" | null;
  weightedConfidence: number;
  agreement: number;
  blockers: string[];
} {
  const qualityWeight: Record<string, number> = { premium: 1.5, good: 1.0, weak: 0.3 };
  let bullScore = 0;
  let bearScore = 0;
  let totalWeight = 0;
  let bullCount = 0;
  let bearCount = 0;
  const blockers: string[] = [];

  for (const tf of TIMEFRAMES) {
    const sig = tfSignals[tf];
    if (!sig || sig.direction === "HOLD" || sig.triggers[0] === "insufficient-data") continue;
    const w = qualityWeight[sig.quality ?? "weak"] ?? 1.0;
    totalWeight += w;
    if (sig.direction === "BUY") {
      bullScore += sig.confidence * w;
      bullCount++;
    } else if (sig.direction === "SELL") {
      bearScore += sig.confidence * w;
      bearCount++;
    }
  }

  if (totalWeight === 0) return { direction: null, weightedConfidence: 0, agreement: 0, blockers };

  const bullShare = bullScore / (bullScore + bearScore || 1);
  const bearShare = bearScore / (bullScore + bearScore || 1);

  let direction: "CALL" | "PUT" | null = null;
  if (bullShare >= 0.6 && bullScore > bearScore) direction = "CALL";
  else if (bearShare >= 0.6 && bearScore > bullScore) direction = "PUT";

  if (!direction) {
    blockers.push("Confluence insuffisante — aucune direction dominante (>= 60% du score pondere)");
  }

  const weightedConfidence = direction
    ? Math.round(Math.min(95, Math.max(bullScore, bearScore) / totalWeight))
    : 0;
  const agreement = direction === "CALL" ? bullCount : direction === "PUT" ? bearCount : 0;

  return { direction, weightedConfidence, agreement, blockers };
}

// ─── Adaptive stake ───────────────────────────────────────────────────────────

export function computeAdaptiveStake(baseStake: number, recentLogs: TradeLog[]): number {
  const closed = recentLogs.filter((l) => l.status === "won" || l.status === "lost").slice(0, 20);
  if (closed.length < 5) return baseStake; // not enough data yet

  const wins = closed.filter((l) => l.status === "won").length;
  const winRate = wins / closed.length;

  // Reduce stake proportionally to under-performance
  if (winRate < 0.35) return Math.max(1, baseStake * 0.25); // -75%
  if (winRate < 0.45) return Math.max(1, baseStake * 0.5); // -50%
  if (winRate < 0.55) return Math.max(1, baseStake * 0.75); // -25%
  return baseStake; // normal
}

/** Kelly fraction f* = p - (1-p)/b, for win probability p and net payout odds b. */
export function computeKellyFraction(winRate: number, payoutRatio: number): number {
  if (payoutRatio <= 0) return 0;
  return Math.max(0, winRate - (1 - winRate) / payoutRatio);
}

// ─── Multi-timeframe aggregation ──────────────────────────────────────────────

export const TIMEFRAMES = ["5m", "15m", "1H", "4H"] as const;

export const TF_DURATION_MAP: Record<string, number> = {
  "5m": 5,
  "15m": 15,
  "1H": 30,
  "4H": 60,
};

export interface SymbolAnalysis {
  direction: "CALL" | "PUT" | null;
  confidence: number;
  agreement: number;
  premiumCount: number; // how many timeframes graded PREMIUM
  volatilityPct: number; // current ATR% on the base timeframe
  volatilityRatio: number; // current ATR% vs this symbol's own recent median (1 = normal)
  blockers: string[]; // reasons signals were rejected
  dominantTf: string | null; // TF with highest confidence signal
  suggestedDuration: number; // optimal contract duration in minutes
  trendAlignmentScore: number; // 0-4: how many TFs agree on direction
  patternBonus: number; // extra confidence from candle patterns
  strategyVote?: "BUY" | "SELL" | null; // vote from the user's custom /strategies rules, if any apply
  components?: SignalComponent[]; // scoring components that drove this trade — feeds adaptive weight learning
}

export type TfSignalMap = Partial<Record<(typeof TIMEFRAMES)[number], GeneratedSignal>>;

export const EMPTY_ANALYSIS = (
  blockers: string[],
  volatilityPct = 0,
  volatilityRatio = 1,
  dominantTf: string | null = null,
  suggestedDuration = 15,
): SymbolAnalysis => ({
  direction: null,
  confidence: 0,
  agreement: 0,
  premiumCount: 0,
  volatilityPct,
  volatilityRatio,
  blockers,
  dominantTf,
  suggestedDuration,
  trendAlignmentScore: 0,
  patternBonus: 0,
});

/**
 * Pure decision layer: given one GeneratedSignal per timeframe (already computed),
 * applies the exact same majority-vote + 4H-veto + Trend-Alignment-Score + pattern-bonus
 * logic the live engine uses. Shared by the live engines AND the historical
 * multi-timeframe backtest so they can never drift apart.
 */
export function isCrashSymbol(symbol?: string): boolean {
  if (!symbol) return false;
  return symbol.toUpperCase().includes("CRASH");
}

export function aggregateTfSignals(
  tfSignals: TfSignalMap,
  volatilityPct: number,
  volatilityRatio: number,
  veto4h: Veto4hMode = "strong-only",
  minDurationMinutes = 0,
  dailySignal?: GeneratedSignal,
  vetoDaily: Veto4hMode = "off",
  opts?: {
    symbol?: string;
    confluenceMode?: "vote" | "weighted";
    adxFilterMode?: "off" | "penalize" | "block";
    adxBlockThreshold?: number;
    adxStrongThreshold?: number;
  },
): SymbolAnalysis {
  const results: string[] = [];
  const qualities: string[] = [];
  const blockers = new Set<string>();
  const tfDirections: Record<string, "BUY" | "SELL"> = {};
  const tfQuality: Record<string, GeneratedSignal["quality"]> = {};
  let totalConf = 0;
  let bestConf = 0;
  let dominantTf: string | null = null;
  let patternBonus = 0;

  for (const tf of TIMEFRAMES) {
    const sig = tfSignals[tf];
    if (!sig) continue;
    if (sig.blockers) sig.blockers.forEach((b) => blockers.add(`${tf}: ${b}`));
    if (sig.direction === "HOLD" || sig.triggers[0] === "insufficient-data") continue;

    // Record TF direction even if weak (used for cross-TF alignment)
    tfDirections[tf] = sig.direction as "BUY" | "SELL";
    tfQuality[tf] = sig.quality;

    if (sig.quality === "weak") continue; // ignore weak votes for scoring
    results.push(sig.direction);
    qualities.push(sig.quality ?? "weak");
    totalConf += sig.confidence;

    // Accumulate pattern bonus from 15m (most actionable TF)
    if (tf === "15m" && sig.patterns) {
      for (const p of sig.patterns) patternBonus += p.strength * 2;
    }

    // A TF whose natural duration is shorter than the instrument's minimum
    // contract length can't actually be traded at its own timeframe — e.g. a
    // 5m signal on forex (15min minimum) would otherwise become "dominant"
    // and get its suggested 5min duration force-stretched to 15min downstream,
    // holding a short-term momentum read for 3x longer than it was calibrated
    // for. Such a TF still counts toward direction/confidence above; it's
    // just ineligible to set the traded duration.
    const tfDuration = TF_DURATION_MAP[tf] ?? 15;
    if (tfDuration >= minDurationMinutes && sig.confidence > bestConf) {
      bestConf = sig.confidence;
      dominantTf = tf;
    }
  }

  const suggestedDuration = dominantTf
    ? (TF_DURATION_MAP[dominantTf] ?? 15)
    : Math.max(15, minDurationMinutes);

  if (!results.length) {
    return EMPTY_ANALYSIS([...blockers], volatilityPct, volatilityRatio, null, 15);
  }

  // ── ADX regime detection ────────────────────────────────────────────────────
  // Extract ADX from the 15m signal triggers (already computed in generateSignal)
  // If ADX < threshold and mode is "block", hard-reject the trade.
  // If mode is "penalize", apply a confidence penalty.
  const adxFilterMode = opts?.adxFilterMode ?? "off";
  const adxBlockThreshold = opts?.adxBlockThreshold ?? 20;
  const adxStrongThreshold = opts?.adxStrongThreshold ?? 25;
  let adxPenalty = 0;
  let adxBlocked = false;

  // Parse ADX value from 15m signal triggers (e.g. "ADX 28 — tendance forte")
  const sig15m = tfSignals["15m"];
  if (sig15m && adxFilterMode !== "off") {
    const adxTrigger = sig15m.triggers.find((t) => t.startsWith("ADX"));
    const adxBlocker = sig15m.blockers?.find((b) => b.startsWith("ADX"));
    const adxText = adxTrigger ?? adxBlocker;
    if (adxText) {
      const adxMatch = adxText.match(/ADX\s+(\d+)/);
      if (adxMatch) {
        const adxValue = Number(adxMatch[1]);
        if (adxValue < adxBlockThreshold) {
          if (adxFilterMode === "block") {
            blockers.add(`ADX ${adxValue} < ${adxBlockThreshold} — marché en range, trade bloqué`);
            adxBlocked = true;
          } else if (adxFilterMode === "penalize") {
            adxPenalty = 15;
            blockers.add(`ADX ${adxValue} < ${adxBlockThreshold} — pénalité -15`);
          }
        }
      }
    }
  }
  if (adxBlocked) {
    return EMPTY_ANALYSIS([...blockers], volatilityPct, volatilityRatio, null, 15);
  }

  // ── Confluence scoring mode ─────────────────────────────────────────────────
  const confluenceMode = opts?.confluenceMode ?? "vote";
  if (confluenceMode === "weighted") {
    const confluence = computeConfluenceScore(tfSignals);
    if (!confluence.direction) {
      confluence.blockers.forEach((b) => blockers.add(b));
      return EMPTY_ANALYSIS([...blockers], volatilityPct, volatilityRatio, null, 15);
    }
    // Use weighted confidence as the base, then apply existing TAS bonus + pattern bonus
    // Override the vote-based direction with the weighted one
    const rawDirection = confluence.direction;
    if (rawDirection === "PUT" && opts?.symbol && !isCrashSymbol(opts.symbol)) {
      blockers.add(`Vente PUT / MULTDOWN désactivée sur ${opts.symbol} (filtre directionnel asymétrique: PUT réservé aux indices CRASH)`);
      return EMPTY_ANALYSIS([...blockers], volatilityPct, volatilityRatio, dominantTf, suggestedDuration);
    }
    if (rawDirection === "CALL" && opts?.symbol && isCrashSymbol(opts.symbol)) {
      blockers.add(`Achat CALL / MULTUP désactivé sur ${opts.symbol} (filtre directionnel asymétrique: MULTDOWN uniquement sur indices CRASH)`);
      return EMPTY_ANALYSIS([...blockers], volatilityPct, volatilityRatio, dominantTf, suggestedDuration);
    }
    const signalBias = rawDirection === "CALL" ? "BUY" : "SELL";
    const trendAlignmentScore = Object.values(tfDirections).filter((d) => d === signalBias).length;

    // 4H veto still applies
    const h4dir = tfDirections["4H"];
    if (h4dir && h4dir !== signalBias && veto4h !== "off") {
      const h4strong = tfQuality["4H"] !== undefined && tfQuality["4H"] !== "weak";
      if (veto4h === "always" || h4strong) {
        blockers.add(`4H contre-tendance (${h4dir}) — trade annulé`);
        return EMPTY_ANALYSIS(
          [...blockers],
          volatilityPct,
          volatilityRatio,
          dominantTf,
          suggestedDuration,
        );
      }
      blockers.add(`4H contre-tendance faible (${h4dir}) — toléré`);
    }

    // Daily veto still applies
    if (dailySignal && dailySignal.direction !== "HOLD" && vetoDaily !== "off") {
      const dDir = dailySignal.direction;
      if (dDir !== signalBias) {
        const dStrong = dailySignal.quality !== undefined && dailySignal.quality !== "weak";
        if (vetoDaily === "always" || dStrong) {
          blockers.add(`Daily contre-tendance (${dDir}) — trade annulé`);
          return EMPTY_ANALYSIS(
            [...blockers],
            volatilityPct,
            volatilityRatio,
            dominantTf,
            suggestedDuration,
          );
        }
        blockers.add(`Daily contre-tendance faible (${dDir}) — toléré`);
      }
    }

    // Build confidence from weighted score + TAS bonus + pattern bonus - ADX penalty
    let avgConf = confluence.weightedConfidence;
    if (trendAlignmentScore >= 4) avgConf = Math.min(95, avgConf + 10);
    else if (trendAlignmentScore === 3) avgConf = Math.min(95, avgConf + 6);
    else if (trendAlignmentScore <= 1) avgConf = Math.max(0, avgConf - 10);
    avgConf = Math.min(95, avgConf + Math.min(10, patternBonus));
    avgConf = Math.max(0, avgConf - adxPenalty);

    const premiumCount = qualities.filter((q) => q === "premium").length;
    const components: SignalComponent[] = [];
    for (const tf of TIMEFRAMES) {
      const sig = tfSignals[tf];
      if (sig?.direction === signalBias && sig.components) components.push(...sig.components);
    }

    return {
      direction: rawDirection,
      confidence: Math.round(avgConf),
      agreement: confluence.agreement,
      premiumCount,
      volatilityPct,
      volatilityRatio,
      blockers: [...blockers],
      dominantTf,
      suggestedDuration,
      trendAlignmentScore,
      patternBonus,
      components: components.length ? components : undefined,
    };
  }

  // ── Standard vote mode (existing logic) ─────────────────────────────────────
  const buys = results.filter((r) => r === "BUY").length;
  const sells = results.filter((r) => r === "SELL").length;
  const rawDirection: "CALL" | "PUT" | null = buys > sells ? "CALL" : sells > buys ? "PUT" : null;

  if (
    !rawDirection ||
    (rawDirection === "PUT" && opts?.symbol && !isCrashSymbol(opts.symbol)) ||
    (rawDirection === "CALL" && opts?.symbol && isCrashSymbol(opts.symbol))
  ) {
    if (rawDirection === "PUT" && opts?.symbol && !isCrashSymbol(opts.symbol)) {
      blockers.add(`Vente PUT / MULTDOWN désactivée sur ${opts.symbol} (filtre directionnel asymétrique: PUT réservé aux indices CRASH)`);
    }
    if (rawDirection === "CALL" && opts?.symbol && isCrashSymbol(opts.symbol)) {
      blockers.add(`Achat CALL / MULTUP désactivé sur ${opts.symbol} (filtre directionnel asymétrique: MULTDOWN uniquement sur indices CRASH)`);
    }
    return EMPTY_ANALYSIS(
      [...blockers],
      volatilityPct,
      volatilityRatio,
      dominantTf,
      suggestedDuration,
    );
  }

  const signalBias = rawDirection === "CALL" ? "BUY" : "SELL";

  // ── Trend Alignment Score (TAS) ────────────────────────────────────────────
  // Count how many TFs explicitly agree with the final direction
  const trendAlignmentScore = Object.values(tfDirections).filter((d) => d === signalBias).length;

  // VETO rule: a contrarian 4H can cancel the trade. "strong-only" (default)
  // requires the 4H signal itself to be confident (good/premium) — a weak,
  // barely-there 4H lean shouldn't kill an otherwise clean 15m setup.
  const h4dir = tfDirections["4H"];
  if (h4dir && h4dir !== signalBias && veto4h !== "off") {
    const h4strong = tfQuality["4H"] !== undefined && tfQuality["4H"] !== "weak";
    if (veto4h === "always" || h4strong) {
      blockers.add(`4H contre-tendance (${h4dir}) — trade annulé`);
      return EMPTY_ANALYSIS(
        [...blockers],
        volatilityPct,
        volatilityRatio,
        dominantTf,
        suggestedDuration,
      );
    }
    blockers.add(`4H contre-tendance faible (${h4dir}) — toléré`);
  }

  // VETO rule (optional, off by default): a contrarian Daily trend can cancel
  // the trade — same "strong-only cancels, weak is tolerated" pattern as 4H,
  // one timeframe higher. Independent of the TIMEFRAMES loop above (Daily
  // isn't a candidate for dominantTf/suggestedDuration — a 15min-1h binary
  // contract has no business being "held" at a daily-chart duration).
  if (dailySignal && dailySignal.direction !== "HOLD" && vetoDaily !== "off") {
    const dDir = dailySignal.direction;
    if (dDir !== signalBias) {
      const dStrong = dailySignal.quality !== undefined && dailySignal.quality !== "weak";
      if (vetoDaily === "always" || dStrong) {
        blockers.add(`Daily contre-tendance (${dDir}) — trade annulé`);
        return EMPTY_ANALYSIS(
          [...blockers],
          volatilityPct,
          volatilityRatio,
          dominantTf,
          suggestedDuration,
        );
      }
      blockers.add(`Daily contre-tendance faible (${dDir}) — toléré`);
    }
  }

  // Confidence bonus based on alignment
  let avgConf = totalConf / results.length;
  if (trendAlignmentScore >= 4)
    avgConf = Math.min(95, avgConf + 10); // all 4 TFs agree
  else if (trendAlignmentScore === 3)
    avgConf = Math.min(95, avgConf + 6); // 3 TFs agree
  else if (trendAlignmentScore <= 1) avgConf = Math.max(0, avgConf - 10); // weak alignment

  // Pattern bonus (capped at +10 to avoid over-confidence)
  avgConf = Math.min(95, avgConf + Math.min(10, patternBonus));

  // ADX penalty (vote mode)
  avgConf = Math.max(0, avgConf - adxPenalty);

  const premiumCount = qualities.filter((q) => q === "premium").length;
  const agreement = rawDirection === "CALL" ? buys : sells;

  // Union of components from every TF that agreed with the final direction — the
  // full "coalition" that drove this trade, for later win/loss attribution.
  const components: SignalComponent[] = [];
  for (const tf of TIMEFRAMES) {
    const sig = tfSignals[tf];
    if (sig?.direction === signalBias && sig.components) components.push(...sig.components);
  }

  return {
    direction: rawDirection,
    confidence: avgConf,
    agreement,
    premiumCount,
    volatilityPct,
    volatilityRatio,
    blockers: [...blockers],
    dominantTf,
    suggestedDuration,
    trendAlignmentScore,
    patternBonus,
    components: components.length ? components : undefined,
  };
}

// ─── Shared symbol analysis (pluggable data source) ──────────────────────────

export interface CandleBar {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

/** Median of the given values — used to establish each symbol's own volatility baseline. */
export function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export type CandleFetcher = (
  symbol: string,
  granularitySeconds: number,
  count: number,
) => Promise<CandleBar[]>;

export const GRANULARITY_SECONDS: Record<(typeof TIMEFRAMES)[number], number> = {
  "5m": 300,
  "15m": 900,
  "1H": 3600,
  "4H": 14400,
};

/**
 * Fetches all 4 timeframes through the provided fetcher and aggregates them —
 * the environment-independent core of analyzeSymbol. The browser engine wraps
 * this with learned weights + custom-strategy overlay; the server engine uses
 * it directly.
 */
export async function analyzeSymbolCore(
  symbolDeriv: string,
  fetchCandlesFn: CandleFetcher,
  opts: {
    weights?: Partial<Record<SignalComponent["name"], number>>;
    veto4h?: Veto4hMode;
    vetoDaily?: Veto4hMode;
    confluenceMode?: "vote" | "weighted";
    adxFilterMode?: "off" | "penalize" | "block";
    adxBlockThreshold?: number;
    adxStrongThreshold?: number;
  } = {},
): Promise<{ analysis: SymbolAnalysis; candles15m: CandleBar[] | null }> {
  const { atr } = await import("./indicators");
  const tfSignals: TfSignalMap = {};
  let volatilityPct = 0;
  let volatilityRatio = 1;
  let candles15m: CandleBar[] | null = null;

  for (const tf of TIMEFRAMES) {
    try {
      const candles = await fetchCandlesFn(symbolDeriv, GRANULARITY_SECONDS[tf], 250);
      if (!candles.length) continue;

      // Volatility from the entry timeframe (15m), normalized against this
      // symbol's OWN recent ATR% distribution — a flat global cutoff either
      // over-restricts calm instruments (major forex) or under-restricts violent
      // ones (Volatility 100), so we also track a relative ratio.
      if (tf === "15m") {
        candles15m = candles;
        const highs = candles.map((c) => c.high),
          lows = candles.map((c) => c.low),
          closes = candles.map((c) => c.close);
        const atrSeries = atr(highs, lows, closes, 14);
        const price = closes[closes.length - 1];
        const atrNow = atrSeries[atrSeries.length - 1];
        if (atrNow !== null && price > 0) volatilityPct = (atrNow / price) * 100;

        const atrPctSeries = atrSeries
          .map((v, i) => (v !== null && closes[i] > 0 ? (v / closes[i]) * 100 : null))
          .filter((v): v is number => v !== null)
          .slice(0, -1); // exclude the current (possibly spiking) bar from its own baseline
        const baseline = median(atrPctSeries.slice(-100));
        // Both sides must be in ATR-PERCENT: comparing the absolute ATR (price
        // units) to a %-baseline made the ratio ~price-dependent — ~600x on
        // BTC (64k$ price) so crypto was always "abnormally volatile", ~0.01x
        // on forex so the gate never fired there. Dead on forex, spuriously
        // blocking on crypto — normalized, it finally does its actual job.
        if (baseline > 0 && atrNow !== null && price > 0)
          volatilityRatio = ((atrNow / price) * 100) / baseline;
      }

      tfSignals[tf] = generateSignal(candles, { weights: opts.weights });
    } catch {
      /* ignore */
    }
  }

  // Daily bias is fetched separately from the TIMEFRAMES loop above — it's a
  // veto-only input (off by default), never a candidate for dominantTf, since
  // a day-long "duration" makes no sense for a 15min-1h binary contract.
  let dailySignal: GeneratedSignal | undefined;
  if ((opts.vetoDaily ?? "off") !== "off") {
    try {
      const daily = await fetchCandlesFn(symbolDeriv, 86_400, 250);
      if (daily.length) dailySignal = generateSignal(daily, { weights: opts.weights });
    } catch {
      /* ignore — veto simply doesn't apply this scan */
    }
  }

  const analysis = aggregateTfSignals(
    tfSignals,
    volatilityPct,
    volatilityRatio,
    opts.veto4h ?? "strong-only",
    minContractMinutes(symbolDeriv),
    dailySignal,
    opts.vetoDaily ?? "off",
    {
      symbol: symbolDeriv,
      confluenceMode: opts.confluenceMode,
      adxFilterMode: opts.adxFilterMode,
      adxBlockThreshold: opts.adxBlockThreshold,
      adxStrongThreshold: opts.adxStrongThreshold,
    },
  );
  return { analysis, candles15m };
}
