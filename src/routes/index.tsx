import { createFileRoute } from "@tanstack/react-router";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Activity, ArrowUpRight, BriefcaseBusiness,
  Wallet, Zap, TrendingUp, TrendingDown,
  BarChart2, Trophy, ChevronRight, Power, Settings2,
  CheckCircle2, Clock3, ShieldAlert, Target,
} from "lucide-react";
import { toast } from "sonner";
import { PriceChart } from "@/components/price-chart";
import { ConfirmDialog, useConfirm } from "@/components/confirm-dialog";
import { useDerivTicks } from "@/hooks/use-deriv";
import { getProfitTable, SYMBOLS } from "@/lib/deriv";
import { useDerivSession } from "@/hooks/use-deriv-session";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import { useBrokerBalances } from "@/hooks/use-broker-balances";
import { api } from "@/lib/api";
import { HealthPanel } from "@/components/health-panel";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Dashboard — Au Pluriel" },
      { name: "description", content: "Dashboard de trading Au Pluriel avec données Deriv en temps réel." },
    ],
  }),
  component: Dashboard,
});

function useDerivBalance() {
  const session = useDerivSession();
  if (!session.connected || session.balance === null) return null;
  return { amount: session.balance, currency: session.currency };
}

function useRealStats() {
  // getProfitTable talks over the already-authenticated Deriv WS session, so
  // gate on the session actually being connected — a raw localStorage token
  // check goes stale the moment the token is only saved server-side (new
  // device, cleared storage) even though the session connects fine.
  const { connected } = useDerivSession();
  const [winRate, setWinRate] = useState<number | null>(null);
  const [todayPnl, setTodayPnl] = useState<number | null>(null);
  const [tradeCount, setTradeCount] = useState<number | null>(null);
  useEffect(() => {
    if (!connected) return;
    const refresh = () => {
      getProfitTable(200).then((records) => {
        if (records.length === 0) return;
        const wins = records.filter((r) => r.profit > 0).length;
        setWinRate((wins / records.length) * 100);
        setTradeCount(records.length);
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const ts = todayStart.getTime() / 1000;
        const todayRecords = records.filter((r) => r.sellTime >= ts);
        setTodayPnl(todayRecords.reduce((acc, r) => acc + r.profit, 0));
      }).catch(() => {});
    };
    // Ran once on connect and never again — a trade placed manually or by
    // the LOCAL browser engine (neither touches this app's own server state)
    // could close minutes or hours later and "P&L Aujourd'hui" would still
    // show whatever it was at page load, with no way to tell it was stale.
    refresh();
    const id = setInterval(refresh, 30_000);
    return () => clearInterval(id);
  }, [connected]);
  return { winRate, todayPnl, tradeCount };
}

type OpportunityDecision = "take" | "wait" | "avoid";

interface DashboardOpportunity {
  id: string;
  presetLabel: string;
  label: string;
  decision: OpportunityDecision;
  directionLabel: string;
  confidence: number;
  agreement: number;
  risk: "faible" | "modere" | "eleve";
  reasons: string[];
}

interface DashboardOpportunitiesResponse {
  generatedAt: number;
  opportunities: DashboardOpportunity[];
  summary: Record<OpportunityDecision, number>;
}

/** The same server-side selection and thresholds used by Auto-Trader. */
function useDashboardOpportunities() {
  const [data, setData] = useState<DashboardOpportunitiesResponse | null>(null);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      api.get<DashboardOpportunitiesResponse>("/api/opportunities")
        .then((next) => { if (mounted) setData(next); })
        .catch(() => { /* Keep the last usable scan rather than showing stale local signals. */ });
    };
    refresh();
    const id = window.setInterval(refresh, 30_000);
    return () => { mounted = false; window.clearInterval(id); };
  }, []);

  return data;
}

function Dashboard() {
  const [chartSymbol, setChartSymbol] = useState(SYMBOLS[0]);
  const [marketFilter, setMarketFilter] = useState<"all" | "crypto" | "forex">("all");
  const { series, last, status } = useDerivTicks(chartSymbol.deriv, 180);

  const visibleSymbols = SYMBOLS.filter((s) =>
    marketFilter === "all" ? true : s.market === marketFilter,
  );

  function selectMarket(f: "all" | "crypto" | "forex") {
    setMarketFilter(f);
    const list = SYMBOLS.filter((s) =>
      f === "all" ? true : s.market === f,
    );
    if (list.length && !list.some((s) => s.deriv === chartSymbol.deriv)) {
      setChartSymbol(list[0]);
    }
  }

  const derivBalance = useDerivBalance();
  const brokerBalances = useBrokerBalances();
  const { winRate, todayPnl, tradeCount } = useRealStats();
  const { user } = useAuth();
  const opportunityScan = useDashboardOpportunities();
  const isForex = chartSymbol.market === "forex";

  const [maxDailyLoss, setMaxDailyLoss] = useState<number>(15);

  useEffect(() => {
    api.get<{ presets?: Record<string, { savedConfig?: { maxDailyLossUsd?: number } }> }>("/api/bot")
      .then((res) => {
        const cfg = res.presets?.default?.savedConfig?.maxDailyLossUsd;
        if (cfg) setMaxDailyLoss(cfg);
      })
      .catch(() => {});
  }, []);

  const priceChange = useMemo(() => {
    if (series.length < 2) return null;
    const first = series[0].price;
    const lp = series[series.length - 1].price;
    return ((lp - first) / first) * 100;
  }, [series]);

  const balanceDisplay = derivBalance
    ? derivBalance.amount.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : null;
  const now = new Date();
  const hour = now.getHours();
  const greeting = hour < 12 ? "Bonjour" : hour < 18 ? "Bon après-midi" : "Bonne nuit";

  // Avatar initials
  const initials = user?.username
    ? user.username.slice(0, 2).toUpperCase()
    : "LI";

  return (
    <div className="p-4 sm:p-5 md:p-6 space-y-5 sm:space-y-6 max-w-[1600px] mx-auto">

      {/* ── HERO USER CARD ── */}
      <div className="relative overflow-hidden rounded-3xl border border-white/[0.08] bg-[#0A0A0A] shadow-[0_12px_40px_-12px_rgba(0,0,0,0.7)]">
        {/* Ambient glows */}
        <div className="pointer-events-none absolute -top-20 -right-20 h-64 w-64 rounded-full opacity-25"
          style={{ background: "radial-gradient(circle, #f97316 0%, transparent 70%)" }} />
        <div className="pointer-events-none absolute -bottom-10 -left-10 h-44 w-44 rounded-full opacity-15"
          style={{ background: "radial-gradient(circle, #fbbf24 0%, transparent 70%)" }} />

        <div className="relative flex flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-5 sm:px-6 sm:py-6">
          {/* Left: greeting */}
          <div className="flex items-center justify-between sm:justify-start gap-3.5">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="flex h-11 w-11 sm:hidden shrink-0 items-center justify-center rounded-2xl border border-orange-500/30 bg-gradient-to-br from-orange-500/20 to-amber-500/5 text-base font-black text-orange-300 shadow-inner">
                {initials}
              </div>
              <div className="min-w-0">
                <p className="text-xs sm:text-sm font-medium text-muted-foreground">{greeting},</p>
                <h1 className="truncate text-xl sm:text-3xl font-black tracking-tight text-foreground leading-tight">
                  {user?.username ?? "Trader"}
                </h1>
              </div>
            </div>
            <div className="flex sm:hidden flex-col items-end gap-1 shrink-0">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-orange-500/40 bg-orange-500/12 px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-orange-400">
                Deriv {derivBalance ? "connecté" : "démo"}
              </span>
              {status === "live" && (
                <span className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground/80">
                  <span className="h-1.5 w-1.5 rounded-full bg-[color:var(--up)] animate-pulse inline-block" />
                  En direct
                </span>
              )}
            </div>
          </div>

          <div className="hidden sm:flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-orange-500/40 bg-orange-500/12 px-3 py-1 text-xs font-extrabold uppercase tracking-wider text-orange-400">
              Deriv {derivBalance ? "connecté" : "démo"}
            </span>
            {status === "live" && (
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground/80">
                <span className="h-2 w-2 rounded-full bg-[color:var(--up)] animate-pulse inline-block" />
                En direct
              </span>
            )}
          </div>

          {/* CTA buttons — desktop only (mobile already has BottomNav + BotStatusCard right below) */}
          <div className="hidden sm:flex sm:flex-wrap sm:gap-2.5">
            <Link
              to="/autotrader"
              className="flex items-center justify-center gap-2.5 rounded-2xl px-5 py-3 text-sm font-extrabold text-white shadow-lg shadow-orange-500/25 transition-all duration-200 hover:opacity-95 hover:scale-[1.02] active:scale-[0.98]"
              style={{ background: "linear-gradient(135deg, #f97316, #ea580c)" }}
            >
              <Zap className="h-4.5 w-4.5 fill-current" />
              <span>Auto-Trader</span>
            </Link>
            <Link
              to="/opportunities"
              className="flex items-center justify-center gap-2 rounded-2xl border border-white/12 bg-white/[0.06] px-4 py-3 text-sm font-bold text-foreground transition-all duration-200 hover:bg-white/[0.1] active:scale-[0.98]"
            >
              <Target className="h-4 w-4 text-orange-400 shrink-0" />
              <span>Opportunités</span>
            </Link>
            <Link
              to="/portfolio"
              className="flex items-center justify-center gap-2 rounded-2xl border border-white/12 bg-white/[0.06] px-4 py-3 text-sm font-bold text-foreground transition-all duration-200 hover:bg-white/[0.1] active:scale-[0.98]"
            >
              <BriefcaseBusiness className="h-4 w-4 text-cyan-400 shrink-0" />
              <span>Portfolio</span>
            </Link>
          </div>
        </div>
      </div>

      {/* ── BOT STATUS (mobile only — direct one-tap bot control) ── */}
      <BotStatusCard />

      {/* ── LIVE HEALTH & GUARD MONITOR — desktop only ── */}
      <div className="mt-4 hidden md:block">
        <HealthPanel
          currentPnl={todayPnl ?? 0}
          maxDailyLoss={maxDailyLoss}
          activePreset="default"
          winRate={winRate ?? 0}
          openPositionsCount={0}
        />
      </div>

      {/* ── MOBILE 2x2 PRIORITY KPI GRID (hidden on sm+) ── */}
      <div className="grid grid-cols-2 gap-3 sm:hidden">
        {(() => {
          const b = brokerBalances?.deriv;
          return (
            <KpiCard
              label="Solde Deriv"
              value={b ? b.balance.toFixed(2) : balanceDisplay ?? "0.00"}
              delta={b ? b.currency : derivBalance?.currency ?? "USD"}
              tone="deriv"
            />
          );
        })()}
        <KpiCard
          label="P&L Aujourd'hui"
          value={todayPnl !== null ? `${todayPnl >= 0 ? "+" : "-"}$${Math.abs(todayPnl).toFixed(2)}` : "—"}
          delta={todayPnl !== null ? "Contrats clôturés" : "Deriv non connecté"}
          icon={todayPnl !== null && todayPnl >= 0 ? <TrendingUp className="h-5 w-5" /> : <TrendingDown className="h-5 w-5" />}
          tone={todayPnl !== null ? (todayPnl >= 0 ? "bull" : "bear") : "default"}
        />
        <KpiCard
          label="Win Rate Deriv"
          value={winRate !== null ? `${winRate.toFixed(1)}%` : "—"}
          delta={tradeCount !== null ? `${tradeCount} derniers trades` : "Deriv non connecté"}
          icon={<Trophy className="h-5 w-5" />}
          tone={winRate !== null ? (winRate >= 54.1 ? "bull" : "bear") : "default"}
        />
        <KpiCard
          label="Signaux prêts"
          value={opportunityScan?.summary.take ?? "—"}
          delta={opportunityScan ? `${opportunityScan.summary.wait} en attente` : "Scan en cours"}
          icon={<BarChart2 className="h-5 w-5" />}
          tone="cyan"
        />
      </div>

      {/* ── BROKER BALANCES (sm+ only) ── */}
      <div className="hidden sm:grid grid-cols-2 gap-3.5 sm:gap-4 lg:grid-cols-5">
        <KpiCard
          label="Comptes connectés"
          value={brokerBalances ? Object.values(brokerBalances).filter(Boolean).length : derivBalance ? 1 : 0}
          delta="Soldes séparés par devise"
          icon={<Wallet className="h-5 w-5" />}
          tone="amber"
        />
        {(() => {
          const b = brokerBalances?.deriv;
          return (
            <KpiCard
              className="order-first sm:order-none"
              label="Solde Deriv"
              value={b ? b.balance.toFixed(2) : balanceDisplay ?? "0.00"}
              delta={b ? b.currency : derivBalance?.currency ?? "USD"}
              tone="deriv"
            />
          );
        })()}
        {(() => {
          const b = brokerBalances?.kraken;
          return (
            <KpiCard
              className="hidden sm:flex"
              label="Kraken"
              value={b ? b.balance.toFixed(2) : "0.00"}
              delta={b ? b.currency : "USD"}
              tone="kraken"
            />
          );
        })()}
        {(() => {
          const b = brokerBalances?.binance;
          return (
            <KpiCard
              className="hidden sm:flex"
              label="Binance"
              value={b ? b.balance.toFixed(2) : "0.00"}
              delta={b ? b.currency : "USDT"}
              tone="binance"
            />
          );
        })()}
      </div>

      {/* ── TRADING KPI CARDS (sm+ only) ── */}
      <div className="hidden sm:grid grid-cols-2 gap-3.5 sm:gap-4 lg:grid-cols-3">
        <KpiCard
          label="Win Rate Deriv"
          value={winRate !== null ? `${winRate.toFixed(1)}%` : "—"}
          delta={tradeCount !== null ? `${tradeCount} derniers contrats` : "Deriv non connecté"}
          icon={<Trophy className="h-5 w-5" />}
          tone={winRate !== null ? (winRate >= 54.1 ? "bull" : "bear") : "default"}
        />
        <KpiCard
          label="P&L Aujourd'hui"
          value={todayPnl !== null ? `${todayPnl >= 0 ? "+" : "-"}$${Math.abs(todayPnl).toFixed(2)}` : "—"}
          delta={todayPnl !== null ? "Contrats Deriv clôturés" : "Deriv non connecté"}
          icon={todayPnl !== null && todayPnl >= 0 ? <TrendingUp className="h-5 w-5" /> : <TrendingDown className="h-5 w-5" />}
          tone={todayPnl !== null ? (todayPnl >= 0 ? "bull" : "bear") : "default"}
        />
        <KpiCard
          className="col-span-2 lg:col-span-1"
          label="Opportunités prêtes"
          value={opportunityScan?.summary.take ?? "—"}
          delta={opportunityScan ? `${opportunityScan.summary.wait} à surveiller · moteur serveur` : "Analyse serveur en cours"}
          icon={<BarChart2 className="h-5 w-5" />}
          tone="cyan"
        />
      </div>

      {/* ── CHART + SESSIONS ── */}
      <div className="grid gap-5 lg:grid-cols-[1fr_280px]">

        {/* Live Chart — now visible on mobile too with horizontal touch-scroll symbol pills */}
        <div className="glass-panel rounded-3xl overflow-hidden">
          <div className="flex flex-col gap-3.5 p-4 pb-3 sm:p-5 md:flex-row md:flex-wrap md:items-start md:justify-between md:gap-3 md:pb-0">
            <div className="flex items-center justify-between md:justify-start gap-3">
              <div>
                <div className="text-xs text-muted-foreground uppercase tracking-wider font-bold mb-1">{chartSymbol.label}</div>
                <div className="font-mono-tabular text-3xl sm:text-4xl font-black text-foreground leading-none tracking-tight">
                  {last ? last.toFixed(isForex ? 5 : 2) : "—"}
                </div>
              </div>
              {priceChange !== null && (
                <span className={cn(
                  "inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-extrabold border mt-1 self-start",
                  priceChange >= 0
                    ? "text-[color:var(--up)] bg-[color:var(--up)]/12 border-[color:var(--up)]/25"
                    : "text-[color:var(--down)] bg-[color:var(--down)]/12 border-[color:var(--down)]/25",
                )}>
                  {priceChange >= 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                  {priceChange >= 0 ? "+" : ""}{priceChange.toFixed(2)}%
                </span>
              )}
            </div>
            <div className="flex flex-col gap-2.5 sm:items-end">
              <div className="inline-flex self-start sm:self-end rounded-xl border border-border/60 bg-muted/15 p-1">
                {(["all", "crypto", "forex"] as const).map((f) => (
                  <button key={f} onClick={() => selectMarket(f)}
                    className={cn(
                      "rounded-lg px-3.5 py-1.5 text-xs font-bold transition-all capitalize active:scale-95",
                      marketFilter === f
                        ? "bg-orange-500/20 text-orange-400 border border-orange-500/30 shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}>
                    {f === "all" ? "Tous" : f === "crypto" ? "Crypto" : "Forex"}
                  </button>
                ))}
              </div>
              <div className="scroll-touch-x flex gap-1.5 pb-1 md:flex-wrap md:justify-end">
                {visibleSymbols.map((s) => (
                  <button key={s.deriv} onClick={() => setChartSymbol(s)}
                    className={cn(
                      "shrink-0 rounded-xl px-3 py-1.5 text-xs font-bold transition-all active:scale-95",
                      chartSymbol.deriv === s.deriv
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/35 shadow-[0_0_12px_rgba(245,158,11,0.15)]"
                        : "border border-border/50 bg-muted/15 text-muted-foreground hover:text-foreground",
                    )}>
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="h-56 sm:h-72 px-2 pb-2 pt-3">
            {series.length > 1 ? (
              <PriceChart data={series} />
            ) : (
              <div className="grid h-full place-items-center">
                <div className="flex flex-col items-center gap-3 text-muted-foreground">
                  <Activity className="h-6 w-6 animate-pulse text-[color:var(--brand-violet)]" />
                  <span className="text-sm font-medium">En attente des ticks Deriv…</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right panel */}
        <div className="flex flex-col gap-3.5">

          {/* Sessions marchés */}
          <div className="glass-panel rounded-3xl p-5">
            <div className="text-xs font-extrabold uppercase tracking-wider text-muted-foreground/70 mb-3.5">Sessions marchés (UTC)</div>
            <div className="space-y-3.5">
              {[
                { name: "Tokyo",    open: 0,  close: 9  },
                { name: "Londres",  open: 7,  close: 16 },
                { name: "New York", open: 12, close: 21 },
              ].map(({ name, open, close }) => {
                const h = now.getUTCHours();
                const isOpen = h >= open && h < close;
                const progress = isOpen ? ((h - open) / (close - open)) * 100 : 0;
                return (
                  <div key={name}>
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="flex items-center gap-2.5">
                        <span className={cn("h-2.5 w-2.5 rounded-full shrink-0", isOpen ? "bg-[color:var(--up)] animate-pulse shadow-[0_0_8px_var(--up)]" : "bg-muted/40")} />
                        <span className="text-sm text-foreground/90 font-semibold">{name}</span>
                      </div>
                      <span className={cn("text-xs font-extrabold", isOpen ? "text-[color:var(--up)]" : "text-muted-foreground/50")}>
                        {isOpen ? "OUVERT" : `${open}h–${close}h`}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-white/[0.06]">
                      {isOpen && (
                        <div className="h-full rounded-full bg-[color:var(--up)]/60 transition-all" style={{ width: `${progress}%` }} />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Quick actions — desktop only (mobile uses BottomNav) */}
          <div className="hidden md:grid grid-cols-2 gap-2.5">
            {[
              { to: "/autotrader", icon: <Zap />, label: "Auto-Trader", color: "violet" },
              { to: "/portfolio",  icon: <BriefcaseBusiness />, label: "Portfolio", color: "cyan" },
              { to: "/opportunities", icon: <Target />, label: "Opportunités", color: "up" },
              { to: "/settings",   icon: <Wallet />, label: "Paramètres",   color: "amber" },
            ].map(({ to, icon, label, color }) => (
              <Link
                key={to}
                to={to}
                className={cn(
                  "flex items-center justify-between rounded-2xl border px-4 py-3.5 text-sm font-bold transition-all duration-200 hover:scale-[1.02] active:scale-[0.98]",
                  color === "violet" && "border-[color:var(--brand-violet)]/25 bg-[color:var(--brand-violet)]/8 text-[color:var(--brand-violet)] hover:bg-[color:var(--brand-violet)]/15",
                  color === "cyan"   && "border-[color:var(--brand-cyan)]/25 bg-[color:var(--brand-cyan)]/8 text-[color:var(--brand-cyan)] hover:bg-[color:var(--brand-cyan)]/15",
                  color === "up"     && "border-[color:var(--up)]/25 bg-[color:var(--up)]/8 text-[color:var(--up)] hover:bg-[color:var(--up)]/15",
                  color === "amber"  && "border-[color:var(--brand-amber)]/25 bg-[color:var(--brand-amber)]/8 text-[color:var(--brand-amber)] hover:bg-[color:var(--brand-amber)]/15",
                )}
              >
                <div className="flex items-center gap-2.5">
                  <span className="[&>svg]:h-4.5 [&>svg]:w-4.5">{icon}</span>
                  <span>{label}</span>
                </div>
                <ChevronRight className="h-4 w-4 opacity-50" />
              </Link>
            ))}
          </div>
        </div>
      </div>

      {/* ── SERVER-SELECTED OPPORTUNITIES ── */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-bold text-foreground sm:text-sm">Opportunités sélectionnées</h2>
            {opportunityScan && (
              <span className="inline-flex h-1.5 w-1.5 rounded-full bg-[color:var(--up)] animate-pulse" />
            )}
          </div>
          <Link to="/opportunities" className="flex items-center gap-1 text-xs text-orange-500 hover:text-amber-400 transition-colors font-semibold">
            Voir tout <ArrowUpRight className="h-3 w-3" />
          </Link>
        </div>
        <div className="grid gap-4 md:grid-cols-3">
          {!opportunityScan
            ? [0, 1, 2].map((i) => <div key={i} className="glass-panel rounded-2xl h-52 animate-pulse" />)
            : opportunityScan.opportunities
              .filter((item) => item.decision !== "avoid")
              .slice(0, 3)
              .map((item) => <DashboardOpportunityCard key={item.id} item={item} />)}
        </div>
      </div>

      {/* Footer disclaimer */}
      <div className="flex items-start gap-3 rounded-xl border border-border/30 bg-muted/5 px-4 py-3">
        <p className="text-xs text-muted-foreground/60 leading-relaxed">
          Le trading comporte des risques significatifs. Au Pluriel fournit des analyses algorithmiques, pas des conseils financiers réglementés. Toutes les décisions restent sous contrôle humain.
        </p>
      </div>
    </div>
  );
}

// ── Bot status card (mobile only) ───────────────────────────────────────────────
// Auto-Trader lost its bottom-nav slot in the app-like mobile redesign — this
// keeps bot control one tap away from the Dashboard instead of two. Start
// always reuses the user's last SAVED config (from /autotrader) rather than
// blind-defaulting, so a quick tap here can't silently reset their stake or
// flip live back to demo (see savedConfig in routes/api/bot.ts).

interface PresetStatus {
  enabled: boolean;
  running: boolean;
  mode: "demo" | "live";
  pausedUntil: number | null;
  todayPnl: number;
  todayCount: number;
  allTimeStats: { trades: number; wins: number; losses: number; winRate: number; pnl: number };
  savedConfig: { stakeUsd: number; maxDailyLossUsd: number; mode: "demo" | "live" } | null;
}
interface CloudBotStatus {
  presets: Record<string, PresetStatus>;
  brokerBalances?: Record<string, unknown>;
}

function BotStatusCard() {
  const [status, setStatus] = useState<CloudBotStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const { confirmState, confirm } = useConfirm();

  const refresh = useCallback(async () => {
    try {
      const data = await api.get<CloudBotStatus>("/api/bot");
      setStatus(data);
    } catch { /* signed out or server unreachable — leave as-is */ }
  }, []);

  useEffect(() => {
    refresh();
    const id = setInterval(refresh, 20_000);
    return () => clearInterval(id);
  }, [refresh]);

  async function toggle() {
    if (busy || !status) return;
    setBusy(true);
    try {
      if (enabled) {
        // Stop all active presets
        for (const [name, p] of Object.entries(status.presets ?? {})) {
          if (p.enabled) await api.post("/api/bot", { action: "stop", preset: name });
        }
        toast.info("Bot serveur arrêté");
      } else {
        // Start the first preset that has a saved config (prefer default)
        const startPreset = status.presets?.["default"] ?? allPresets[0];
        if (!startPreset?.savedConfig) return;
        if (startPreset.savedConfig.mode === "live") {
          const { trades, winRate } = startPreset.allTimeStats;
          const sampleLine = trades < 20
            ? `⚠️ Seulement ${trades} trade(s) enregistré(s) — échantillon trop faible pour juger la fiabilité.`
            : `Historique : ${trades} trades, ${Math.round(winRate * 100)}% de réussite.`;
          const ok = await confirm({
            title: "Démarrer le bot en mode LIVE ?",
            description: `Le bot va trader avec du VRAI argent, 24/7, même téléphone verrouillé. Mise : $${startPreset.savedConfig.stakeUsd} par trade. Limite journalière : $${startPreset.savedConfig.maxDailyLossUsd}.\n\n${sampleLine}`,
            confirmLabel: "Démarrer en réel",
            danger: true,
          });
          if (!ok) return;
        } else {
          // Demo — lighter confirmation so a stray tap can't start the bot.
          const ok = await confirm({
            title: "Démarrer le bot serveur (Démo) ?",
            description: `Le bot va scanner les marchés et trader automatiquement sur ton compte de démonstration Deriv, 24/7, même téléphone verrouillé. Mise : $${startPreset.savedConfig.stakeUsd} par trade.`,
            confirmLabel: "Démarrer",
          });
          if (!ok) return;
        }
        await api.post("/api/bot", { action: "start", preset: "default", config: startPreset.savedConfig });
        toast.success(startPreset.savedConfig.mode === "live" ? "Bot démarré en LIVE — argent réel" : "Bot démarré");
      }
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Erreur bot serveur");
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;

  // Aggregate across all presets: show "Actif" if ANY preset is running.
  const allPresets = Object.values(status.presets ?? {});
  const activePreset = allPresets.find((p) => p.enabled && p.running) ?? allPresets.find((p) => p.enabled);
  const enabled = !!activePreset;
  const isLive = activePreset?.mode === "live";
  const paused = !!(activePreset?.pausedUntil && activePreset.pausedUntil > Date.now());
  const canToggle = enabled || allPresets.some((p) => !!p.savedConfig);
  const todayPnl = allPresets.reduce((s, p) => s + (p.todayPnl ?? 0), 0);

  return (
    <div className="md:hidden glass-panel rounded-3xl p-4 sm:p-5 flex items-center justify-between gap-3.5 border border-white/10 shadow-lg">
      <ConfirmDialog state={confirmState} />
      <div className="flex items-center gap-3.5 min-w-0">
        <div className={cn(
          "flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl",
          enabled ? (isLive ? "bg-[color:var(--down)]/15" : "bg-[color:var(--up)]/15") : "bg-muted/20",
        )}>
          <Zap className={cn("h-6 w-6", enabled ? (isLive ? "text-[color:var(--down)]" : "text-[color:var(--up)]") : "text-muted-foreground")} />
        </div>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-base font-extrabold text-foreground">Bot Auto-Trader</span>
            <span className={cn(
              "rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wider",
              isLive ? "bg-[color:var(--down)]/15 text-[color:var(--down)]" : "bg-[color:var(--up)]/15 text-[color:var(--up)]",
            )}>
              {isLive ? "Live" : "Démo"}
            </span>
          </div>
          <div className="mt-0.5 text-xs font-medium text-muted-foreground truncate">
            {paused ? "En pause (risque)" : enabled ? `Actif${allPresets.filter((p) => p.enabled).length > 1 ? ` (${allPresets.filter((p) => p.enabled).length} moteurs)` : ""}` : "Arrêté"}
            {enabled && !paused && ` · ${todayPnl >= 0 ? "+" : ""}$${todayPnl.toFixed(2)} auj.`}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-2.5 shrink-0">
        <Link
          to="/autotrader"
          className="flex h-11 w-11 items-center justify-center rounded-2xl border border-white/12 bg-white/[0.03] text-muted-foreground transition-all active:scale-95 hover:bg-white/[0.08] hover:text-foreground"
        >
          <Settings2 className="h-5 w-5" />
        </Link>
        {canToggle ? (
          <button
            onClick={toggle}
            disabled={busy}
            className={cn(
              "flex h-11 w-11 items-center justify-center rounded-2xl transition-all active:scale-95 disabled:opacity-50",
              enabled
                ? "bg-[color:var(--down)]/18 text-[color:var(--down)] border border-[color:var(--down)]/30 hover:bg-[color:var(--down)]/25"
                : "bg-[color:var(--up)]/18 text-[color:var(--up)] border border-[color:var(--up)]/30 hover:bg-[color:var(--up)]/25",
            )}
          >
            <Power className="h-5 w-5" />
          </button>
        ) : (
          <Link
            to="/autotrader"
            className="rounded-2xl bg-orange-500/18 border border-orange-500/30 px-4 py-2.5 text-xs font-extrabold text-orange-400 transition-all active:scale-95 hover:bg-orange-500/25"
          >
            Configurer
          </Link>
        )}
      </div>
    </div>
  );
}

// ── KPI Card ──────────────────────────────────────────────────────────────────

type Tone = "default" | "bull" | "bear" | "cyan" | "violet" | "amber" | "deriv" | "kraken" | "binance";

const TONE_STYLES: Record<Tone, { panel: string; value: string; icon: string; dot: string }> = {
  default: { panel: "glass-panel",        value: "text-foreground",               icon: "text-muted-foreground",          dot: "bg-muted-foreground/40" },
  bull:    { panel: "glass-panel-up",     value: "text-[color:var(--up)]",         icon: "text-[color:var(--up)]",          dot: "bg-[color:var(--up)]" },
  bear:    { panel: "glass-panel",        value: "text-[color:var(--down)]",       icon: "text-[color:var(--down)]",        dot: "bg-[color:var(--down)]" },
  cyan:    { panel: "glass-panel-cyan",   value: "text-[color:var(--brand-cyan)]", icon: "text-[color:var(--brand-cyan)]",  dot: "bg-[color:var(--brand-cyan)]" },
  violet:  { panel: "glass-panel-violet", value: "text-white",                     icon: "text-white/60",                   dot: "bg-[color:var(--brand-violet)]" },
  amber:   { panel: "glass-panel-amber",  value: "text-[color:var(--brand-amber)]",icon: "text-[color:var(--brand-amber)]", dot: "bg-[color:var(--brand-amber)]" },
  deriv:   { panel: "bg-red-500/[0.08] border border-red-500/25 shadow-[0_8px_28px_-8px_rgba(239,68,68,0.18)]",       value: "text-foreground", icon: "text-red-400", dot: "bg-red-500" },
  kraken:  { panel: "bg-violet-500/[0.08] border border-violet-500/25",  value: "text-foreground", icon: "text-violet-400", dot: "bg-violet-500" },
  binance: { panel: "bg-amber-500/[0.08] border border-amber-500/25",    value: "text-foreground", icon: "text-amber-400", dot: "bg-amber-500" },
};

function KpiCard({ label, value, delta, tone = "default", icon, className }: {
  label: string; value: ReactNode; delta?: string; tone?: Tone; icon?: ReactNode; className?: string;
}) {
  const t = TONE_STYLES[tone];
  return (
    <div className={cn(t.panel, "flex h-full flex-col justify-between rounded-3xl p-4.5 sm:p-5 relative overflow-hidden group hover:scale-[1.01] transition-all duration-200", className)}>
      <div className="flex items-start justify-between gap-2 mb-3">
        <span className="text-xs font-extrabold uppercase tracking-wider text-white/65 leading-tight">{label}</span>
        {icon && <span className={cn("shrink-0 opacity-65 group-hover:opacity-90 transition-opacity [&>svg]:h-4.5 [&>svg]:w-4.5", t.icon)}>{icon}</span>}
      </div>
      <div>
        <div className={cn("font-mono-tabular text-[26px] sm:text-3xl font-black leading-none tracking-tight", t.value)}>{value}</div>
        {delta && <div className="mt-2 text-xs font-medium text-white/55">{delta}</div>}
      </div>
    </div>
  );
}

function DashboardOpportunityCard({ item }: { item: DashboardOpportunity }) {
  const isTake = item.decision === "take";
  const isWait = item.decision === "wait";
  const Icon = isTake ? CheckCircle2 : isWait ? Clock3 : ShieldAlert;
  const tone = isTake
    ? "border-[color:var(--up)]/35 bg-[color:var(--up)]/10 shadow-[0_10px_30px_-10px_rgba(16,185,129,0.2)]"
    : isWait
      ? "border-amber-500/35 bg-amber-500/10 shadow-[0_10px_30px_-10px_rgba(245,158,11,0.15)]"
      : "border-[color:var(--down)]/35 bg-[color:var(--down)]/10";
  const text = isTake ? "text-[color:var(--up)]" : isWait ? "text-amber-300" : "text-[color:var(--down)]";
  const label = isTake ? "Prendre" : isWait ? "Surveiller" : "Éviter";

  return (
    <article className={cn("rounded-3xl border p-5 sm:p-6 transition-all duration-200 hover:scale-[1.01]", tone)}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className={cn("flex items-center gap-1.5 text-xs font-black uppercase tracking-wider", text)}>
            <Icon className="h-4 w-4" /> {label} · {item.presetLabel}
          </div>
          <h3 className="mt-2 text-xl font-black tracking-tight text-foreground">{item.label}</h3>
          <p className={cn("mt-1 text-sm font-extrabold", text)}>{item.directionLabel}</p>
        </div>
        <div className="text-right">
          <div className={cn("font-mono-tabular text-2xl font-black", text)}>{Math.round(item.confidence)}%</div>
          <div className="text-[11px] font-semibold text-muted-foreground">confiance</div>
        </div>
      </div>
      <p className="mt-4 line-clamp-2 text-[13px] leading-relaxed text-foreground/75">
        {item.reasons[0] ?? `${item.agreement}/4 unités de temps alignées · risque ${item.risk}`}
      </p>
      <Link to="/manual-trader" className={cn("mt-4 flex w-full items-center justify-center gap-2 rounded-2xl px-4 py-3 text-sm font-extrabold transition-all active:scale-98 hover:opacity-95 sm:hidden shadow-lg", isTake ? "bg-up text-black shadow-up/25" : "bg-orange-500 text-white shadow-orange-500/25")}>
        {isTake ? "Prendre l'ordre" : "Voir l'analyse complète"} <ArrowUpRight className="h-4 w-4" />
      </Link>
      <Link to="/manual-trader" className={cn("mt-4 hidden sm:inline-flex items-center gap-1.5 text-xs font-bold transition-opacity hover:opacity-75", text)}>
        {isTake ? "Prendre l'ordre" : "Voir l'analyse complète"} <ArrowUpRight className="h-3.5 w-3.5" />
      </Link>
    </article>
  );
}
