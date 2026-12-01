/**
 * Trade Reconciliation Engine (Section 35 & 36 - Spécification V3).
 * Compare périodiquement les positions enregistrées en base SQLite locale avec les contrats réellement ouverts chez Deriv.
 * Détecte les désynchronisations (trades orphelins, contrats non suivis) et garantit la reprise d'état après redémarrage.
 */

import { getDb } from "./db.server";
import { FEATURE_FLAGS } from "./feature-flags.server";
import { getLossStreakState, recordTradeOutcome } from "./loss-streak-circuit-breaker.server";

export interface ReconciliationReport {
  timestamp: string;
  preset: string;
  localOpenCount: number;
  derivOpenCount: number;
  matchedCount: number;
  reconciledOrphans: number;
  untrackedDerivCount: number;
  hasDesyncError: boolean;
  status: "OK" | "RECONCILED_ORPHANS" | "DESYNC_ERROR";
  details: string[];
}

export function reconcileUserPositions(
  userId: number,
  preset: string,
  localOpenTrades: { id: string; symbol: string; derivContractId?: string; openPrice: number }[],
  liveDerivPositions: { contract_id: string; symbol: string; buy_price: number; profit: number }[],
  /** Real realised P&L per contract id (Deriv profit_table). When a trade
   * closed at the broker we record this instead of a fake 0. */
  realProfits: ReadonlyMap<string, number> = new Map(),
): ReconciliationReport {
  const db = getDb();
  const details: string[] = [];

  let matchedCount = 0;
  let reconciledOrphans = 0;
  let untrackedDerivCount = 0;

  const liveContractIds = new Set(liveDerivPositions.map((p) => String(p.contract_id)));

  // 1. Vérifier chaque trade ouvert localement en DB
  let lastClosedAt = 0;
  for (const localTrade of localOpenTrades) {
    if (!localTrade.derivContractId) {
      matchedCount++;
      continue;
    }

    if (liveContractIds.has(String(localTrade.derivContractId))) {
      matchedCount++;
    } else {
      // Trade marqué 'open' en DB mais absent du portefeuille Deriv -> Réconciliation
      try {
        const existing = db
          .prepare(`SELECT status, strategy, mode FROM bot_trades WHERE id = ? AND user_id = ?`)
          .get(localTrade.id, userId) as
          | { status: string; strategy: string | null; mode: string | null }
          | undefined;

        // Idempotency / race guard: if subscribeContract already settled this
        // trade while getOpenPositions/getProfitTable were in flight, never
        // overwrite its real status, profit, or exit_reason.
        if (!existing || (existing.status !== "open" && existing.status !== "pending")) {
          continue;
        }

        const real = realProfits.get(String(localTrade.derivContractId));
        const hasRealProfit = typeof real === "number" && Number.isFinite(real);
        // Strictly monotonic closed_at across multi-orphan passes so restart
        // ordering (COALESCE(closed_at, time) DESC) matches recordTradeOutcome order.
        const closedAt = Math.max(Date.now(), lastClosedAt + 1);
        lastClosedAt = closedAt;

        // Real finite P&L known -> classify as won/lost so audits, stats, and
        // risk counters reflect the real outcome. Unknown/non-finite -> keep
        // 'closed' with a dedicated tag so stats exclude it instead of counting 0.
        const nextStatus: "won" | "lost" | "closed" = !hasRealProfit
          ? "closed"
          : real > 0
            ? "won"
            : "lost";
        const exitReason = hasRealProfit
          ? "RECONCILED_CLOSED_BY_BROKER"
          : "RECONCILED_PROFIT_UNKNOWN";

        const shouldRecordRiskOutcome =
          FEATURE_FLAGS.RISK_LOSS_STREAK_CIRCUIT_BREAKER_ENABLED &&
          (nextStatus === "won" || nextStatus === "lost") &&
          !!existing.strategy;
        const tradeMode: "demo" | "live" = existing.mode === "live" ? "live" : "demo";

        if (shouldRecordRiskOutcome) {
          getLossStreakState(userId, existing.strategy!, tradeMode);
        }

        let transitioned = false;
        db.transaction(() => {
          const updateRes = db.prepare(`
            UPDATE bot_trades
            SET status = ?, profit = ?, closed_at = COALESCE(closed_at, ?), exit_reason = ?
            WHERE id = ? AND user_id = ? AND status IN ('open', 'pending')
          `).run(
            nextStatus,
            hasRealProfit ? real : 0.0,
            closedAt,
            exitReason,
            localTrade.id,
            userId,
          );
          if (updateRes.changes === 1) {
            transitioned = true;
            if (shouldRecordRiskOutcome) {
              recordTradeOutcome(userId, existing.strategy!, nextStatus, tradeMode, closedAt);
            }
          }
        })();

        if (transitioned) {
          reconciledOrphans++;
          details.push(`Trade orphelin réconcilié : ${localTrade.symbol} (Contrat ID ${localTrade.derivContractId})`);
        }
      } catch (e) {
        console.error(`[reconciliation] Erreur MAJ DB pour trade ${localTrade.id}:`, (e as Error).message);
      }
    }
  }

  // 2. Vérifier les contrats ouverts chez Deriv non présents en DB
  const localContractIds = new Set(localOpenTrades.map((t) => String(t.derivContractId)).filter(Boolean));
  for (const livePos of liveDerivPositions) {
    if (!localContractIds.has(String(livePos.contract_id))) {
      untrackedDerivCount++;
      details.push(`Contrat Deriv non suivi en DB local : ${livePos.symbol} (ID ${livePos.contract_id})`);
    }
  }

  const hasDesyncError = untrackedDerivCount > 0 || reconciledOrphans > 0;
  let status: ReconciliationReport["status"] = "OK";
  if (untrackedDerivCount > 0) status = "DESYNC_ERROR";
  else if (reconciledOrphans > 0) status = "RECONCILED_ORPHANS";

  return {
    timestamp: new Date().toISOString(),
    preset,
    localOpenCount: localOpenTrades.length,
    derivOpenCount: liveDerivPositions.length,
    matchedCount,
    reconciledOrphans,
    untrackedDerivCount,
    hasDesyncError,
    status,
    details,
  };
}
