import { Link, useRouterState } from "@tanstack/react-router";
import { LayoutDashboard, Zap, ShieldCheck, Target, BriefcaseBusiness } from "lucide-react";
import { useAuth } from "@/hooks/use-auth";
import { cn } from "@/lib/utils";
import { haptic } from "@/lib/haptics";
import { useVisualViewportFrame } from "@/hooks/use-keyboard-open";

const ADMIN_ITEM = { title: "Admin", url: "/admin", icon: ShieldCheck } as const;

export function BottomNav() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isActive = (p: string) => (p === "/" ? pathname === "/" : pathname.startsWith(p));
  const { user } = useAuth();
  const { keyboardOpen } = useVisualViewportFrame();

  const primaryItems = [
    { title: "Dashboard",   url: "/",              icon: LayoutDashboard },
    { title: "Opportunités", url: "/opportunities", icon: Target },
    { title: "Auto-Trader", url: "/autotrader",    icon: Zap },
    { title: "Portfolio",   url: "/portfolio",     icon: BriefcaseBusiness },
  ];

  const items = user?.is_admin ? [...primaryItems, ADMIN_ITEM] : primaryItems;

  return (
    <nav id="bottom-nav-bar" className={cn(
      "fixed bottom-0 left-0 right-0 z-50 md:hidden border-t border-white/10 bg-background/95 backdrop-blur-2xl shadow-[0_-10px_30px_-10px_rgba(0,0,0,0.65)] safe-area-bottom",
      keyboardOpen && "hidden"
    )}>
      <div className="flex items-stretch h-16 px-1.5">
        {items.map((item) => {
          const active = isActive(item.url);
          return (
            <Link
              key={item.url}
              to={item.url}
              onClick={() => { if (!active) haptic("light"); }}
              className={cn(
                "flex-1 min-w-0 flex flex-col items-center justify-center gap-1 rounded-2xl my-1.5 px-1 transition-all duration-300 ease-out active:scale-95 relative",
                active ? "text-primary font-bold bg-primary/[0.08]" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {active && (
                <span className="absolute -top-1.5 left-1/2 -translate-x-1/2 h-[3px] w-8 rounded-full bg-primary shadow-[0_0_12px_rgba(249,115,22,0.85)]" />
              )}
              <item.icon className={cn("h-5 w-5 transition-transform duration-300 ease-out shrink-0", active && "scale-110 text-primary drop-shadow-[0_0_8px_rgba(249,115,22,0.45)]")} />
              <span className={cn("text-[10.5px] font-semibold leading-none tracking-tight truncate max-w-full", active && "text-primary font-extrabold")}>
                {item.title}
              </span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
