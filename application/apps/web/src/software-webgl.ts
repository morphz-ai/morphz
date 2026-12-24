const SOFTWARE_WEBGL_RENDERER_RE =
  /swiftshader|llvmpipe|softpipe|software rasterizer/i;

let cachedSoftwareWebGL: boolean | null = null;

export function usesSoftwareWebGL(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
): boolean {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  if (!info) return false;
  const renderer = gl.getParameter(info.UNMASKED_RENDERER_WEBGL);
  const software =
    typeof renderer === "string" && SOFTWARE_WEBGL_RENDERER_RE.test(renderer);
  cachedSoftwareWebGL = software;
  return software;
}

/** Detect CPU/software WebGL rasterizers (e.g. SwiftShader, llvmpipe) once and release immediately. */
export function isSoftwareWebGLRenderer(): boolean {
  if (cachedSoftwareWebGL !== null) return cachedSoftwareWebGL;
  if (typeof document === "undefined") {
    cachedSoftwareWebGL = false;
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) {
      cachedSoftwareWebGL = false;
      return false;
    }
    const software = usesSoftwareWebGL(gl);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    cachedSoftwareWebGL = software;
    return software;
  } catch {
    cachedSoftwareWebGL = false;
    return false;
  }
}
