import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/shell.js", ["shell.js", "text/javascript; charset=utf-8"]],
  ["/shell.css", ["shell.css", "text/css; charset=utf-8"]],
  ["/worker.js", ["worker.js", "text/javascript; charset=utf-8"]],
]);

export async function createPreviewHandler({
  parentOrigins,
  domain = "morphzusercontent.com",
}) {
  const ancestors = parentOrigins
    .map((origin) => {
      const url = new URL(origin);
      if (
        origin !== url.origin ||
        (url.protocol !== "https:" &&
          !(
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
          ))
      )
        throw new Error(
          "Preview ancestors must be exact HTTPS or loopback origins",
        );
      return origin;
    })
    .join(" ");
  if (!ancestors) throw new Error("Provide at least one preview parent origin");
  const resources = new Map(
    await Promise.all(
      Array.from(files, async ([url, [name, mime]]) => [
        url,
        { mime, bytes: await readFile(new URL(name, import.meta.url)) },
      ]),
    ),
  );
  return (request, response) => {
    const hostname = request.headers.host?.split(":")[0]?.toLowerCase();
    const subdomain = hostname?.slice(0, -(domain.length + 1));
    const validHost =
      subdomain &&
      /^p-[a-f0-9]{32}$/.test(subdomain) &&
      hostname === `${subdomain}.${domain}`;
    const resource = validHost && resources.get(request.url);
    const headers = {
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Permissions-Policy":
        "camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=()",
    };
    if (!resource) return response.writeHead(404, headers).end();
    if (request.method !== "GET" && request.method !== "HEAD")
      return response.writeHead(405, { ...headers, Allow: "GET, HEAD" }).end();
    // Only the trusted shell is a network document. /content/ always returns a
    // normal 404 on the server. The browser worker supplies those responses.
    const origin = `https://${hostname}`;
    const csp = [
      "default-src 'none'",
      `script-src ${origin}/shell.js`,
      `style-src ${origin}/shell.css`,
      "frame-src 'self'",
      `worker-src ${origin}/worker.js`,
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors ${ancestors}`,
    ].join("; ");
    response.writeHead(200, {
      ...headers,
      "Content-Security-Policy": csp,
      "Content-Type": resource.mime,
      "Content-Length": resource.bytes.length,
    });
    return response.end(request.method === "HEAD" ? undefined : resource.bytes);
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const parentOrigins = (process.env.MORPHZ_PREVIEW_PARENT_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const port = Number(process.env.MORPHZ_PREVIEW_PORT ?? "8789");
  const address = process.env.MORPHZ_PREVIEW_BIND ?? "127.0.0.1";
  const handler = await createPreviewHandler({ parentOrigins });
  createServer(handler).listen(port, address, () =>
    console.log(`Morphz preview host listening on ${address}:${port}`),
  );
}
