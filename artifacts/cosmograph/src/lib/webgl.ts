// The galaxy is a WebGL/Three.js experience with no 2D fallback path, so before
// mounting <Canvas> we check whether the browser can actually create a WebGL
// context. When it can't (old GPU, hardware acceleration off, WebGL disabled,
// locked-down work machine), only the galaxy canvas is swapped for a friendly
// notice; the navigation, panels and sign-in keep working (bug 2026-12-15).
export function isWebGLAvailable(): boolean {
  try {
    const canvas = document.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    return Boolean(gl);
  } catch {
    return false;
  }
}

let probed: boolean | undefined;

/** isWebGLAvailable, probed once per page load (each probe creates a context). */
export function webglSupported(): boolean {
  probed ??= isWebGLAvailable();
  return probed;
}
