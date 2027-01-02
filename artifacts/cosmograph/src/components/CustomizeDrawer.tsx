import { Telescope, Crown } from "lucide-react";
import { useAppState } from "@/lib/store";
import { MEMBERSHIP_PRICE } from "@/config/pricing";
import { ResearcherSearch } from "@/components/ResearcherSearch";
import { PERKS } from "@/config/perks";
import { AccountIndicator } from "./AccountIndicator";
import { Drawer } from "./Drawer";

export function CustomizeDrawer() {
  const { customizeOpen, setCustomizeOpen } = useAppState();

  return (
    <Drawer
      open={customizeOpen}
      onClose={() => setCustomizeOpen(false)}
      labelledBy="customize-drawer-title"
    >
      {/* Signed-in account block (Full-access badge + ShipSaver) — relocated here
          from the old Mission Control rail. Renders nothing when signed out, so
          the wrapper collapses (empty:hidden) and leaves no stray margin. */}
      <div className="mb-5 empty:hidden">
        <AccountIndicator />
      </div>
      <div className="flex items-center gap-2 pr-8">
        <span className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-accent">
          <Telescope size={12} /> Personalize your galaxy
        </span>
        <span className="flex shrink-0 items-center gap-1 border border-accent/60 bg-accent/10 px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-widest text-accent">
          <Crown size={9} /> Premium
        </span>
      </div>
      <h2
        id="customize-drawer-title"
        className="mt-3 mb-2.5 text-2xl font-title font-bold leading-tight tracking-tight text-ink"
      >
        Point the ship at a new researcher
      </h2>
      <p className="mb-6 text-[13px] leading-relaxed text-ink-dim">
        Cosmograph can map anyone with a public research record. Type any
        researcher's name below — a parent, a mentor, a hero, or yourself — and the
        entire universe rebuilds around their work from their public record on{" "}
        <span className="text-ink">OpenAlex</span>.
      </p>

      <div className="mb-6 border-t-2 border-edge pt-5">
        <span className="font-mono text-[10px] uppercase tracking-widest text-accent">
          Everything membership unlocks · {MEMBERSHIP_PRICE} / year
        </span>
        <ul className="mt-3 space-y-2.5">
          {PERKS.map((perk) => {
            const Icon = perk.icon;
            return (
              <li
                key={perk.text}
                className="flex items-start gap-2.5 text-[13px] leading-relaxed text-ink"
              >
                <Icon size={14} className="mt-0.5 shrink-0 text-accent" />
                <span>{perk.text}</span>
              </li>
            );
          })}
        </ul>
      </div>

      <ResearcherSearch />
    </Drawer>
  );
}
