import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  CheckCircle2,
  Clock3,
  Eye,
  Loader2,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Target,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { relayPush } from "@/lib/notify-push";
import {
  ensurePushSubscription,
  isIosNonSafari,
  isIosNonStandalone,
  isPushSupported,
  subscribeToPush,
} from "@/lib/push";

import { computeOpportunityStake } from "@/lib/signal-core";
import { playOpenSound } from "@/lib/sounds";

export const Route = createFileRoute("/opportunities")({
  head: () => ({ meta: [{ title: "Opportunités — Au Pluriel" }] }),
  component: OpportunitiesPage,
});

type Decision = "take" | "wait" | "avoid";
// liquidity/gold/liquidityv2/goldv2 retired 2026-08-14 — see
// archive/oanda-gold-2026-08-14/README.md.
type Preset = "default" | "boom" | "boom900" | "vol75" | "rb100" | "crash" | "crash500" | "scalping" | "gold" | "crash900" | "boomv2" | "scalpingv2";

interface OpportunityItem {
  id: string;
  preset: Preset;
  presetLabel: string;
  active?: boolean;
  symbol: string;
  label: string;
  market: string;
  decision: Decision;
  direction: "CALL" | "PUT" | null;
  directionLabel: string;
  confidence: number;
  agreement: number;
  risk: "faible" | "modere" | "eleve";
  mode: "manual" | "demo" | "auto";
  instrument: "binary" | "multiplier";
  durationMinutes: number;
  takeProfitUsd: number | null;
  stopLossUsd: number | null;
  reasons: string[];
  blockers: string[];
  stats: {
    trades: number;
    winRate: number | null;
    pnl: number;
    expectancy: number | null;
    profitFactor: number | null;
  };
  updatedAt: number;
}

interface AvoidItem {
  preset: Preset;
  presetLabel: string;
  symbol: string;
  label: string;
  reason: string;
  stats: OpportunityItem["stats"];
}

interface OpportunitiesResponse {
  generatedAt: number;
  opportunities: OpportunityItem[];
  avoidList: AvoidItem[];
  summary: {
    take: number;
    wait: number;
    avoid: number;
    presets: number;
  };
}

const DECISION_COPY: Record<Decision, { label: string; icon: typeof Target; soft: string; badge: string }> = {
  take: {
    label: "Prendre",
    icon: CheckCircle2,
    soft: "bg-up/10 text-up border-up/30 shadow-[0_0_12px_rgba(16,185,129,0.2)]",
    badge: "bg-up text-white",
  },
  wait: {
    label: "Attendre",
    icon: Clock3,
    soft: "bg-amber-500/10 text-amber-300 border-amber-500/30 shadow-[0_0_12px_rgba(245,158,11,0.2)]",
    badge: "bg-amber-500 text-white",
  },
  avoid: {
    label: "Éviter",
    icon: ShieldAlert,
    soft: "bg-down/10 text-down border-down/30 shadow-[0_0_12px_rgba(239,68,68,0.2)]",
    badge: "bg-down text-white",
  },
};

const PRESET_STYLE: Record<Preset, string> = {
  default: "border-violet-500/30 bg-violet-500/10 text-violet-300",
  boom: "border-orange-500/30 bg-orange-500/10 text-orange-300",
  boom900: "border-sky-500/30 bg-sky-500/10 text-sky-300",
  vol75: "border-cyan-500/30 bg-cyan-500/10 text-cyan-300",
  rb100: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  crash: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  crash500: "border-red-500/30 bg-red-500/10 text-red-300",
  scalping: "border-blue-500/30 bg-blue-500/10 text-blue-300",
  gold: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  crash900: "border-rose-500/30 bg-rose-500/10 text-rose-300",
  boomv2: "border-orange-400/30 bg-orange-400/10 text-orange-200",
  scalpingv2: "border-indigo-500/30 bg-indigo-500/10 text-indigo-300",
};

function money(v: number) {
  return `${v >= 0 ? "+" : ""}$${v.toFixed(2)}`;
}

function pf(v: number | null) {
  return v === null ? "∞" : v.toFixed(2);
}

function OpportunitiesPage() {
  const [data, setData] = useState<OpportunitiesResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | Decision>("all");
  const [showResearch, setShowResearch] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [hasPushSub, setHasPushSub] = useState(false);
  const [pushLoading, setPushLoading] = useState(false);

  useEffect(() => {
    ensurePushSubscription().then((ok) => setHasPushSub(ok)).catch(() => {});
  }, []);

  async function handleSubscribePush() {
    setPushLoading(true);
    try {
      if (isIosNonSafari()) {
        toast.error("Sur iOS, veuillez utiliser Safari pour activer les notifications Push.");
        return;
      }
      if (isIosNonStandalone()) {
        toast.info("Sur iPhone/iPad: Touchez Partager ➔ 'Sur l'écran d'accueil' pour recevoir les notifications Push réelles avec l'écran verrouillé.", { duration: 8000 });
      }
      await subscribeToPush();
      setHasPushSub(true);
      toast.success("🔔 Notifications Push Mobile activées avec succès !");
      relayPush("⚡ Radar d'Opportunités Actif", "Vous recevrez désormais les signaux d'opportunités en direct sur votre téléphone.");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erreur activation push");
    } finally {
      setPushLoading(false);
    }
  }

  async function load(isSilent = false) {
    if (!isSilent) setLoading(true);
    setError(null);
    try {
      const res = await api.get<OpportunitiesResponse>("/api/opportunities");
      setData(res);

      // Trigger real OS mobile push notification when a high confidence trade is ready
      if (res.summary.take > 0 && res.opportunities.length > 0) {
        const top = res.opportunities.find((o) => o.decision === "take");
        if (top) {
          relayPush(
            `⚡ Signal Opportunité : ${top.label}`,
            `Signal prêt (${top.directionLabel}) · Confiance ${Math.round(top.confidence)}% · Preset ${top.presetLabel}`,
            `/manual-trader?symbol=${top.symbol}&direction=${top.direction}&preset=${top.preset}&take=1`
          );
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur de chargement");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(false);
    const refreshId = window.setInterval(() => void load(true), 30_000);
    const clockId = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => {
      window.clearInterval(refreshId);
      window.clearInterval(clockId);
    };
  }, []);

  const scanAgeSeconds = data ? Math.max(0, Math.floor((now - data.generatedAt) / 1_000)) : null;

  const scoped = useMemo(() => {
    const rows = data?.opportunities ?? [];
    return showResearch ? rows : rows.filter((o) => o.active);
  }, [data?.opportunities, showResearch]);

  const visible = useMemo(() => {
    const rows = scoped;
    return filter === "all" ? rows : rows.filter((o) => o.decision === filter);
  }, [scoped, filter]);

  const topTake = scoped.find((o) => o.decision === "take");
  const summary = {
    take: scoped.filter((o) => o.decision === "take").length,
    wait: scoped.filter((o) => o.decision === "wait").length,
    avoid: scoped.filter((o) => o.decision === "avoid").length,
    presets: new Set(scoped.map((o) => o.preset)).size,
  };

  return (
    <div className="mx-auto max-w-[1480px] space-y-6 px-4 py-4 sm:px-6 lg:px-8">
      {/* ── Header Cockpit ── */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between border-b border-white/10 pb-3.5 sm:pb-4">
        <div className="hidden md:flex items-center gap-3.5">
          <div className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-up/30 bg-up/10 text-up shadow-[0_0_20px_rgba(16,185,129,0.15)]">
            <Target className="h-5.5 w-5.5 animate-pulse" />
            <span className="absolute -top-1 -right-1 flex h-3 w-3">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-up opacity-75"></span>
              <span className="relative inline-flex rounded-full h-3 w-3 bg-up"></span>
            </span>
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-black tracking-tight text-foreground sm:text-2xl">Radar d'Opportunités</h1>
              <span className="rounded-full border border-up/30 bg-up/10 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-up">
                En direct
              </span>
            </div>
            <p className="text-xs font-semibold text-muted-foreground/80 mt-0.5 hidden md:block">
              Analyse algorithmique continue · Détection de signaux optimaux & analyse de risques multi-marchés.
            </p>
            {scanAgeSeconds !== null && (
              <p className="mt-1 flex items-center gap-1.5 text-[10px] font-bold text-muted-foreground/60">
                <Clock3 className="h-3 w-3" /> Analyse mise à jour il y a {scanAgeSeconds}s · actualisation auto toutes les 30s
              </p>
            )}
          </div>
        </div>

        {/* Mobile compact status + actions bar */}
        <div className="flex md:hidden items-center justify-between gap-2 text-[11px] font-bold text-muted-foreground">
          <span className="inline-flex items-center gap-1.5 text-up">
            <span className="h-2 w-2 rounded-full bg-up animate-pulse" />
            Radar en direct
          </span>
          {scanAgeSeconds !== null && (
            <span className="inline-flex items-center gap-1 text-muted-foreground/70">
              <Clock3 className="h-3 w-3" /> Maj il y a {scanAgeSeconds}s
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto w-full sm:w-auto">
          <button
            onClick={handleSubscribePush}
            disabled={pushLoading}
            className={cn(
              "inline-flex flex-1 sm:flex-none justify-center h-10 sm:h-11 items-center gap-2 rounded-2xl border px-3.5 sm:px-4 text-xs sm:text-sm font-bold transition-all active:scale-95 shadow-sm",
              hasPushSub
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
            )}
          >
            <Bell className={cn("h-4 w-4", hasPushSub ? "text-emerald-400" : "text-amber-400 animate-bounce")} />
            <span>{hasPushSub ? "Push Mobile Actif" : "Alertes Push"}</span>
          </button>

          <button
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex flex-1 sm:flex-none justify-center h-10 sm:h-11 items-center gap-2 rounded-2xl border border-white/12 bg-white/[0.04] px-3.5 sm:px-4 text-xs sm:text-sm font-bold text-foreground/90 transition-all active:scale-95 hover:bg-white/[0.08] hover:text-foreground disabled:opacity-60"
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin text-primary" /> : <RefreshCw className="h-4 w-4 text-primary" />}
            <span>Actualiser</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-down/30 bg-down/10 px-4 py-3 text-xs font-bold text-down">
          ⚠️ {error}
        </div>
      )}

      {/* ── Summary KPI Strip ── */}
      <div className="grid gap-3.5 grid-cols-2 md:grid-cols-4">
        <SummaryCard label="À prendre (Signal prêt)" value={summary.take} tone="emerald" />
        <SummaryCard label="À attendre (En formation)" value={summary.wait} tone="amber" />
        <SummaryCard label="À éviter (Risqué)" value={summary.avoid} tone="rose" />
        <SummaryCard label="Presets actifs surveillés" value={summary.presets} tone="cyan" />
      </div>

      {/* ── Hero Feature: Meilleure Opportunité ── */}
      {topTake && (
        <section className="relative overflow-hidden rounded-3xl border border-up/40 bg-gradient-to-br from-up/10 via-neutral-950 to-black p-6 md:p-7 shadow-2xl backdrop-blur-xl">
          <div className="absolute -right-16 -top-16 h-60 w-60 rounded-full bg-up/20 blur-3xl pointer-events-none" />

          <div className="relative z-10 flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-3 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-black uppercase tracking-wider border shadow-sm", DECISION_COPY.take.soft)}>
                  <CheckCircle2 className="h-4 w-4" /> Meilleure Opportunité
                </span>
                <span className={cn("rounded-full border px-3 py-1 text-xs font-black uppercase tracking-wider", PRESET_STYLE[topTake.preset])}>
                  {topTake.presetLabel}
                </span>
              </div>

              <h2 className="text-2xl sm:text-3xl font-black tracking-tight text-foreground">
                {topTake.label} · <span className={cn(topTake.direction === "CALL" ? "text-up" : "text-down")}>{topTake.directionLabel}</span>
              </h2>

              <div className="flex flex-wrap items-center gap-3 text-xs font-bold text-muted-foreground">
                <span>Confiance : <strong className="text-foreground font-mono">{Math.round(topTake.confidence)}%</strong></span>
                <span>•</span>
                <span>Accord : <strong className="text-foreground font-mono">{topTake.agreement}/4 TF</strong></span>
                <span>•</span>
                <span>Risque : <strong className="text-up uppercase">{riskLabel(topTake.risk)}</strong></span>
                <span>•</span>
                <span>Durée : <strong className="text-foreground">{topTake.durationMinutes} min</strong></span>
              </div>

              {topTake.reasons?.[0] && (
                <p className="text-xs font-medium text-neutral-300 leading-relaxed max-w-2xl">
                  💡 {topTake.reasons[0]}
                </p>
              )}
            </div>

            <div className="shrink-0 flex flex-col gap-2.5 pt-3 lg:pt-0 border-t border-white/10 lg:border-t-0 lg:border-l lg:border-white/10 lg:pl-6">
              <ActionStrip item={topTake} />
            </div>
          </div>
        </section>
      )}

      {/* ── Filter Tabs ── */}
      <div className="scroll-touch-x flex gap-2 pb-2 border-b border-white/10">
        {(["all", "take", "wait", "avoid"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={cn(
              "shrink-0 rounded-2xl border px-4 py-2.5 text-xs font-black uppercase tracking-wider transition-all active:scale-95",
              filter === f
                ? "border-primary/50 bg-primary/20 text-primary shadow-[0_0_14px_rgba(249,115,22,0.25)]"
                : "border-white/10 bg-white/[0.03] text-muted-foreground hover:bg-white/[0.06] hover:text-foreground",
            )}
          >
            {f === "all" ? "Toutes" : DECISION_COPY[f].label}
          </button>
        ))}
        <button
          onClick={() => setShowResearch((value) => !value)}
          className={cn(
            "ml-auto shrink-0 rounded-2xl border px-4 py-2.5 text-xs font-black uppercase tracking-wider transition-all active:scale-95",
            showResearch
              ? "border-amber-500/50 bg-amber-500/15 text-amber-200"
              : "border-white/10 bg-white/[0.03] text-muted-foreground hover:bg-white/[0.06] hover:text-foreground",
          )}
        >
          {showResearch ? "Masquer recherche" : "Voir recherche inactive"}
        </button>
      </div>

      {/* ── Opportunity Grid ── */}
      {loading && !data ? (
        <div className="rounded-2xl border border-white/10 bg-neutral-950/60 p-16 text-center text-sm font-semibold text-muted-foreground backdrop-blur-md">
          <Loader2 className="mx-auto mb-3 h-7 w-7 animate-spin text-primary" />
          Analyse des marchés et calcul des opportunités en cours…
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {visible.map((item) => (
            <OpportunityCard key={item.id} item={item} />
          ))}
          {visible.length === 0 && (
            <div className="rounded-2xl border border-white/10 bg-neutral-950/60 p-12 text-center text-xs font-semibold text-muted-foreground lg:col-span-2">
              Aucun résultat pour ce filtre actuellement.
            </div>
          )}
        </div>
      )}

      {/* ── Avoid List ── */}
      {!!data?.avoidList.length && (
        <section className="rounded-2xl border border-down/30 bg-neutral-950/60 p-5 space-y-4 shadow-xl backdrop-blur-xl">
          <div className="flex items-center gap-2 border-b border-white/10 pb-3">
            <AlertTriangle className="h-5 w-5 text-down" />
            <h2 className="text-sm font-black uppercase tracking-wider text-foreground">Marchés sous Surveillance / À Éviter</h2>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data.avoidList.slice(0, 12).map((item) => (
              <div key={`${item.preset}:${item.symbol}`} className="rounded-xl border border-white/[0.08] bg-white/[0.02] p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-xs font-black text-foreground">{item.label}</span>
                  <span className={cn("shrink-0 rounded-md border px-2 py-0.5 text-[9px] font-black uppercase tracking-wider", PRESET_STYLE[item.preset])}>
                    {item.presetLabel}
                  </span>
                </div>
                <p className="text-[11px] font-medium leading-relaxed text-down">⚠ {item.reason}</p>
                <div className="flex items-center justify-between text-[10px] font-mono text-muted-foreground/80 pt-1 border-t border-white/5">
                  <span>{item.stats.trades} trades</span>
                  <span>P&L {money(item.stats.pnl)}</span>
                  <span>PF {pf(item.stats.profitFactor)}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function SummaryCard({ label, value, tone }: { label: string; value: number; tone: "emerald" | "amber" | "rose" | "cyan" }) {
  const cls = {
    emerald: "text-up border-up/30 bg-up/8 shadow-[0_0_18px_rgba(16,185,129,0.12)]",
    amber: "text-amber-300 border-amber-500/30 bg-amber-500/8 shadow-[0_0_18px_rgba(245,158,11,0.12)]",
    rose: "text-down border-down/30 bg-down/8 shadow-[0_0_18px_rgba(239,68,68,0.12)]",
    cyan: "text-cyan border-cyan/30 bg-cyan/8 shadow-[0_0_18px_rgba(6,182,212,0.12)]",
  }[tone];

  return (
    <div className={cn("rounded-3xl border p-4.5 sm:p-5 backdrop-blur-md transition-all duration-300", cls)}>
      <div className="text-3xl sm:text-4xl font-black font-mono-tabular tracking-tight">{value}</div>
      <div className="mt-1.5 text-xs font-extrabold uppercase tracking-wider text-foreground/75">{label}</div>
    </div>
  );
}

function OpportunityCard({ item }: { item: OpportunityItem }) {
  const copy = DECISION_COPY[item.decision];
  const Icon = copy.icon;
  return (
    <article className="rounded-3xl border border-white/12 bg-neutral-950/70 p-5 sm:p-6 space-y-4 shadow-xl backdrop-blur-xl hover:border-white/20 transition-all duration-200">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn("inline-flex items-center gap-1.5 rounded-xl border px-3 py-1 text-xs font-black uppercase tracking-wider shadow-sm", copy.soft)}>
              <Icon className="h-3.5 w-3.5" />
              {copy.label}
            </span>
            <span className={cn("rounded-xl border px-3 py-1 text-xs font-black uppercase tracking-wider", PRESET_STYLE[item.preset])}>
              {item.presetLabel}
            </span>
            {!item.active && <span className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1 text-xs font-black uppercase tracking-wider text-amber-200">Recherche · inactif</span>}
          </div>

          <h3 className="truncate text-xl font-black tracking-tight text-foreground">{item.label}</h3>
          <p className={cn("text-sm font-black uppercase tracking-wide", item.direction === "CALL" ? "text-up" : "text-down")}>
            {item.directionLabel}
          </p>
        </div>

        <div className="shrink-0 text-right space-y-0.5">
          <div className="text-3xl font-black font-mono text-foreground">{Math.round(item.confidence)}%</div>
          <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground">{item.agreement}/4 TF</div>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2.5 text-xs">
        <Metric label="Risque" value={riskLabel(item.risk)} />
        <Metric label="P&L Hist." value={money(item.stats.pnl)} />
        <Metric label="PF" value={pf(item.stats.profitFactor)} />
      </div>

      <div className="space-y-2 pt-1">
        {item.reasons.slice(0, 3).map((reason) => (
          <div key={reason} className="flex items-start gap-2.5 text-[13px] font-medium text-foreground/80">
            <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-primary" />
            <span className="leading-relaxed">{reason}</span>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-muted-foreground/85 pt-2 border-t border-white/8">
        <span>{item.instrument === "binary" ? "Binaire" : "Multiplier"}</span>
        <span>•</span>
        <span>{item.durationMinutes} min</span>
        {item.takeProfitUsd !== null && (
          <>
            <span>•</span>
            <span className="text-up font-bold">TP {money(item.takeProfitUsd)}</span>
          </>
        )}
        {item.stopLossUsd !== null && (
          <>
            <span>•</span>
            <span className="text-down font-bold">SL -${item.stopLossUsd.toFixed(2)}</span>
          </>
        )}
      </div>

      <ActionStrip item={item} />
    </article>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-2xl border border-white/[0.08] bg-white/[0.03] p-3">
      <div className="text-[10px] uppercase tracking-wider text-muted-foreground font-bold">{label}</div>
      <div className="mt-1 truncate font-extrabold text-sm text-foreground font-mono">{value}</div>
    </div>
  );
}

function riskLabel(risk: OpportunityItem["risk"]) {
  if (risk === "faible") return "faible";
  if (risk === "modere") return "modéré";
  return "élevé";
}

function ActionStrip({ item, className }: { item: OpportunityItem; className?: string }) {
  const isTake = item.decision === "take";
  const [executing, setExecuting] = useState(false);
  const tieredStake = computeOpportunityStake(item.confidence);

  async function handleDirectExecute() {
    if (!item.direction) return;
    setExecuting(true);
    try {
      const res = await api.post<{ ok?: boolean; error?: string }>("/api/bot", {
        action: "execute",
        preset: item.preset,
        symbol: item.symbol,
        direction: item.direction,
        stake: tieredStake,
        durationMinutes: item.durationMinutes,
      });
      if (res.error) throw new Error(res.error);
      toast.success(`⚡ Trade $${tieredStake}.00 sur ${item.label} (${item.directionLabel}) exécuté avec succès !`);
      try { playOpenSound(); } catch { /* ignore sound errors */ }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Erreur lors de l'exécution");
    } finally {
      setExecuting(false);
    }
  }

  return (
    <div className={cn("grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2 pt-2", className)}>
      {item.active ? (
        <>
          <button
            onClick={() => void handleDirectExecute()}
            disabled={executing || !item.direction}
            className={cn(
              "col-span-2 sm:col-span-1 inline-flex h-11 items-center justify-center gap-2 rounded-xl border px-5 text-xs font-black uppercase tracking-wider transition-all shadow-md active:scale-98 disabled:opacity-60",
              isTake
                ? "border-up/50 bg-up text-black hover:bg-emerald-400 shadow-[0_0_20px_rgba(16,185,129,0.4)]"
                : "border-primary/50 bg-primary/20 text-primary hover:bg-primary/30"
            )}
          >
            {executing ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Exécution...</span>
              </>
            ) : (
              <>
                <Zap className="h-4 w-4 fill-current text-current" />
                <span>{isTake ? `Prendre & Exécuter ($${tieredStake})` : `Exécuter Direct ($${tieredStake})`}</span>
              </>
            )}
          </button>

          <Link
            to="/manual-trader"
            search={{
              symbol: item.symbol,
              direction: item.direction || undefined,
              preset: item.preset,
              take: "1",
            }}
            className="inline-flex h-10 sm:h-11 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3.5 sm:px-4 text-xs font-bold text-foreground transition-all hover:bg-white/[0.08] active:scale-95"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-muted-foreground" />
            <span>Ajuster</span>
          </Link>
        </>
      ) : (
        <span className="col-span-1 inline-flex h-10 sm:h-11 items-center justify-center rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 sm:px-6 text-xs font-black uppercase tracking-wider text-amber-200">
          Preset inactif
        </span>
      )}

      <Link
        to="/signals"
        className="inline-flex h-10 sm:h-11 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.03] px-3 text-xs font-bold text-muted-foreground transition-all hover:bg-white/[0.08] hover:text-foreground sm:ml-auto active:scale-95"
      >
        <Eye className="h-3.5 w-3.5 text-primary" />
        <span>Observer</span>
      </Link>
    </div>
  );
}
