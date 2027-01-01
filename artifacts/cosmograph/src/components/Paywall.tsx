import { motion, AnimatePresence } from "framer-motion";
import { X, Heart } from "lucide-react";
import { useAppState } from "@/lib/store";
import {
  MembershipActions,
  WhyAccountNote,
} from "@/components/MembershipActions";
import { MembershipPitch } from "@/components/MembershipPitch";
import { PERKS } from "@/config/perks";

const SPONSOR_URL = "https://github.com/sponsors/heyinterspace";

export function Paywall() {
  const { paywallOpen, setPaywallOpen } = useAppState();

  return (
    <AnimatePresence>
      {paywallOpen && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4"
          onClick={() => setPaywallOpen(false)}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 12 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="glass-panel relative w-full max-w-md max-h-[calc(100dvh-2rem)] overflow-y-auto custom-scrollbar px-6 pt-6 pb-6"
          >
            <button
              onClick={() => setPaywallOpen(false)}
              aria-label="Close"
              className="absolute right-4 top-4 text-ink-dim transition-colors hover:text-ink"
            >
              <X size={18} />
            </button>

            <MembershipPitch />

            <ul className="mt-4 space-y-2">
              {PERKS.map((perk) => {
                const Icon = perk.icon;
                return (
                  <li
                    key={perk.text}
                    className="flex items-start gap-2 text-[13px] text-ink"
                  >
                    <Icon size={14} className="mt-0.5 shrink-0 text-accent" />
                    <span>{perk.text}</span>
                  </li>
                );
              })}
            </ul>

            <WhyAccountNote />

            {/* Sticky, so Subscribe stays on screen while the panel scrolls. */}
            <div className="sticky bottom-0 z-10 -mx-6 mt-3 border-t-2 border-edge bg-[#05050d]/95 px-6 py-3 backdrop-blur-sm flex flex-col gap-2">
              <MembershipActions onDone={() => setPaywallOpen(false)} />
            </div>

            {/* Sponsor the project on GitHub. */}
            <div className="mt-4 border-t-2 border-edge pt-4">
              <p className="mb-2 text-center text-[12px] leading-relaxed text-ink-dim">
                If you like what you see and want to support this project,
                contribute:
              </p>
              <a
                href={SPONSOR_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 w-full py-2.5 border-2 border-edge bg-white/5 font-display text-[11px] uppercase tracking-widest text-ink-dim transition-colors hover:text-ink hover:bg-white/10"
              >
                <Heart size={13} />
                <span>Sponsor on GitHub</span>
              </a>
            </div>

          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
