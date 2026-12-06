/** Cloudflare Worker entry point for the vinext-starter template. */
import { handleImageOptimization, DEFAULT_DEVICE_SIZES, DEFAULT_IMAGE_SIZES } from "vinext/server/image-optimization";
import handler from "vinext/server/app-router-entry";
import { serveHomepageVideo } from "./homepage-media.mjs";

interface Env {
  MORPHZ_MEDIA?: Parameters<typeof serveHomepageVideo>[1];
  ASSETS: {
    fetch(request: Request): Promise<Response>;
  };
  IMAGES: {
    input(stream: ReadableStream): {
      transform(options: Record<string, unknown>): {
        output(options: { format: string; quality: number }): Promise<{ response(): Response }>;
      };
    };
  };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

// Image security config. SVG sources with .svg extension auto-skip the
// optimization endpoint on the client side (served directly, no proxy).
// To route SVGs through the optimizer (with security headers), set
// dangerouslyAllowSVG: true in next.config.js and uncomment below:
// const imageConfig: ImageConfig = { dangerouslyAllowSVG: true };

function isEnglishPath(pathname: string): boolean {
  return pathname === "/en" || pathname.startsWith("/en/");
}

function ensureUserAgent(request: Request): Request {
  if (request.headers.get("user-agent")) return request;
  const headers = new Headers(request.headers);
  // Vinext's streaming-metadata helper treats missing User-Agent as streaming;
  // supplying a non-empty value ensures htmlLimitedBots matches consistently.
  headers.set("user-agent", "morphz-ssr");
  return new Request(request, { headers });
}

async function localizeHtmlResponse(response: Response, pathname: string): Promise<Response> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/html")) return response;

  const english = isEnglishPath(pathname);
  const headers = new Headers(response.headers);
  headers.set("content-language", english ? "en" : "zh-CN");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("x-frame-options", "SAMEORIGIN");

  if (!english) {
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const html = await response.text();
  const localized = html.replace(/<html\b([^>]*?)\blang="zh-CN"/i, '<html$1lang="en"');
  headers.delete("content-length");
  return new Response(localized, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    const media = await serveHomepageVideo(request, env.MORPHZ_MEDIA);
    if (media) return media;

    if (url.pathname === "/_vinext/image") {
      const allowedWidths = [...DEFAULT_DEVICE_SIZES, ...DEFAULT_IMAGE_SIZES];
      return handleImageOptimization(request, {
        fetchAsset: (path) => env.ASSETS.fetch(new Request(new URL(path, request.url))),
        transformImage: async (body, { width, format, quality }) => {
          const result = await env.IMAGES.input(body).transform(width > 0 ? { width } : {}).output({ format, quality });
          return result.response();
        },
      }, allowedWidths);
    }

    const response = await handler.fetch(ensureUserAgent(request), env, ctx);
    return localizeHtmlResponse(response, url.pathname);
  },
};

export default worker;
