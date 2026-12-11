import assert from "node:assert/strict";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { chromium, expect, webkit } from "@playwright/test";
import { profileActualTransportFixture } from "./profile-actual-transport-fixture.js";
import {
  executionFilesSchema,
  importedFilePath,
} from "../packages/core/src/execution-files.js";

const wasmMarker = "HOST_WASM_FETCH";
const wasmName = "fetch.wasm";
// Opens a local fixture HTTP endpoint, publishes response metadata, and
// yields between streamed four-byte body reads until EOF.
const wasmFixture =
  "AGFzbQEAAAABHwVgBH9/f38Bf2ADf39/AX9gA39/fwBgAX8Bf2AAAX8CbQUGbW9ycGh6CmZldGNoX29wZW4AAAZtb3JwaHoKZmV0Y2hfaW5mbwABBm1vcnBoegpmZXRjaF9yZWFkAAIGbW9ycGh6EGZldGNoX2J5dGVzX3JlYWQAAwZtb3JwaHoMd3JpdGVfb3V0cHV0AAIDAwIEBAUEAQEBAQYQA38BQQALfwFBAAt/AUEACwcZAwZtZW1vcnkCAANydW4ABQZyZXN1bWUABgpkAhAAQQBBMEEAQQAQACQAQQALUQEBfyMBRQRAQQFBgAQjAEGABEGAEBABEARBASQBIwBBgCBBBBACQQAPCyMAEAMhACAABEBBAEGAICAAEAQjAiAAaiQCIwBBgCBBBBACCyMCCws2AQBBAAsweyJ1cmwiOiJodHRwOi8vMTI3LjAuMC4xOlBQUFBQL0hPU1RfV0FTTV9GRVRDSCJ9";

const cases = [
  {
    mode: "request_approval",
    network: true,
    actions: [
      { marker: "NETWORK_PROFILE_ALLOWS", allow: true, escalate: false },
    ],
  },
  {
    mode: "full_access",
    network: false,
    actions: [{ marker: "NETWORK_FULL_ACCESS", allow: true, escalate: false }],
  },
  {
    mode: "request_approval",
    network: false,
    actions: [
      { marker: "NETWORK_PROFILE_DISABLED", allow: false, escalate: false },
      { marker: "NETWORK_HUMAN_DENIES", allow: false, escalate: true },
      { marker: "NETWORK_HUMAN_ALLOWS", allow: true, escalate: true },
    ],
  },
  {
    mode: "auto_review",
    network: false,
    actions: [
      { marker: "NETWORK_REVIEWER_DENIES", allow: false, escalate: true },
      { marker: "NETWORK_REVIEWER_ALLOWS", allow: true, escalate: true },
    ],
  },
] as const;

for (const { mode, network, actions } of cases) {
  test(
    "Browser HTTP uses the Runtime profile for " +
      mode +
      (network ? " with network enabled" : ""),
    { skip: process.env.MORPHZ_BROWSER_EDGE_E2E !== "1", timeout: 80_000 },
    async () => {
      const requests: {
        path: string | undefined;
        verb: string | undefined;
        body: string;
        cookie: string | undefined;
        effectRecorded: boolean;
      }[] = [];
      const data = "浏览器实际发出的内容";
      const arrivals: string[] = [];
      let hasEffect: (path: string) => boolean;
      const endpoint = createServer(async (req, res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", "PUT, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        res.setHeader("Access-Control-Expose-Headers", "X-Fixture");
        arrivals.push(req.url ?? "");
        if (req.method === "OPTIONS") return res.writeHead(204).end();
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString("utf8");
        requests.push({
          path: req.url,
          verb: req.method,
          body,
          cookie: req.headers.cookie,
          effectRecorded: hasEffect(req.url ?? ""),
        });
        res.writeHead(201, {
          "Content-Type": "application/json",
          "X-Fixture": "browser",
        });
        res.end(JSON.stringify({ body }));
      });
      await new Promise<void>((done) => endpoint.listen(0, "127.0.0.1", done));
      const address = endpoint.address();
      assert.ok(address && typeof address !== "string");
      const origin = "http://127.0.0.1:" + address.port;
      const issued = new Set<string>();
      let wasmPath: string | undefined;
      const reviewed: string[] = [];
      const fixture = await profileActualTransportFixture({
        browserOnly: true,
        permissionNetwork: network,
        deterministicTool(request) {
          const wire = JSON.stringify(request.messages);
          if (wire.includes(wasmMarker) && wasmPath) {
            if (issued.has(wasmMarker))
              return { text: "COMPLETED_" + wasmMarker };
            issued.add(wasmMarker);
            return {
              name: "run_program",
              arguments: {
                language: "wasm",
                module_path: wasmPath,
                outputs: ["body.bin", "metadata.json"],
              },
            };
          }
          const action = [...actions]
            .reverse()
            .find(({ marker }) => wire.includes(marker));
          if (!action) return;
          if (
            request.messages.some(
              ({ role, content }) =>
                role === "system" &&
                String(content).includes("independent permission reviewer"),
            )
          ) {
            assert.equal(mode, "auto_review");
            assert.ok(wire.includes(origin + "/" + action.marker));
            reviewed.push(action.marker);
            return {
              text: JSON.stringify({
                decision: action.allow ? "allow_once" : "deny",
                rationale: "Browser network fixture",
                risk_tags: [],
              }),
            };
          }
          if (issued.has(action.marker))
            return { text: "COMPLETED_" + action.marker };
          issued.add(action.marker);
          const url = JSON.stringify(origin + "/" + action.marker);
          const body = JSON.stringify(data);
          return {
            name: "run_program",
            arguments: {
              language: "javascript",
              source: [
                "(async () => {",
                "const response = await fetch(" + url + ", {",
                'method: "PUT", credentials: "include",',
                'headers: {"Content-Type":"text/plain"},',
                "body: new TextEncoder().encode(" + body + "),",
                "});",
                'return {status: response.status, header: response.headers.get("X-Fixture"), ...await response.json()};',
                "})()",
              ].join("\n"),
              ...(action.escalate
                ? {
                    sandbox_permissions: "require_escalated",
                    requested_permissions: { network: true },
                    approval_scope: "once",
                    justification: "Send the synthetic fixture to " + origin,
                  }
                : {}),
            },
          };
        },
      });
      hasEffect = (path) =>
        Boolean(
          fixture.sql(
            "SELECT side_effect_started_at FROM edge_execution_commands WHERE tool_name='run_program' AND side_effect_started_at IS NOT NULL AND (instr(arguments, ?) > 0 OR (? = ? AND json_extract(arguments, '$.language')='wasm')) LIMIT 1",
            path,
            path,
            "/" + wasmMarker,
          )[0],
        );
      const browser =
        process.env.MORPHZ_BROWSER_EDGE_TEST_BROWSER === "webkit"
          ? undefined
          : await chromium.launch();
      const context = browser
        ? await browser.newContext()
        : await webkit.launchPersistentContext(
            join(fixture.runtimeRoot, "webkit-profile"),
            {
              headless: true,
              hasTouch: true,
            },
          );
      try {
        await context.addCookies([
          { name: "existing_login", value: "test", url: origin },
        ]);
        const page = await context.newPage();
        page.on("request", (request) => {
          if (new URL(request.url()).pathname !== "/api/platform/messages")
            return;
          const operation = request.postDataJSON()?.operation;
          const files =
            executionFilesSchema.safeParse(operation?.executionFiles).data ??
            [];
          const module = files.find(
            (file) => file.kind === "browser" && file.name === wasmName,
          );
          if (module?.kind === "browser") wasmPath = importedFilePath(module);
        });
        await page.goto(fixture.origin);
        const input = page.getByLabel("AI 输入内容");
        if (!(await input.isVisible()))
          await page
            .getByRole("navigation", { name: "主导航" })
            .getByRole("button", { name: "对话", exact: true })
            .click();
        await expect(input).toBeVisible();
        await expect
          .poll(
            () =>
              fixture.sql(
                "SELECT id FROM execution_targets WHERE id LIKE 'browser-edge-%' AND status='online'",
              ).length,
          )
          .toBe(1);

        if (mode !== "request_approval") {
          // The app initializes its Session to Request Approval. Set the
          // user's alternate preset through the same Runtime policy endpoint.
          await input.fill("Initialize the browser network test Session.");
          await input.press("Enter");
          await expect(
            page
              .getByText("TEST deterministic provider: request accepted.", {
                exact: true,
              })
              .last(),
          ).toBeVisible();
          const session = fixture.sql<{ id: string }>(
            "SELECT json_extract(metadata_json, '$.session_id') AS id FROM execution_targets WHERE id LIKE 'browser-edge-%' AND status='online' LIMIT 1",
          )[0];
          assert.ok(session?.id);
          const change = await fixture.setSessionPermission(session.id, mode);
          const status = await change.json();
          assert.ok(change.ok, JSON.stringify(status));
          assert.equal(status.permission_mode, mode);
        }

        for (const action of actions) {
          const path = "/" + action.marker;
          const command = () =>
            fixture.sql<{
              status: string;
              output: string | null;
              error: string | null;
              side_effect_started_at: string | null;
            }>(
              "SELECT status, output, error, side_effect_started_at FROM edge_execution_commands WHERE tool_name='run_program' AND instr(arguments, ?) > 0 LIMIT 1",
              path,
            )[0];
          const approval = () =>
            fixture.sql<{
              id: string;
              status: string;
              network: number;
            }>(
              "SELECT a.id, a.status, json_extract(a.requested_json, '$.network') AS network FROM approval_requests a JOIN execution_jobs j ON j.id=a.job_id WHERE instr(j.request_json, ?) > 0 LIMIT 1",
              path,
            )[0];
          await input.fill(action.marker);
          await input.press("Enter");
          if (mode === "request_approval" && action.escalate) {
            await expect.poll(approval, { timeout: 15_000 }).toMatchObject({
              status: "pending_human",
              network: 1,
            });
            assert.equal(command(), undefined);
            assert.ok(!arrivals.includes(path));
            const response = await fixture.decideApproval(
              approval()!.id,
              action.allow ? "allow_once" : "deny",
            );
            assert.ok(response.ok, await response.text());
          }
          await expect(
            page
              .getByText("COMPLETED_" + action.marker, { exact: true })
              .last(),
          ).toBeVisible({ timeout: 22_000 });
          if (action.escalate) {
            assert.equal(
              approval()?.status,
              action.allow ? "allowed" : "denied",
            );
            assert.equal(approval()?.network, 1);
          } else {
            assert.equal(approval(), undefined);
          }
          if (action.allow) {
            const job = command();
            assert.equal(job?.status, "succeeded", job?.error ?? undefined);
            assert.ok(job?.side_effect_started_at);
            assert.deepEqual(JSON.parse(JSON.parse(job.output!).summary), {
              status: 201,
              header: "browser",
              body: data,
            });
            assert.deepEqual(
              requests.filter((entry) => entry.path === path),
              [
                {
                  path,
                  verb: "PUT",
                  body: data,
                  cookie: undefined,
                  effectRecorded: true,
                },
              ],
            );
          } else {
            assert.ok(!arrivals.includes(path));
            if (action.escalate) assert.equal(command(), undefined);
            else {
              assert.equal(command()?.status, "failed");
              assert.match(
                command()?.error ?? "",
                /Network is disabled by the execution Permission Profile/,
              );
              assert.equal(command()?.side_effect_started_at, null);
            }
          }
        }
        if (mode === "full_access") {
          const module = Buffer.from(wasmFixture, "base64");
          const portPosition = module.indexOf("PPPPP");
          assert.ok(portPosition >= 0);
          module.write(
            String(address.port).padStart(5, "0"),
            portPosition,
            "ascii",
          );
          await input.fill(wasmMarker);
          await input.evaluate(
            (element, { bytes, name }) => {
              const dataTransfer = new DataTransfer();
              dataTransfer.items.add(
                new File([new Uint8Array(bytes)], name, {
                  type: "application/wasm",
                }),
              );
              const rect = element
                .closest(".composer")!
                .getBoundingClientRect();
              element.dispatchEvent(
                new DragEvent("drop", {
                  bubbles: true,
                  cancelable: true,
                  dataTransfer,
                  clientX: rect.x + rect.width / 4,
                  clientY: rect.y + rect.height / 2,
                }),
              );
            },
            { bytes: Array.from(module), name: wasmName },
          );
          await expect(page.getByText(wasmName, { exact: true })).toBeVisible();
          await input.press("Enter");
          await expect(
            page.getByText("COMPLETED_" + wasmMarker, { exact: true }).last(),
          ).toBeVisible({ timeout: 22_000 });
          const job = fixture.sql<{
            status: string;
            output: string;
            error: string | null;
          }>(
            "SELECT status, output, error FROM edge_execution_commands WHERE tool_name='run_program' AND json_extract(arguments, '$.language')='wasm' LIMIT 1",
          )[0];
          assert.equal(job?.status, "succeeded", job?.error ?? undefined);
          assert.deepEqual(
            JSON.parse(job!.output).summary,
            String(Buffer.byteLength(JSON.stringify({ body: "" }))),
          );
          assert.deepEqual(
            requests.filter(({ path }) => path === "/" + wasmMarker),
            [
              {
                path: "/" + wasmMarker,
                verb: "GET",
                body: "",
                cookie: undefined,
                effectRecorded: true,
              },
            ],
          );
        }
        if (mode === "auto_review")
          assert.deepEqual(
            reviewed,
            actions.map(({ marker }) => marker),
          );
      } finally {
        await context.close();
        await browser?.close();
        await fixture.close();
        endpoint.closeAllConnections();
        await new Promise<void>((done) => endpoint.close(() => done()));
      }
    },
  );
}
