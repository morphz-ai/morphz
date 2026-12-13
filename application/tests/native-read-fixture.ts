import type { NativeRead } from "../packages/application/src/native-resource-read.js";
import type { HostInvocation } from "../packages/application/src/agent-tools.js";
import type { agentDomainFixture } from "./agent-domain-fixture.js";

export function resource(
  id: string,
  view: NativeRead["view"] = "auto",
  {
    revision,
    cursor,
    ...select
  }: NativeRead["select"] & { revision?: number; cursor?: string | null } = {},
): NativeRead {
  return {
    protocol: 1,
    ref: {
      source: "host:morphz-objects",
      id,
      ...(revision !== undefined ? { revision: String(revision) } : {}),
    },
    view,
    select,
    cursor: cursor ?? null,
  };
}

/** The private transport used by the Rust ReadSource, with real authorization. */
export async function readPage<
  T = { title: string; objectId: string; text: string },
>(
  host: Pick<Awaited<ReturnType<typeof agentDomainFixture>>, "call">,
  read: NativeRead,
  route?: HostInvocation,
) {
  const reply = await host.call<{
    value: T;
    ref: { revision: string };
    next_cursor: string | null;
    view: string;
  }>({ action: "native-read", read }, route);
  return {
    ...reply.value,
    revision: Number(reply.ref.revision),
    nextCursor: reply.next_cursor,
    hasMore: reply.next_cursor !== null,
  };
}
