// Content-service client (Stage 2 spec §7, instruction 0030). Reads only:
// the health check, the project's item list and item metadata. Bodies are
// never fetched or stored; dynamic skills get a stub that tells the agent
// to read the current body from the service each time.
//
// Contract: harness-contents `references/SPEC.md` v2 (§6-1 REST API v1),
// checked 2026-12-28 against service v0.1.0 (`/health` returns
// `{ status, version }`, list entries carry `repository_id`, `item_id`,
// `kind`, `aliases`; a skill's `name`/`description` are item `attributes`).
// REST answers "not permitted", "not found" and "authentication failed"
// alike with 404, so those cannot be told apart.

import { TOOL_VERSION } from "./apply.js";
import { isServiceUrl, isSlug, isUuid } from "./contract.js";

export const SERVICE_TIMEOUT_MS = 10_000;
/** Service versions this client was checked against: `>=0.1.0 <0.2.0`. */
export const SUPPORTED = /^0\.1\.\d+$/;
export const SUPPORTED_TEXT = ">=0.1.0 <0.2.0";
export const DEFAULT_SERVICE_TOKEN_ENV = "HARNESS_SERVICE_TOKEN";

export type Fetch = typeof fetch;

/** Trims and drops trailing `/`; throws a Korean message if `isServiceUrl` refuses it. */
export function checkUrl(input: string): string {
  const url = input.trim().replace(/\/+$/, "");
  if (!isServiceUrl(url)) {
    throw new Error(
      "서비스 URL은 https://만 쓸 수 있습니다 (루프백 주소만 http://, 사용자 정보·쿼리·# 없이)",
    );
  }
  return url;
}

export type Status =
  | { kind: "connected"; version: string }
  | { kind: "auth-failed"; version: string; noToken: boolean }
  | { kind: "unreachable"; detail: string }
  | { kind: "incompatible"; detail: string };

/** One service item as offered on the dynamic content screen. */
export interface Item {
  /** `<repository UUID>/<item UUID>`, no `@`: always the latest revision. */
  address: string;
  /** Aliases joined for display. */
  label: string;
}

export interface SkillItem extends Item {
  /** Frontmatter `name`; also the stub directory name. */
  name: string;
  description: string;
  /** Why it cannot be picked. */
  blocked?: string;
}

export interface Listing {
  status: Status;
  skills: SkillItem[];
  references: Item[];
}

export interface Connection {
  url: string;
  project: string;
  /** Never logged or shown. */
  token: string | undefined;
}

class Http {
  constructor(
    readonly c: Connection,
    readonly fetchImpl: Fetch,
  ) {}

  async get(path: string): Promise<Response> {
    const headers: Record<string, string> = { "User-Agent": `agent-harness-tui/${TOOL_VERSION}` };
    if (this.c.token) headers.Authorization = `Bearer ${this.c.token}`;
    try {
      return await this.fetchImpl(`${this.c.url}${path}`, {
        headers,
        signal: AbortSignal.timeout(SERVICE_TIMEOUT_MS),
      });
    } catch (e) {
      const err = e as Error & { cause?: Error };
      throw new Unreachable(err.cause?.message ?? err.message);
    }
  }
}

class Unreachable extends Error {}

const obj = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

async function json(r: Response): Promise<Record<string, unknown>> {
  try {
    return obj(await r.json());
  } catch {
    return {};
  }
}

/**
 * Health check, then the project's skills and references. Every service
 * failure is a `Status`; only a non-UUID project throws (callers check it
 * first). Item metadata is read per skill for its `name` and `description`.
 */
export async function list(c: Connection, fetchImpl: Fetch = fetch): Promise<Listing> {
  const empty = (status: Status): Listing => ({ status, skills: [], references: [] });
  if (!isUuid(c.project)) throw new Error("project must be a service project UUID");
  const http = new Http(c, fetchImpl);
  try {
    const h = await http.get("/health");
    if (!h.ok) return empty({ kind: "unreachable", detail: `/health HTTP ${h.status}` });
    const body = await json(h);
    const version = typeof body.version === "string" ? body.version : "";
    if (body.status !== "ok" || !SUPPORTED.test(version)) {
      return empty({
        kind: "incompatible",
        detail: `서비스 ${version || "버전 알 수 없음"} (지원: ${SUPPORTED_TEXT}, 상태 ${String(body.status)})`,
      });
    }
    const pid = c.project.toLowerCase();
    const items = async (kind: string) => {
      const r = await http.get(`/v1/projects/${pid}/items?kind=${kind}`);
      if (r.status === 404) return undefined;
      if (!r.ok) throw new Unreachable(`목록 HTTP ${r.status}`);
      const list = (await json(r)).items;
      return Array.isArray(list) ? list.map(obj) : [];
    };
    const rawSkills = await items("skill");
    const rawRefs = rawSkills && (await items("reference"));
    if (!rawSkills || !rawRefs) {
      return empty({ kind: "auth-failed", version, noToken: !c.token });
    }
    const skills = await Promise.all(
      rawSkills
        .map(toItem)
        .filter((x) => x !== undefined)
        .map((i) => skillItem(http, i)),
    );
    const references = rawRefs.map(toItem).filter((x) => x !== undefined);
    return { status: { kind: "connected", version }, skills, references };
  } catch (e) {
    if (e instanceof Unreachable) return empty({ kind: "unreachable", detail: e.message });
    throw e;
  }
}

function toItem(o: Record<string, unknown>): Item | undefined {
  const repo = o.repository_id;
  const item = o.item_id;
  if (typeof repo !== "string" || typeof item !== "string" || !isUuid(repo) || !isUuid(item)) {
    return undefined;
  }
  const aliases = Array.isArray(o.aliases) ? o.aliases.filter((a) => typeof a === "string") : [];
  const address = `${repo.toLowerCase()}/${item.toLowerCase()}`;
  return { address, label: aliases.join(", ") || address };
}

async function skillItem(http: Http, i: Item): Promise<SkillItem> {
  const [repo, item] = i.address.split("/");
  const r = await http.get(`/v1/repos/${repo}/items/${item}`);
  if (!r.ok) return { ...i, name: "", description: "", blocked: `메타데이터 HTTP ${r.status}` };
  const attrs = obj((await json(r)).attributes);
  const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
  const description = typeof attrs.description === "string" ? attrs.description.trim() : "";
  const out: SkillItem = { ...i, name, description };
  if (!isSlug(name)) out.blocked = "스킬 이름을 폴더 이름으로 쓸 수 없습니다 (영문·숫자·._-)";
  else if (description === "") out.blocked = "description이 없습니다";
  return out;
}

/** A dynamic skill to place in this apply. */
export interface Stub {
  name: string;
  description: string;
  address: string;
}

/**
 * Stub `SKILL.md`: frontmatter from the service list, and only directions
 * to read the current body. No body content. JSON strings are valid YAML
 * double-quoted scalars, so any description is safe in the frontmatter.
 */
export function stubText(s: Stub, url: string, tokenEnv: string): string {
  const [repo, item] = s.address.split("/");
  const base = `${url}/v1/repos/${repo}/items/${item}`;
  return [
    "---",
    `name: ${JSON.stringify(s.name)}`,
    `description: ${JSON.stringify(s.description)}`,
    "---",
    "",
    `# ${s.name} (dynamic skill)`,
    "",
    "Generated by agent-harness-tui. The body of this skill lives only on the content service; this file is a stub.",
    "",
    "Before following this skill, read its current body (latest revision) from the service:",
    "",
    `- Address: \`${s.address}\``,
    `- REST: \`GET ${base}\` lists the files; \`GET ${base}/files/SKILL.md\` returns the body. Send \`Authorization: Bearer <token>\` with the token from the \`${tokenEnv}\` environment variable.`,
    "- MCP: if the service is registered as an MCP server, use `get_item` and `get_item_file` with this address.",
    "",
    "If the body cannot be read, do not guess its content: tell the user that reading it failed.",
    "",
  ].join("\n");
}
