interface WebGLFallbackProps {
  // "no-webgl": the browser/device can't do WebGL at all (proactive gate).
  // "error": the galaxy mounted but then crashed at runtime (error boundary).
  variant?: "no-webgl" | "error";
  // true: fill only the galaxy's slot (the nav, panels and sign-in stay usable
  // around it). false: the whole-page last resort.
  embedded?: boolean;
}

// A self-contained, pure-CSS screen (no WebGL of its own) shown when the 3D
// galaxy can't be displayed — so no visitor ever lands on a blank page.
export function WebGLFallback({
  variant = "no-webgl",
  embedded = false,
}: WebGLFallbackProps) {
  const isError = variant === "error";
  return (
    <div
      data-galaxy-fallback={variant}
      className={
        embedded
          ? "absolute inset-0 flex items-start justify-center overflow-hidden bg-black px-5 pb-28 pt-[19rem] text-ink md:items-center md:px-6 md:pt-36"
          : "relative flex min-h-[100dvh] w-screen items-center justify-center overflow-hidden bg-black px-6 text-ink"
      }
    >
      {/* Pure-CSS starfield so this screen never itself depends on WebGL. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-70"
        style={{
          background:
            "radial-gradient(1px 1px at 20% 30%, #ffffff, transparent)," +
            "radial-gradient(1px 1px at 70% 60%, #cbd5ff, transparent)," +
            "radial-gradient(1.5px 1.5px at 40% 80%, #ffffff, transparent)," +
            "radial-gradient(1px 1px at 85% 22%, #e9e3ff, transparent)," +
            "radial-gradient(1px 1px at 12% 75%, #ffffff, transparent)," +
            "radial-gradient(circle at 50% 45%, rgba(163,136,238,0.14), transparent 60%)",
        }}
      />
      <div className="glass-panel pointer-events-auto relative z-[5] w-full max-w-md p-7 text-center">
        {/* Embedded, the page header already says Cosmograph. */}
        {!embedded && (
          <p className="mb-4 font-display text-xs uppercase tracking-[0.35em] text-accent">
            Cosmograph
          </p>
        )}
        <h1 className="font-display text-xl tracking-tight text-ink md:text-2xl">
          {isError ? "Knocked off course" : "This galaxy needs 3D graphics"}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-dim">
          {isError
            ? "The galaxy hit an unexpected error. A reload usually puts it back on its orbit."
            : "Your browser or device can't display WebGL right now, so the 3D galaxy can't be drawn."}
        </p>
        {!isError && (
          <ul
            className={`mx-auto mt-4 max-w-xs space-y-1.5 text-left text-xs leading-relaxed text-ink-dim ${embedded ? "hidden md:block" : ""}`}
          >
            <li>• Update to the latest version of your browser</li>
            <li>• Turn on hardware acceleration in your browser settings</li>
            <li>
              • Try another browser or device (Chrome, Firefox, Safari, Edge)
            </li>
          </ul>
        )}
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="mt-6 inline-flex items-center justify-center gap-2 border-2 border-edge bg-white/5 px-6 py-3 font-display text-xs uppercase tracking-widest text-ink transition-colors hover:bg-white/10"
        >
          {isError ? "Reload" : "Try again"}
        </button>
      </div>
    </div>
  );
}
