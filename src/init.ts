// Initialization orchestration (instruction 0010): loads existing state and
// combines every module into one plan, so the TUI can preview and apply it
// in a single explicit step. No terminal code here.

import fs from "node:fs";
import * as apply from "./apply.js";
import { type AgentEntry, builtinAgents, type HookEntry, knownAgents } from "./catalog.js";
import {
  CONFIG_FILE,
  configLayout,
  defaultLock,
  defaultState,
  HARNESS_CONFIG,
  HARNESS_LOCK,
  HARNESS_STATE,
  type HarnessConfig,
  type HarnessLock,
  type HarnessState,
  LOCK_FILE,
  load as loadContract,
  toText,
  validate,
} from "./contract.js";
import type { Downloaded } from "./docs.js";
import * as gitignore from "./gitignore.js";
import * as guidance from "./guidance.js";
import {
  applyHiddenAttribute,
  type HiddenAttr,
  type ProjectRoot,
  RelPath,
  validateLayout,
} from "./paths.js";
import * as placement from "./placement.js";
import * as service from "./service.js";
import { importItems, lockWith, type Package } from "./sources.js";

/** Existing files in the project. `config` is undefined before the first init. */
export interface Loaded {
  config?: HarnessConfig;
  lock: HarnessLock;
  state: HarnessState;
}

/** Throws on unreadable or unsupported files instead of ignoring them. */
export function load(root: ProjectRoot): Loaded {
  const config = loadContract(HARNESS_CONFIG, root.path);
  const out: Loaded = {
    lock: loadContract(HARNESS_LOCK, root.path) ?? defaultLock(),
    state: loadContract(HARNESS_STATE, root.path) ?? defaultState(),
  };
  if (config !== undefined) out.config = config;
  return out;
}

/** A skill fetched in this session, to import on apply. */
export interface PendingImport {
  skillId: string;
  sourceId: string;
  reference: string;
  pageType?: string;
  acceptPartial: boolean;
  package: Package;
}

export interface Prepared {
  config: HarnessConfig;
  lock: HarnessLock;
  plan: apply.Plan;
  git: gitignore.GitReport;
  warnings: string[];
}

/**
 * Builds the full plan: imports, instruction dirs, guidance blocks, skill
 * copies, `.gitignore` block, `harness.toml` and `harness.lock.json`.
 * `agents` is the agent list of the project configuration; configured IDs
 * missing from it are kept but get no guidance or copies.
 * Reads only; nothing is written. Throws an `Error` with a readable message.
 */
export async function prepare(
  root: ProjectRoot,
  loaded: Loaded,
  config: HarnessConfig,
  imports: PendingImport[],
  agents: AgentEntry[] = builtinAgents(),
  hooks: HookEntry[] = [],
  downloads: Downloaded[] = [],
  stubs: service.Stub[] = [],
): Promise<Prepared> {
  validate(HARNESS_CONFIG, config);
  const errs = validateLayout(configLayout(config), root);
  if (errs.length > 0) throw new Error(errs.map((e) => e.message).join("; "));

  let lock = loaded.lock;
  const imported: apply.Desired[] = [];
  for (const i of imports) {
    try {
      const req = {
        skillId: i.skillId,
        sourceId: i.sourceId,
        reference: i.reference,
        acceptPartial: i.acceptPartial,
        ...(i.pageType === undefined ? {} : { pageType: i.pageType }),
      };
      const [desired, locked] = importItems(root, lock, req, i.package);
      lock = lockWith(lock, locked);
      imported.push(...desired);
    } catch (e) {
      throw new Error(`${i.skillId}: ${(e as Error).message}`);
    }
  }

  const [dirs, desired] = await guidance.planItems(root, config, agents, hooks);
  const { artifacts, docs, references } = config.paths;
  for (const d of [docs, references, artifacts]) if (d) dirs.push(d);
  // Git keeps no empty directories: a new tracked directory gets an empty,
  // create-only `.gitkeep`. Existing directories and ignored ones get none.
  for (const d of dirs) {
    if ((!artifacts || !d.equals(artifacts)) && !fs.existsSync(root.abs(d))) {
      desired.push(apply.createOnly(d.join(".gitkeep"), ""));
    }
  }
  desired.push(...imported);
  if (downloads.length > 0 && !references) {
    throw new Error("문서를 내려받으려면 참조 문서 경로를 사용해야 합니다.");
  }
  for (const d of downloads) {
    // Owned file: an existing file with other content is a conflict, never overwritten.
    const path = (references as RelPath).join(d.entry.filename);
    desired.push(apply.fileItem(path, d.bytes));
    const docs = (lock.docs ?? []).filter((x) => x.id !== d.entry.id);
    lock = { ...lock, docs: [...docs, { id: d.entry.id, url: d.entry.url, path, hash: d.hash }] };
  }

  const placed = placement.planPlacement(root, config, lock, loaded.state, imported, agents);
  desired.push(...placed.desired);
  const dynamic = planStubs(root, config, lock, loaded.state, stubs, agents);
  desired.push(...dynamic.desired);
  desired.push(...removedStubs(loaded, config));
  placed.deployments.push(...dynamic.deployments);
  const copies = [
    ...placement.ignorePaths(config, lock, agents),
    ...untrackedStubs(config, agents),
  ];
  desired.push(gitignore.desired(root, config, copies));
  desired.push(apply.fileItem(RelPath.unchecked(CONFIG_FILE), toText(HARNESS_CONFIG, config)));
  desired.push(apply.fileItem(RelPath.unchecked(LOCK_FILE), toText(HARNESS_LOCK, lock)));

  const plan = apply.plan(root, loaded.state, dirs, desired);
  plan.deployments = placed.deployments;
  plan.adapters = placed.adapters;
  return {
    config,
    lock,
    plan,
    git: gitignore.gitReport(root, config, copies, "git", agents),
    warnings: placed.warnings,
  };
}

/**
 * Stub `SKILL.md` per new dynamic skill and known agent (Stage 2 spec §7).
 * Only stubs picked in this session are planned: recorded stubs are left
 * alone, so checking an initialized project needs no service access. An
 * existing directory the tool did not deploy is a conflict.
 */
function planStubs(
  root: ProjectRoot,
  config: HarnessConfig,
  lock: HarnessLock,
  state: HarnessState,
  stubs: service.Stub[],
  agents: AgentEntry[],
): { desired: apply.Desired[]; deployments: HarnessState["deployments"] } {
  const out = { desired: [] as apply.Desired[], deployments: [] as HarnessState["deployments"] };
  const s = config.service;
  if (stubs.length === 0) return out;
  if (!s) throw new Error("동적 스킬에는 서비스 설정이 필요합니다.");
  for (const stub of stubs) {
    const same = lock.skills.find((k) => k.id.toLowerCase() === stub.name.toLowerCase());
    if (same)
      throw new Error(`동적 스킬 \`${stub.name}\`이 하네스 스킬 \`${same.id}\`과 이름이 같습니다.`);
    if (!config.dynamicSkills?.some((d) => d.id === stub.name && d.address === stub.address)) {
      throw new Error(`동적 스킬 \`${stub.name}\`이 harness.toml에 없습니다.`);
    }
    const text = service.stubText(stub, s.url, s.tokenEnv);
    for (const [a, entry] of knownAgents(config.agents, agents)) {
      const dir = entry.skillsDir.join(stub.name);
      const target = dir.join("SKILL.md");
      const deployed = state.deployments.some((d) => d.agent === a.id && d.target.equals(target));
      if (!deployed && fs.existsSync(root.abs(dir))) {
        out.desired.push({
          path: target,
          content: Buffer.alloc(0),
          ownership: {
            kind: "unresolvable",
            reason: `\`${dir}/\` already exists and was not deployed by this tool`,
          },
        });
        continue;
      }
      out.desired.push(apply.fileItem(target, text));
      out.deployments.push({
        skill: stub.name,
        agent: a.id,
        placement: "copy",
        target,
        hash: apply.sha256(text),
      });
    }
  }
  return out;
}

/**
 * Stubs of dynamic skills dropped from `harness.toml` (instruction 0031):
 * each recorded stub is deleted only while it still has its recorded hash.
 */
function removedStubs(loaded: Loaded, config: HarnessConfig): apply.Desired[] {
  const keep = new Set((config.dynamicSkills ?? []).map((d) => d.id));
  const gone = new Set(
    (loaded.config?.dynamicSkills ?? []).filter((d) => !keep.has(d.id)).map((d) => d.id),
  );
  return loaded.state.deployments.flatMap((d) =>
    gone.has(d.skill) && d.hash !== undefined ? [apply.removeItem(d.target, d.hash)] : [],
  );
}

/** Stub directories of untracked dynamic skills, for the `.gitignore` block. */
function untrackedStubs(config: HarnessConfig, agents: AgentEntry[]): RelPath[] {
  const out: RelPath[] = [];
  for (const d of config.dynamicSkills ?? []) {
    if (d.track) continue;
    for (const [, entry] of knownAgents(config.agents, agents)) {
      const p = entry.skillsDir.join(d.id);
      if (!out.some((o) => o.equals(p))) out.push(p);
    }
  }
  return out;
}

/** Applies a prepared plan, then tries to hide the output directory. Throws `ApplyError`. */
export function applyPrepared(
  root: ProjectRoot,
  prepared: Prepared,
  state: HarnessState,
): [apply.ApplyReport, HiddenAttr] {
  const report = apply.apply(root, prepared.plan, state);
  // Only a new artifacts directory whose name starts with `.`; a failure is
  // information, never an apply failure.
  const artifacts = prepared.config.paths.artifacts;
  const created = prepared.plan.dirs.some(([d, existed]) => !existed && artifacts?.equals(d));
  const hidden: HiddenAttr =
    report.failed === undefined && artifacts && created && artifacts.fileName().startsWith(".")
      ? applyHiddenAttribute(root.abs(artifacts))
      : { kind: "not-applicable" };
  return [report, hidden];
}
