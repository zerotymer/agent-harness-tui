// Versioned shared config, lock and local state (Stage 1 spec §3,
// instruction 0003). See `references/HARNESS_STATE_CONTRACT.md`.
//
// This module only parses, validates and serializes. Writing files with
// backups and recovery is the apply engine's job (instruction 0004); it must
// load first, so a file with an unsupported version is never overwritten.

import fs from "node:fs";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  BACKLOG_FILE,
  backlogPath,
  DEFAULT_REFERENCES_DIR,
  defaultLayout,
  type Layout,
  RelPath,
} from "./paths.js";

/** Written by this version. Version 1 files are still read and upgraded in memory. */
export const SCHEMA_VERSION = 2;
const READABLE_VERSIONS = [1, 2];
export const CONFIG_FILE = "harness.toml";
export const LOCK_FILE = "harness.lock.json";
export const STATE_FILE = ".harness/state.json";
export const BACKUPS_DIR = ".harness/backups";
/** The only wiki gateway (`wiki-skill-import` contract); not configurable. */
export const WIKI_GATEWAY_URL = "https://md-gw.zerotymer.net";
export const DEFAULT_TOKEN_ENV = "GATEWAY_TOKEN";

export type ContractErrorKind = "io" | "parse" | "unsupported-version" | "invalid";

export class ContractError extends Error {
  constructor(
    readonly kind: ContractErrorKind,
    readonly file: string,
    message: string,
    readonly found?: number,
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

/** A field-level decode failure; reported as a parse error. */
class DecodeError extends Error {}

// ---------------------------------------------------------------- decoding

type Obj = Record<string, unknown>;

/** A plain table with only the allowed keys (unknown keys are refused). */
function table(v: unknown, at: string, keys: readonly string[]): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new DecodeError(`${at}: expected a table`);
  }
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new DecodeError(`${at}: unknown field \`${k}\``);
  }
  return v as Obj;
}

function opt<T>(
  o: Obj,
  key: string,
  at: string,
  read: (v: unknown, at: string) => T,
): T | undefined {
  return o[key] === undefined ? undefined : read(o[key], `${at}.${key}`);
}

function req<T>(o: Obj, key: string, at: string, read: (v: unknown, at: string) => T): T {
  if (o[key] === undefined) throw new DecodeError(`${at}: missing field \`${key}\``);
  return read(o[key], `${at}.${key}`);
}

function str(v: unknown, at: string): string {
  if (typeof v !== "string") throw new DecodeError(`${at}: expected a string`);
  return v;
}

function bool(v: unknown, at: string): boolean {
  if (typeof v !== "boolean") throw new DecodeError(`${at}: expected a boolean`);
  return v;
}

/** Unsigned 32-bit integer, like the Rust `u32` it replaces. */
function u32(v: unknown, at: string): number {
  // ponytail: smol-toml reads `1.0` as 1, so a float with no fraction passes.
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
    throw new DecodeError(`${at}: expected an unsigned integer`);
  }
  return v;
}

function rel(v: unknown, at: string): RelPath {
  try {
    return RelPath.parse(str(v, at));
  } catch (e) {
    throw new DecodeError(`${at}: ${(e as Error).message}`);
  }
}

function oneOf<T extends string>(values: readonly T[]) {
  return (v: unknown, at: string): T => {
    if (!values.includes(v as T)) {
      throw new DecodeError(`${at}: expected one of ${values.join(", ")}`);
    }
    return v as T;
  };
}

function list<T>(read: (v: unknown, at: string) => T) {
  return (v: unknown, at: string): T[] => {
    if (!Array.isArray(v)) throw new DecodeError(`${at}: expected an array`);
    return v.map((item, i) => read(item, `${at}[${i}]`));
  };
}

/** Drops `undefined` values so they are not written. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

// ---------------------------------------------------------- contract files

interface ContractSpec<T> {
  file: string;
  format: "toml" | "json";
  /** `version` is the file's (readable) schema version; the result is the current version. */
  decode(doc: Obj, version: number): T;
  encode(value: T): Obj;
  problems(value: T): string[];
}

/** Parses, checks the version first, then validates. */
export function fromText<T>(spec: ContractSpec<T>, text: string): T {
  const fail = (message: string) =>
    new ContractError("parse", spec.file, `${spec.file}: ${message}`);
  let doc: unknown;
  try {
    doc =
      spec.format === "toml" ? parseToml(text, { unsafeKeyBehaviour: "throw" }) : JSON.parse(text);
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    throw fail("expected a table at the top level");
  }
  const raw = (doc as Obj).schema_version;
  if (raw === undefined) throw fail("missing field `schema_version`");
  let found: number;
  try {
    found = u32(raw, "schema_version");
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (!READABLE_VERSIONS.includes(found)) {
    throw new ContractError(
      "unsupported-version",
      spec.file,
      `${spec.file}: schema_version ${found} is not supported (expected ${SCHEMA_VERSION}); ` +
        "the file is left unchanged",
      found,
    );
  }
  let value: T;
  try {
    value = spec.decode(doc as Obj, found);
  } catch (e) {
    if (e instanceof DecodeError) throw fail(e.message);
    throw e;
  }
  validate(spec, value);
  return value;
}

export function validate<T>(spec: ContractSpec<T>, value: T): void {
  const problems = spec.problems(value);
  if (problems.length > 0) {
    throw new ContractError(
      "invalid",
      spec.file,
      `${spec.file}: ${problems.join("; ")}`,
      undefined,
      problems,
    );
  }
}

/** Validates, then serializes. */
export function toText<T>(spec: ContractSpec<T>, value: T): string {
  validate(spec, value);
  const doc = spec.encode(value);
  return spec.format === "toml" ? stringifyToml(doc) : `${JSON.stringify(doc, null, 2)}\n`;
}

/** `undefined` when the file does not exist. */
export function load<T>(spec: ContractSpec<T>, root: string): T | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, spec.file), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new ContractError("io", spec.file, (e as Error).message);
  }
  return fromText(spec, text);
}

// ------------------------------------------------------------ harness.toml

/** Agent ID from the project configuration (a slug), e.g. `claude-code`. */
export type AgentId = string;
export type Placement = "copy" | "reference";
export type SourceKind = "local-dir" | "wiki-gateway";

/** `instructions` is required; an absent optional path is disabled. */
export interface PathsConfig {
  instructions: RelPath;
  artifacts?: RelPath;
  docs?: RelPath;
  references?: RelPath;
}

export interface BacklogConfig {
  enabled: boolean;
  path: RelPath;
}

export interface AgentConfig {
  id: AgentId;
  placement: Placement;
}

export interface SourceConfig {
  id: string;
  kind: SourceKind;
  /** `local-dir` only: project-relative directory. */
  path?: RelPath;
  /** `wiki-gateway` only: name of the environment variable, never a value. */
  tokenEnv?: string;
}

export interface SkillConfig {
  /** Stable ID; also the directory name under `.skills/`. */
  id: string;
  source: string;
  /** Wiki page UUID, or a directory relative to a local source. */
  reference: string;
  /** Wiki path prefix such as `skill`; only for `wiki-gateway`. */
  pageType?: string;
}

export interface HarnessConfig {
  schemaVersion: number;
  paths: PathsConfig;
  backlog: BacklogConfig;
  agents: AgentConfig[];
  sources: SourceConfig[];
  skills: SkillConfig[];
  /**
   * Hook reference entries the user added (instruction 0026). Recorded and
   * mentioned in guidance only; nothing is installed or run. Omitted when
   * empty, so files written before it stay unchanged.
   */
  hooks?: HookConfig[];
  /** Content service (Stage 2 spec §7, instruction 0030). */
  service?: ServiceConfig;
  /** Omitted when empty. */
  dynamicSkills?: DynamicSkillConfig[];
  /** Omitted when empty. */
  dynamicReferences?: DynamicReferenceConfig[];
}

export interface ServiceConfig {
  url: string;
  /** Service project UUID, lowercase. */
  project: string;
  /** Name of the environment variable, never a value. */
  tokenEnv: string;
}

export interface DynamicSkillConfig {
  /** Skill `name` from the service; also the stub directory name. */
  id: string;
  /** `<repository UUID>/<item UUID>`: always the latest revision. */
  address: string;
  /** false: the stubs are added to the managed `.gitignore` block. */
  track: boolean;
}

export interface DynamicReferenceConfig {
  address: string;
  /** Display name (the service aliases). */
  title: string;
}

export interface HookConfig {
  /** A hook `id` from the project configuration. */
  id: string;
}

export function configLayout(c: HarnessConfig): Layout {
  return { ...c.paths, backlogEnabled: c.backlog.enabled };
}

export function defaultConfig(): HarnessConfig {
  const l = defaultLayout();
  return {
    schemaVersion: SCHEMA_VERSION,
    paths: compact({
      instructions: l.instructions,
      artifacts: l.artifacts,
      docs: l.docs,
      references: l.references,
    }),
    backlog: { enabled: false, path: backlogPath(l) },
    agents: [],
    sources: [],
    skills: [],
  };
}

const placement = oneOf<Placement>(["copy", "reference"]);
function agentId(v: unknown, at: string): AgentId {
  const s = str(v, at);
  if (!isSlug(s)) throw new DecodeError(`${at}: agent id \`${s}\` must be a slug`);
  return s;
}

/**
 * Schema 1: `output` becomes `artifacts` with its value kept (directories
 * are never moved); missing `instructions`/`references` get the defaults.
 */
function pathsV1(v: unknown): PathsConfig {
  const p = table(v, "paths", ["instructions", "references", "output"]);
  const d = defaultLayout();
  return {
    instructions: opt(p, "instructions", "paths", rel) ?? d.instructions,
    artifacts: req(p, "output", "paths", rel),
    references: opt(p, "references", "paths", rel) ?? RelPath.unchecked(DEFAULT_REFERENCES_DIR),
  };
}

/** Schema 2: an absent optional key means that path is disabled. */
function pathsV2(v: unknown): PathsConfig {
  const p = table(v, "paths", ["instructions", "artifacts", "docs", "references"]);
  return compact({
    instructions: req(p, "instructions", "paths", rel),
    artifacts: opt(p, "artifacts", "paths", rel),
    docs: opt(p, "docs", "paths", rel),
    references: opt(p, "references", "paths", rel),
  });
}

const hooksField = (hooks: HookConfig[] | undefined) =>
  hooks && hooks.length > 0 ? { hooks } : {};

export const HARNESS_CONFIG: ContractSpec<HarnessConfig> = {
  file: CONFIG_FILE,
  format: "toml",

  decode(doc, version) {
    const o = table(doc, "root", [
      "schema_version",
      "paths",
      "backlog",
      "agents",
      "sources",
      "skills",
      "hooks",
      "service",
      "dynamic_skills",
      "dynamic_references",
    ]);
    const rawPaths = req(o, "paths", "root", (v) => v);
    const backlog = table(
      req(o, "backlog", "root", (v) => v),
      "backlog",
      ["enabled", "path"],
    );
    return {
      schemaVersion: SCHEMA_VERSION,
      paths: version === 1 ? pathsV1(rawPaths) : pathsV2(rawPaths),
      backlog: {
        enabled: req(backlog, "enabled", "backlog", bool),
        path: req(backlog, "path", "backlog", rel),
      },
      agents:
        opt(
          o,
          "agents",
          "root",
          list((v, at) => {
            const a = table(v, at, ["id", "placement"]);
            return { id: req(a, "id", at, agentId), placement: req(a, "placement", at, placement) };
          }),
        ) ?? [],
      sources:
        opt(
          o,
          "sources",
          "root",
          list((v, at) => {
            const s = table(v, at, ["id", "kind", "path", "token_env"]);
            return compact({
              id: req(s, "id", at, str),
              kind: req(s, "kind", at, oneOf<SourceKind>(["local-dir", "wiki-gateway"])),
              path: opt(s, "path", at, rel),
              tokenEnv: opt(s, "token_env", at, str),
            });
          }),
        ) ?? [],
      skills:
        opt(
          o,
          "skills",
          "root",
          list((v, at) => {
            const k = table(v, at, ["id", "source", "ref", "type"]);
            return compact({
              id: req(k, "id", at, str),
              source: req(k, "source", at, str),
              reference: req(k, "ref", at, str),
              pageType: opt(k, "type", at, str),
            });
          }),
        ) ?? [],
      ...hooksField(
        opt(
          o,
          "hooks",
          "root",
          list((v, at) => ({ id: req(table(v, at, ["id"]), "id", at, str) })),
        ),
      ),
      ...dynamicFields(o),
    };
  },

  encode(c) {
    return {
      schema_version: c.schemaVersion,
      paths: compact({
        instructions: c.paths.instructions.toString(),
        artifacts: c.paths.artifacts?.toString(),
        docs: c.paths.docs?.toString(),
        references: c.paths.references?.toString(),
      }),
      backlog: { enabled: c.backlog.enabled, path: c.backlog.path.toString() },
      agents: c.agents.map((a) => ({ id: a.id, placement: a.placement })),
      sources: c.sources.map((s) =>
        compact({ id: s.id, kind: s.kind, path: s.path?.toString(), token_env: s.tokenEnv }),
      ),
      skills: c.skills.map((k) =>
        compact({ id: k.id, source: k.source, ref: k.reference, type: k.pageType }),
      ),
      ...(c.hooks?.length ? { hooks: c.hooks.map((h) => ({ id: h.id })) } : {}),
      ...(c.service
        ? {
            service: {
              url: c.service.url,
              project: c.service.project,
              token_env: c.service.tokenEnv,
            },
          }
        : {}),
      ...(c.dynamicSkills?.length
        ? {
            dynamic_skills: c.dynamicSkills.map((d) => ({
              id: d.id,
              address: d.address,
              track: d.track,
            })),
          }
        : {}),
      ...(c.dynamicReferences?.length
        ? {
            dynamic_references: c.dynamicReferences.map((d) => ({
              address: d.address,
              title: d.title,
            })),
          }
        : {}),
    };
  },

  problems(c) {
    const p: string[] = [];
    // `agent.db` at the root is what v0.1.0 wrote; it never created a file.
    const expected = backlogPath(configLayout(c));
    if (!c.backlog.path.equals(expected) && c.backlog.path.toString() !== BACKLOG_FILE) {
      p.push(`backlog.path must be \`${expected}\`, got \`${c.backlog.path}\``);
    }
    unique(
      p,
      "agent",
      c.agents.map((a) => a.id),
    );
    unique(
      p,
      "source",
      c.sources.map((s) => s.id),
    );
    unique(
      p,
      "skill",
      c.skills.map((s) => s.id),
    );
    unique(
      p,
      "hook",
      (c.hooks ?? []).map((h) => h.id),
    );
    for (const h of c.hooks ?? []) {
      if (h.id === "" || /\p{Cc}/u.test(h.id)) p.push(`hook id \`${h.id}\` is invalid`);
    }

    for (const s of c.sources) {
      if (!isSlug(s.id)) p.push(`source id \`${s.id}\` must be a slug`);
      if (s.kind === "local-dir") {
        if (s.path === undefined) p.push(`source \`${s.id}\`: local-dir needs \`path\``);
        if (s.tokenEnv !== undefined)
          p.push(`source \`${s.id}\`: local-dir takes no \`token_env\``);
      } else {
        if (s.path !== undefined) p.push(`source \`${s.id}\`: wiki-gateway takes no \`path\``);
        if (s.tokenEnv === undefined) {
          p.push(`source \`${s.id}\`: wiki-gateway needs \`token_env\``);
        } else if (!isEnvName(s.tokenEnv)) {
          p.push(
            `source \`${s.id}\`: token_env \`${s.tokenEnv}\` must be an environment variable ` +
              "name (A-Z, 0-9, _), never a token value",
          );
        }
      }
    }

    for (const k of c.skills) {
      if (!isSlug(k.id)) p.push(`skill id \`${k.id}\` must be a slug`);
      const src = c.sources.find((s) => s.id === k.source);
      if (!src) {
        p.push(`skill \`${k.id}\`: unknown source \`${k.source}\``);
        continue;
      }
      if (src.kind === "wiki-gateway") {
        if (!isUuid(k.reference)) p.push(`skill \`${k.id}\`: ref must be a page UUID`);
        if (k.pageType !== undefined && !isPageType(k.pageType)) {
          p.push(`skill \`${k.id}\`: type must be slugs joined by \`/\``);
        }
      } else {
        try {
          RelPath.parse(k.reference);
        } catch (e) {
          p.push(`skill \`${k.id}\`: ref ${(e as Error).message}`);
        }
        if (k.pageType !== undefined) p.push(`skill \`${k.id}\`: type is only for wiki-gateway`);
      }
    }
    dynamicProblems(c, p);
    return p;
  },
};

function dynamicFields(o: Obj): Partial<HarnessConfig> {
  const out: Partial<HarnessConfig> = {};
  const service = opt(o, "service", "root", (v, at) => {
    const s = table(v, at, ["url", "project", "token_env"]);
    return {
      url: req(s, "url", at, str),
      project: req(s, "project", at, str),
      tokenEnv: req(s, "token_env", at, str),
    };
  });
  if (service) out.service = service;
  const skills = opt(
    o,
    "dynamic_skills",
    "root",
    list((v, at) => {
      const d = table(v, at, ["id", "address", "track"]);
      return {
        id: req(d, "id", at, str),
        address: req(d, "address", at, str),
        track: req(d, "track", at, bool),
      };
    }),
  );
  if (skills?.length) out.dynamicSkills = skills;
  const refs = opt(
    o,
    "dynamic_references",
    "root",
    list((v, at) => {
      const d = table(v, at, ["address", "title"]);
      return { address: req(d, "address", at, str), title: req(d, "title", at, str) };
    }),
  );
  if (refs?.length) out.dynamicReferences = refs;
  return out;
}

function dynamicProblems(c: HarnessConfig, p: string[]): void {
  const s = c.service;
  if (s) {
    if (!isServiceUrl(s.url)) {
      p.push("service.url must be https://, or http:// to a loopback address");
    }
    if (!isUuid(s.project) || s.project !== s.project.toLowerCase()) {
      p.push("service.project must be a lowercase service project UUID");
    }
    if (!isEnvName(s.tokenEnv)) {
      p.push(
        `service.token_env \`${s.tokenEnv}\` must be an environment variable name (A-Z, 0-9, _), never a token value`,
      );
    }
  }
  const skills = c.dynamicSkills ?? [];
  const refs = c.dynamicReferences ?? [];
  if (!s && (skills.length > 0 || refs.length > 0)) {
    p.push("dynamic_skills and dynamic_references need [service]");
  }
  unique(
    p,
    "dynamic skill",
    skills.map((d) => d.id),
  );
  unique(
    p,
    "dynamic skill address",
    skills.map((d) => d.address),
  );
  unique(
    p,
    "dynamic reference",
    refs.map((d) => d.address),
  );
  for (const d of skills) {
    if (!isSlug(d.id)) p.push(`dynamic skill id \`${d.id}\` must be a slug`);
    if (c.skills.some((k) => k.id.toLowerCase() === d.id.toLowerCase())) {
      p.push(`dynamic skill \`${d.id}\` has the same name as a skill`);
    }
    if (!isAddress(d.address))
      p.push(`dynamic skill \`${d.id}\`: address must be <repository UUID>/<item UUID>`);
  }
  for (const d of refs) {
    if (!isAddress(d.address))
      p.push(`dynamic reference \`${d.address}\`: address must be <repository UUID>/<item UUID>`);
    if (d.title.trim() === "" || /\p{Cc}/u.test(d.title)) {
      p.push(`dynamic reference \`${d.address}\`: title is invalid`);
    }
  }
}

/** `https://`, or `http://` to a loopback host; no credentials, query or fragment. */
export function isServiceUrl(s: string): boolean {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return false;
  }
  const loopback =
    u.hostname === "localhost" || /^127\./.test(u.hostname) || u.hostname === "[::1]";
  return (
    (u.protocol === "https:" || (u.protocol === "http:" && loopback)) &&
    !u.username &&
    !u.password &&
    !u.search &&
    !u.hash &&
    !s.endsWith("/")
  );
}

/** `<repository UUID>/<item UUID>` in lowercase, without `@<ref>`. */
export function isAddress(s: string): boolean {
  const [repo, item, ...rest] = s.split("/");
  return (
    rest.length === 0 &&
    repo !== undefined &&
    item !== undefined &&
    isUuid(repo) &&
    isUuid(item) &&
    s === s.toLowerCase()
  );
}

// ------------------------------------------------------- harness.lock.json

export interface LockedFile {
  /** Relative to `.skills/<id>/`. */
  path: RelPath;
  /** `sha256:<hex>` of the bytes written locally. */
  hash: string;
  locale?: string;
  /** Revision reported by the source (gateway `contentHash`), verbatim. */
  revision?: string;
}

export interface LockedSkill {
  id: string;
  source: string;
  reference: string;
  pageType?: string;
  files: LockedFile[];
}

/** A downloaded document (catalog `docs`), saved under the references path. */
export interface LockedDoc {
  id: string;
  url: string;
  /** Project-relative, below the references path. */
  path: RelPath;
  /** `sha256:<hex>` of the saved bytes. */
  hash: string;
}

export interface HarnessLock {
  schemaVersion: number;
  skills: LockedSkill[];
  /** Absent or empty: nothing downloaded; written only when non-empty. */
  docs?: LockedDoc[];
}

export function defaultLock(): HarnessLock {
  return { schemaVersion: SCHEMA_VERSION, skills: [] };
}

export const HARNESS_LOCK: ContractSpec<HarnessLock> = {
  file: LOCK_FILE,
  format: "json",

  decode(doc) {
    const o = table(doc, "root", ["schema_version", "skills", "docs"]);
    const docs = opt(
      o,
      "docs",
      "root",
      list((v, at) => {
        const d = table(v, at, ["id", "url", "path", "hash"]);
        return {
          id: req(d, "id", at, str),
          url: req(d, "url", at, str),
          path: req(d, "path", at, rel),
          hash: req(d, "hash", at, str),
        };
      }),
    );
    return {
      ...(docs?.length ? { docs } : {}),
      schemaVersion: SCHEMA_VERSION, // version 1 is upgraded in memory
      skills:
        opt(
          o,
          "skills",
          "root",
          list((v, at) => {
            const s = table(v, at, ["id", "source", "ref", "type", "files"]);
            return compact({
              id: req(s, "id", at, str),
              source: req(s, "source", at, str),
              reference: req(s, "ref", at, str),
              pageType: opt(s, "type", at, str),
              files: req(
                s,
                "files",
                at,
                list((fv, fat) => {
                  const f = table(fv, fat, ["path", "hash", "locale", "revision"]);
                  return compact({
                    path: req(f, "path", fat, rel),
                    hash: req(f, "hash", fat, str),
                    locale: opt(f, "locale", fat, str),
                    revision: opt(f, "revision", fat, str),
                  });
                }),
              ),
            });
          }),
        ) ?? [],
    };
  },

  encode(l) {
    return {
      schema_version: l.schemaVersion,
      skills: l.skills.map((s) =>
        compact({
          id: s.id,
          source: s.source,
          ref: s.reference,
          type: s.pageType,
          files: s.files.map((f) =>
            compact({
              path: f.path.toString(),
              hash: f.hash,
              locale: f.locale,
              revision: f.revision,
            }),
          ),
        }),
      ),
      ...(l.docs?.length
        ? {
            docs: l.docs.map((d) => ({
              id: d.id,
              url: d.url,
              path: d.path.toString(),
              hash: d.hash,
            })),
          }
        : {}),
    };
  },

  problems(l) {
    const p: string[] = [];
    const docs = l.docs ?? [];
    unique(
      p,
      "doc",
      docs.map((d) => d.id),
    );
    unique(
      p,
      "doc path",
      docs.map((d) => d.path.toString()),
    );
    for (const d of docs) {
      if (!isSha256(d.hash)) p.push(`doc \`${d.id}\`: hash must be sha256:<64 hex>`);
    }
    unique(
      p,
      "skill",
      l.skills.map((s) => s.id),
    );
    for (const s of l.skills) {
      if (!isSlug(s.id)) p.push(`skill id \`${s.id}\` must be a slug`);
      if (s.files.length === 0) p.push(`skill \`${s.id}\` lists no files`);
      unique(
        p,
        "file",
        s.files.map((f) => `${s.id}/${f.path}`),
      );
      for (const f of s.files) {
        if (!isSha256(f.hash)) {
          p.push(`skill \`${s.id}\` file \`${f.path}\`: hash must be sha256:<64 hex>`);
        }
      }
    }
    return p;
  },
};

// ----------------------------------------------------- .harness/state.json

export interface AppliedRecord {
  /** Also the backup directory name under `.harness/backups/`. */
  id: string;
  /** RFC 3339 timestamp with offset. */
  at: string;
  toolVersion: string;
}

/** Ownership is per file (`block` undefined) or per managed block. */
export interface ManagedEntry {
  path: RelPath;
  block?: string;
  /** Baseline: `sha256:<hex>` of the owned file or block content. */
  hash: string;
}

export interface Deployment {
  skill: string;
  agent: AgentId;
  placement: Placement;
  target: RelPath;
  /** Copies only. */
  hash?: string;
}

export interface AdapterRecord {
  agent: AgentId;
  /** Adapter contract version this tool implements for the agent. */
  version: string;
}

export interface HarnessState {
  schemaVersion: number;
  /** Only successful applies are recorded. */
  lastSuccess?: AppliedRecord;
  managed: ManagedEntry[];
  deployments: Deployment[];
  adapters: AdapterRecord[];
}

export function defaultState(): HarnessState {
  return { schemaVersion: SCHEMA_VERSION, managed: [], deployments: [], adapters: [] };
}

export const HARNESS_STATE: ContractSpec<HarnessState> = {
  file: STATE_FILE,
  format: "json",

  decode(doc) {
    const o = table(doc, "root", [
      "schema_version",
      "last_success",
      "managed",
      "deployments",
      "adapters",
    ]);
    return compact({
      schemaVersion: SCHEMA_VERSION, // version 1 is upgraded in memory
      lastSuccess: opt(o, "last_success", "root", (v, at) => {
        const r = table(v, at, ["id", "at", "tool_version"]);
        return {
          id: req(r, "id", at, str),
          at: req(r, "at", at, str),
          toolVersion: req(r, "tool_version", at, str),
        };
      }),
      managed:
        opt(
          o,
          "managed",
          "root",
          list((v, at) => {
            const m = table(v, at, ["path", "block", "hash"]);
            return compact({
              path: req(m, "path", at, rel),
              block: opt(m, "block", at, str),
              hash: req(m, "hash", at, str),
            });
          }),
        ) ?? [],
      deployments:
        opt(
          o,
          "deployments",
          "root",
          list((v, at) => {
            const d = table(v, at, ["skill", "agent", "placement", "target", "hash"]);
            return compact({
              skill: req(d, "skill", at, str),
              agent: req(d, "agent", at, agentId),
              placement: req(d, "placement", at, placement),
              target: req(d, "target", at, rel),
              hash: opt(d, "hash", at, str),
            });
          }),
        ) ?? [],
      adapters:
        opt(
          o,
          "adapters",
          "root",
          list((v, at) => {
            const a = table(v, at, ["agent", "version"]);
            return { agent: req(a, "agent", at, agentId), version: req(a, "version", at, str) };
          }),
        ) ?? [],
    });
  },

  encode(s) {
    return compact({
      schema_version: s.schemaVersion,
      last_success: s.lastSuccess && {
        id: s.lastSuccess.id,
        at: s.lastSuccess.at,
        tool_version: s.lastSuccess.toolVersion,
      },
      managed: s.managed.map((m) =>
        compact({ path: m.path.toString(), block: m.block, hash: m.hash }),
      ),
      deployments: s.deployments.map((d) =>
        compact({
          skill: d.skill,
          agent: d.agent,
          placement: d.placement,
          target: d.target.toString(),
          hash: d.hash,
        }),
      ),
      adapters: s.adapters.map((a) => ({ agent: a.agent, version: a.version })),
    });
  },

  problems(s) {
    const p: string[] = [];
    if (s.lastSuccess && !isSlug(s.lastSuccess.id)) {
      p.push(`last_success.id \`${s.lastSuccess.id}\` must be a slug`);
    }
    unique(
      p,
      "managed entry",
      s.managed.map((m) => `${m.path}#${m.block ?? "*"}`),
    );
    for (const m of s.managed) {
      if (!isSha256(m.hash)) p.push(`managed \`${m.path}\`: hash must be sha256:<64 hex>`);
      if (
        m.block !== undefined &&
        s.managed.some((o) => o.path.equals(m.path) && o.block === undefined)
      ) {
        p.push(`\`${m.path}\` is owned both as a whole file and by block \`${m.block}\``);
      }
    }
    unique(
      p,
      "deployment target",
      s.deployments.map((d) => d.target.toString()),
    );
    for (const d of s.deployments) {
      if (d.placement === "copy" && (d.hash === undefined || !isSha256(d.hash))) {
        p.push(`deployment \`${d.target}\`: copy needs a sha256 hash`);
      } else if (d.placement === "reference" && d.hash !== undefined) {
        p.push(`deployment \`${d.target}\`: reference takes no hash`);
      }
    }
    unique(
      p,
      "adapter",
      s.adapters.map((a) => a.agent),
    );
    return p;
  },
};

/** `.harness/backups/<apply-id>/<rel>`: the pre-apply copy of `rel`. */
export function backupPath(applyId: string, rel: RelPath): RelPath | undefined {
  if (!isSlug(applyId)) return undefined;
  try {
    return RelPath.parse(`${BACKUPS_DIR}/${applyId}/${rel}`);
  } catch {
    return undefined;
  }
}

// ----------------------------------------------------------------- helpers

/** Reports case-insensitive duplicates. */
function unique(problems: string[], what: string, ids: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    const key = id.toLowerCase();
    if (seen.has(key)) problems.push(`duplicate ${what} \`${id}\``);
    seen.add(key);
  }
}

/** `[A-Za-z0-9._-]+`, not starting with `.` or `-`. Safe as a directory name. */
export function isSlug(s: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(s);
}

/** A wiki path type such as `skill` or `claude/hook`: slugs joined by `/`. */
export function isPageType(s: string): boolean {
  return s.split("/").every(isSlug);
}

/** `[A-Z_][A-Z0-9_]*`. */
export function isEnvName(s: string): boolean {
  return /^[A-Z_][A-Z0-9_]*$/.test(s);
}

/** Hyphenated hex UUID, any version. */
export function isUuid(s: string): boolean {
  return /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/.test(s);
}

/** `sha256:` followed by 64 lowercase hex digits. */
export function isSha256(s: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(s);
}
