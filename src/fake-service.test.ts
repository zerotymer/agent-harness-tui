// Stand-in for the content service (harness-contents v0.1.0 REST shapes),
// shared by the service and TUI tests. Named `*.test.ts` so it is not packed.

import http from "node:http";
import type { AddressInfo } from "node:net";

export const PROJECT = "0199a6c2-3f4e-7a10-8b2d-5c6e7f8a9b0c";
export const REPO = "0199a6c2-0000-7000-8000-000000000001";
export const TOKEN = "hcs_secret_token_value";
/** Served only as a file body, which the client must never fetch. */
export const BODY = "SECRET SKILL BODY";

export interface FakeItem {
  id: string;
  kind: "skill" | "reference";
  aliases: string[];
  attributes?: Record<string, unknown>;
}

export const ITEMS: FakeItem[] = [
  {
    id: "0199a6c2-0000-7000-8000-00000000000a",
    kind: "skill",
    aliases: ["team-release"],
    attributes: { name: "team-release", description: "Release steps: tag, build, publish" },
  },
  {
    id: "0199a6c2-0000-7000-8000-00000000000b",
    kind: "skill",
    aliases: ["private-ops"],
    attributes: { name: "private-ops", description: 'Ops "runbook": restarts' },
  },
  {
    id: "0199a6c2-0000-7000-8000-00000000000c",
    kind: "skill",
    aliases: ["Bad Name"],
    attributes: { name: "Bad Name", description: "x" },
  },
  {
    id: "0199a6c2-0000-7000-8000-00000000000d",
    kind: "reference",
    aliases: ["deploy runbook"],
  },
];

export interface Fake {
  url: string;
  /** Request paths, with the headers each carried. */
  requests: { path: string; auth: string | undefined; agent: string | undefined }[];
  version: string;
  /** Item IDs left out of listings, as if deleted from the service. */
  hidden: Set<string>;
  close(): Promise<void>;
}

/** Listens on 127.0.0.1. A request without `TOKEN` gets the uniform 404, like the service. */
export async function fakeService(version = "0.1.0"): Promise<Fake> {
  const fake = { requests: [], version, hidden: new Set<string>() } as unknown as Fake;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    fake.requests.push({
      path: `${url.pathname}${url.search}`,
      auth: req.headers.authorization,
      agent: req.headers["user-agent"],
    });
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (url.pathname === "/health") return send(200, { status: "ok", version: fake.version });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(404, { code: "not_found" });
    if (url.pathname === `/v1/projects/${PROJECT}/items`) {
      const kind = url.searchParams.get("kind");
      const items = ITEMS.filter((i) => (!kind || i.kind === kind) && !fake.hidden.has(i.id)).map(
        (i) => ({
          address: `${REPO}/${i.id}`,
          repository_id: REPO,
          item_id: i.id,
          kind: i.kind,
          rev: 1,
          version: null,
          aliases: i.aliases,
        }),
      );
      return send(200, { items });
    }
    const m = url.pathname.match(/^\/v1\/repos\/([^/]+)\/items\/([^/]+)(\/files\/.*)?$/);
    const item = ITEMS.find((i) => m && m[1] === REPO && m[2] === i.id);
    if (!m || !item) return send(404, { code: "not_found" });
    if (m[3]) return res.writeHead(200, { "Content-Type": "text/plain" }).end(BODY);
    return send(200, {
      repository_id: REPO,
      item_id: item.id,
      kind: item.kind,
      aliases: item.aliases,
      attributes: item.attributes ?? {},
      files: [{ path: "SKILL.md", sha256: "0".repeat(64), size: BODY.length, script_lang: null }],
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}
