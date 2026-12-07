import { SITE } from "@/config/site";
import { useAppState } from "@/lib/store";
import { withAppBasePath } from "@/lib/appPath";
import { CosmographCredits } from "./CosmographCredits";

export function Footer() {
  const { setInfoOpen, setInfoTab } = useAppState();

  // Two lines now (the version line, then the designed credits line), so the footer sits closer to the edge and the
  // first line drops its leading: together they stay inside the Dashboard's 2.5rem bottom gap instead of sliding
  // under the bar (Exo Design pass, 2026-12-06).
  return (
    <footer className="absolute inset-x-0 bottom-1 z-20 hidden md:flex flex-col items-center gap-1 px-4 pointer-events-none">
      <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center font-mono text-[10px] leading-none tracking-wide text-ink-dim/70">
        <span>
          © 2026{" "}
          <button
            onClick={() => {
              setInfoTab("log");
              setInfoOpen(true);
            }}
            title="View the flight log"
            className="pointer-events-auto text-accent underline-offset-2 transition-colors hover:underline"
          >
            v{SITE.version}
          </button>
        </span>
        <span className="text-ink-dim/30">·</span>
        <span>
          <a
            href={withAppBasePath("/")}
            className="pointer-events-auto text-ink-dim underline-offset-2 hover:underline"
          >
            Cosmograph
          </a>{" "}
          is an{" "}
          <a
            href={SITE.org.url}
            target="_blank"
            rel="noopener noreferrer"
            className="pointer-events-auto text-accent underline-offset-2 hover:underline"
          >
            {SITE.org.name}
          </a>
          .
        </span>
      </div>
      <CosmographCredits className="cc-center pointer-events-auto" />
    </footer>
  );
}
