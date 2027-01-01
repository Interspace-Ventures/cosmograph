import { Lock } from "lucide-react";
import { useAppState } from "@/lib/store";
import { MEMBERSHIP_PER_YEAR, MEMBERSHIP_PRICE } from "@/config/pricing";

// The membership headline + description shared by the Paywall modal and the
// ScreenshotGate. Its copy adapts to the three states:
//   • signed-out / non-member → "$50/year, renews automatically"
//   • member with a free slot  → "uses 1 of your N included researchers"
//   • member at the account limit → "reached the N-researcher limit"
// The server includes up to MEMBER_UNLOCK_LIMIT researchers (convex/lib/account.ts);
// the old $1/year add-on is retired, so no copy here may offer it.
export function MembershipPitch() {
  const { entitled, unlockedAuthors, includedSlots, activeAuthorLabel } =
    useAppState();
  const remaining = Math.max(0, includedSlots - unlockedAuthors.length);
  const isPaidSlot = unlockedAuthors.length >= includedSlots;

  return (
    <>
      <div className="flex items-center gap-2.5">
        <div className="grid h-10 w-10 shrink-0 place-items-center border-2 border-accent/60 bg-accent/10 text-accent">
          <Lock size={18} />
        </div>
        <div>
          <span className="font-mono text-[10px] uppercase tracking-widest text-accent">
            {entitled
              ? "Membership · add a researcher"
              : `Membership · ${MEMBERSHIP_PRICE} / year`}
          </span>
          <h2 className="text-xl font-title font-bold leading-tight tracking-tight text-ink">
            Unlock {activeAuthorLabel}'s galaxy
          </h2>
        </div>
      </div>

      <p className="mt-3 text-[13px] leading-relaxed text-ink-dim">
        {entitled ? (
          isPaidSlot ? (
            <>
              You've reached the{" "}
              <span className="text-ink">{includedSlots}</span>-researcher
              limit for one account.
            </>
          ) : (
            <>
              You're a member. Unlocking{" "}
              <span className="text-ink">{activeAuthorLabel}</span> uses 1 of
              your <span className="text-ink">{includedSlots}</span> included
              researchers — <span className="text-ink">{remaining}</span> left.
            </>
          )
        ) : (
          <>
            This is a preview of{" "}
            <span className="text-ink">{activeAuthorLabel}</span>'s cosmograph.
            Membership is <span className="text-ink">{MEMBERSHIP_PER_YEAR}</span>{" "}
            and renews automatically at {MEMBERSHIP_PRICE} each year until you
            cancel.
          </>
        )}
      </p>
    </>
  );
}
