// Setup wizard (Stage 1 spec §7, Stage 2 spec §2–§3; instructions 0010,
// 0023). Korean UI text. Steps: agents → paths → sources and skills →
// preview → result. An initialized project gets a read-only check instead.
//
// `Wizard` is a plain state machine: `key` changes state and `view` only
// describes it, so drawing never touches the network or disk. Network
// access (skill fetch) happens only when the user activates a button.
// Nothing is written before the explicit apply on the preview step.

import fs from "node:fs";
import { type Detection, detectAll, installRequest } from "./agents.js";
import { type ApplyReport, conflicts, hasWrites, preview, sha256 } from "./apply.js";
import * as catalog from "./catalog.js";
import { type AgentEntry, agentTitle, display, SKILLS_CLI, type SkillsEntry } from "./catalog.js";
import {
  DEFAULT_TOKEN_ENV,
  defaultConfig,
  type HarnessConfig,
  isEnvName,
  isSlug,
  isUuid,
  type Placement,
} from "./contract.js";
import * as docs from "./docs.js";
import type { GitReport } from "./gitignore.js";
import { groupByGuidance, guidanceFiles } from "./guidance.js";
import * as init from "./init.js";
import * as install from "./install.js";
import { SKILLS_LOCK } from "./install.js";
import { LOCAL_FILE, loadToken, Secret, saveToken } from "./local.js";
import {
  backlogPath,
  defaultLayout,
  type HiddenAttr,
  type Layout,
  type ProjectRoot,
  RelPath,
  skillsDir,
  validateLayout,
} from "./paths.js";
import { methods } from "./placement.js";
import * as service from "./service.js";
import { type CatalogEntry, LocalDir, type Package, slugify, WikiGateway } from "./sources.js";

export type Step =
  /** Initialized project, or unreadable files: summary and check only. */
  | "verify"
  | "agents"
  /** Confirmation screen for agent installs. */
  | "agentInstall"
  | "paths"
  | "skills"
  | "preview"
  | "done"
  /** View of the configuration lists, opened from the skills step. */
  | "catalog"
  /** Confirmation screen for one public skill install. */
  | "install"
  /** `npx skills update -p` confirmation (instruction 0029). */
  | "update"
  /** Hook reference entries to add (instruction 0026). */
  | "hooks"
  /** Content-service connection and dynamic skills/references (instruction 0030). */
  | "dynamic";

export const STEPS: [Step, string][] = [
  ["agents", "에이전트"],
  ["paths", "경로·백로그"],
  ["skills", "소스·스킬"],
  ["preview", "미리보기"],
  ["done", "적용·결과"],
];

/** Terminal-independent key. */
export type Key =
  | { name: "enter" | "esc" | "up" | "down" | "pageup" | "pagedown" | "backspace" | "ctrl-c" }
  | { name: "char"; ch: string };

export interface Line {
  text: string;
  bold?: boolean;
  inverse?: boolean;
}

// Rows on the skills step.
const SK_KIND = 0;
const SK_LOCATION = 1;
const SK_TOKEN = 2;
const SK_TYPE = 3;
const SK_REF = 4;
const SK_FETCH = 5;
const SK_NAME = 6;
const SK_PARTIAL = 7;
const SK_ADD = 8;
const SK_LIST = 9;
const SK_CATALOGS = 10;
const SK_HOOKS = 11;
const SK_DYNAMIC = 12;
const SK_FIXED_ROWS = 13;

// Rows on the dynamic content screen; list rows follow.
const DY_TOKEN = 3;
const DY_LIST = 4;
const DY_FIXED_ROWS = 5;
const DY_FIELDS = ["serviceUrl", "serviceProject", "serviceTokenEnv", "serviceToken"] as const;

/** A list entry on the skills step; wiki entries carry their type and name. */
type CatalogPick = CatalogEntry & { pageType?: string; name?: string; blocked?: string };

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const attempt = <T>(f: () => T): Result<T> => {
  try {
    return { ok: true, value: f() };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
};

/** One agent of the configuration on the agents step. */
export interface AgentRow {
  entry: AgentEntry;
  selected: boolean;
  placement: Placement;
  /** Undefined while detection runs. */
  detection?: Detection;
  /** Exit code of the last install (null: signal), or why it could not run. */
  installed?: Result<number | null>;
}

/** Confirmed runs waiting for the terminal handover (see `takeRun`). */
export interface PendingRun {
  kind: "skill" | "agents";
  requests: install.RunRequest[];
  /** Agent rows, in request order (`agents` only). */
  rows: AgentRow[];
}

type InputField =
  | "instructions"
  | "artifacts"
  | "docs"
  | "references"
  | "tokenEnv"
  | "localDir"
  | "token"
  | "pageType"
  | "reference"
  | "skillName"
  | (typeof DY_FIELDS)[number];

export class Wizard {
  step: Step = "agents";
  focus = 0;
  scroll = 0;
  message: string | undefined;
  quit = false;
  /** Set while an async action runs; keys are ignored meanwhile. */
  busy = false;
  readonly loaded: Result<init.Loaded>;
  /** `project.json` or the built-in default, or why it could not be read. */
  readonly project: Result<catalog.Loaded>;
  /** `PATH` used for detection and installs (overridable for tests). */
  pathValue: string | undefined;
  // agents
  agents: AgentRow[] = [];
  // paths
  // Text fields; an empty optional path means disabled.
  instructions = "";
  artifacts = "";
  docs = "";
  references = "";
  backlog = false;
  // sources and skills
  wiki = false;
  localDir = "";
  tokenEnv = DEFAULT_TOKEN_ENV;
  /** Token typed in this session; never drawn. */
  token = "";
  /** Token from `.harness/local.toml`, or why it could not be read. */
  readonly storedToken: Result<Secret | undefined>;
  gatewayUrl: string | undefined;
  pageType = "skill";
  reference = "";
  skillName = "";
  acceptPartial = false;
  catalog: CatalogPick[] = [];
  /** Hook IDs to record in `harness.toml`. */
  hooks: string[] = [];
  /**
   * Initialized project, adding skills or hooks (instruction 0026). Paths
   * and agents come from `harness.toml` and cannot change.
   */
  adding = false;
  /** Catalog `docs` IDs to download before the preview. */
  docPicks: string[] = [];
  /** Download results shown on the preview. */
  docNotes: string[] = [];
  /** Overridable for tests. */
  fetchDoc: docs.Fetch = fetch;
  /** The preview came from [지침 갱신]; Esc returns to the check. */
  refreshing = false;
  /** The read-only check of an initialized project, restored when additions are left. */
  private checked: Wizard["prepared"];
  localSourceId = "local";
  wikiSourceId = "wiki";
  fetched: Package | undefined;
  imports: init.PendingImport[] = [];
  /** Source fields are fixed once a skill from that source was added. */
  localLocked: RelPath | undefined;
  // steps 5-6 and the initialized summary
  prepared: Result<init.Prepared> | undefined;
  result: Result<[ApplyReport, HiddenAttr]> | undefined;
  /** Outcome of saving the typed token after a successful apply. */
  tokenSaved: Result<void> | undefined;
  /** `npx` found on `PATH`, if any. */
  npx: string | undefined;
  // content service (instruction 0030)
  serviceUrl = "";
  /** Service project UUID. */
  serviceProject = "";
  serviceTokenEnv = service.DEFAULT_SERVICE_TOKEN_ENV;
  /** Token typed in this session; never drawn. */
  serviceToken = "";
  /** `[service] token` from `.harness/local.toml`, or why it could not be read. */
  readonly storedServiceToken: Result<Secret | undefined>;
  /** Result of the last connection test and listing. */
  listing: service.Listing | undefined;
  /** Picked dynamic skills: address → tracked by Git. */
  dynSkillPicks = new Map<string, boolean>();
  /** Picked dynamic reference addresses. */
  dynRefPicks: string[] = [];
  /** Recorded dynamic skill and reference addresses picked for removal (0031). */
  dynRemove = new Set<string>();
  /** Overridable for tests. */
  fetchService: service.Fetch = fetch;
  env: NodeJS.ProcessEnv = process.env;
  /** Outcome of saving the typed service token after a successful apply. */
  serviceTokenSaved: Result<void> | undefined;
  /** Index of the skills catalog entry on the install screen. */
  installPick = 0;
  /** Confirmed runs waiting for the terminal handover (see `takeRun`). */
  pending: PendingRun | undefined;
  /** Exit code of the last install (null: signal), or why it could not run. */
  installResult: Result<number | null> | undefined;

  private constructor(
    readonly root: ProjectRoot,
    pathValue: string | undefined,
  ) {
    this.pathValue = pathValue;
    this.loaded = attempt(() => init.load(root));
    this.project = attempt(() => catalog.load(root.path));
    this.storedToken = attempt(() => loadToken(root.path));
    this.npx = install.findProgram(install.NPX, pathValue);
    // Initial paths: `project.json` `paths` (null = disabled), else the defaults.
    const d = defaultLayout();
    const start = this.project.ok ? this.project.value.config.paths : undefined;
    const pick = (v: string | null | undefined, fallback: RelPath | undefined) =>
      v === null ? "" : (v ?? fallback?.toString() ?? "");
    this.instructions = pick(start?.instructions, d.instructions);
    this.artifacts = pick(start?.artifacts, d.artifacts);
    this.docs = pick(start?.docs, d.docs);
    this.references = pick(start?.references, d.references);
    // Connection settings: `harness.toml`, else `project.json`, else defaults.
    const recorded = this.loaded.ok ? this.loaded.value.config?.service : undefined;
    const initial = this.project.ok ? this.project.value.config.service : undefined;
    this.serviceUrl = recorded?.url ?? initial?.url ?? "";
    this.serviceProject = recorded?.project ?? initial?.project ?? "";
    this.serviceTokenEnv =
      recorded?.tokenEnv ?? initial?.tokenEnv ?? service.DEFAULT_SERVICE_TOKEN_ENV;
    this.storedServiceToken = attempt(() => loadToken(root.path, "service"));
    this.agents = this.agentEntries().map((entry) => ({
      entry,
      selected: entry.default,
      placement: "copy",
    }));
  }

  /**
   * Loads the project. Detection is not started here; call `detect()`
   * (the screen does so right after the first draw).
   */
  static async create(
    root: ProjectRoot,
    opts: { pathValue?: string | undefined } = {},
  ): Promise<Wizard> {
    const w = new Wizard(root, "pathValue" in opts ? opts.pathValue : process.env.PATH);
    if (w.initialized() || !w.loaded.ok || !w.project.ok) {
      w.step = "verify";
      // Already initialized: summary and a read-only verification only.
      const config = w.loaded.ok ? w.loaded.value.config : undefined;
      if (w.loaded.ok && config && w.project.ok) {
        const agents = w.project.value.config.agents;
        const hooks = w.hookEntries();
        w.prepared = await settle(init.prepare(root, w.loaded.value, config, [], agents, hooks));
        w.checked = w.prepared;
      }
    }
    return w;
  }

  /** Agent entries of the configuration (empty when it could not be read). */
  agentEntries(): AgentEntry[] {
    return this.project.ok ? this.project.value.config.agents : [];
  }

  skillsEntries(): SkillsEntry[] {
    return this.project.ok ? this.project.value.config.skills : [];
  }

  /** Detects every agent in parallel; the screen redraws when it resolves. */
  async detect(): Promise<void> {
    for (const r of this.agents) delete r.detection;
    const entries = this.agents.map((r) => r.entry);
    const found = await detectAll(entries, undefined, this.pathValue);
    found.forEach((d, i) => {
      const row = this.agents[i];
      if (row) row.detection = d;
    });
  }

  initialized(): boolean {
    return this.loaded.ok && this.loaded.value.config !== undefined;
  }

  // ------------------------------------------------------------------ keys

  async key(k: Key): Promise<void> {
    if (this.busy) return;
    if (k.name === "ctrl-c") {
      this.quit = true; // cancel: nothing has been written before apply
      return;
    }
    const input = this.focusIsInput();
    switch (k.name) {
      case "esc":
        // Esc on the first step quits, like Ctrl+C.
        if (this.step === "agents" || this.step === "verify") this.quit = true;
        else this.back();
        return;
      case "up":
        return this.moveFocus(-1);
      case "down":
        return this.moveFocus(1);
      case "pageup":
        this.scroll = Math.max(0, this.scroll - 10);
        return;
      case "pagedown":
        this.scroll += 10;
        return;
      case "enter":
        this.busy = true;
        try {
          await this.enter();
        } finally {
          this.busy = false;
        }
        return;
      case "backspace": {
        const f = this.inputField();
        if (f) this[f] = [...this[f]].slice(0, -1).join("");
        return;
      }
      case "char":
        if (k.ch === "q" && !input) {
          this.quit = true;
        } else if (k.ch === " " && !input) {
          this.toggle();
        } else {
          const f = this.inputField();
          if (f) this[f] += k.ch;
        }
        return;
    }
  }

  rows(): number {
    switch (this.step) {
      case "paths":
        return 5;
      case "agents":
        return this.agents.length * 2 + 2;
      case "verify":
        return this.verifyActions().length;
      case "skills":
        return SK_FIXED_ROWS + this.catalog.length;
      case "catalog":
        return this.skillsEntries().length + this.docEntries().length;
      case "hooks":
        return this.hookEntries().length;
      case "dynamic":
        return DY_FIXED_ROWS + this.dynItems().length;
      default:
        return 0;
    }
  }

  private moveFocus(delta: number) {
    const rows = this.rows();
    if (rows === 0) {
      // Scrollable text steps.
      this.scroll = Math.max(0, this.scroll + delta);
      return;
    }
    this.focus = (((this.focus + delta) % rows) + rows) % rows;
  }

  focusIsInput(): boolean {
    if (this.step === "paths") return this.focus <= 3;
    if (this.step === "skills") {
      return [SK_LOCATION, SK_TOKEN, SK_TYPE, SK_REF, SK_NAME].includes(this.focus);
    }
    if (this.step === "dynamic") return this.focus <= DY_TOKEN;
    return false;
  }

  private inputField(): InputField | undefined {
    const f = this.focus;
    if (this.step === "paths") {
      return (["instructions", "artifacts", "docs", "references"] as const)[f];
    }
    if (this.step === "dynamic") return DY_FIELDS[f];
    if (this.step !== "skills") return undefined;
    if (f === SK_LOCATION) {
      if (this.wiki) return "tokenEnv";
      return this.localLocked ? undefined : "localDir";
    }
    if (this.wiki && f === SK_TOKEN) return "token";
    if (this.wiki && f === SK_TYPE) return "pageType";
    if (f === SK_REF) return "reference";
    if (f === SK_NAME) return "skillName";
    return undefined;
  }

  private toggle() {
    const f = this.focus;
    if (this.step === "paths" && f === 4) {
      this.backlog = !this.backlog;
    } else if (this.step === "agents") {
      const a = this.agents[Math.floor(f / 2)];
      if (!a) return;
      if (f % 2 === 0) a.selected = !a.selected;
      else a.placement = a.placement === "copy" ? "reference" : "copy";
    } else if (this.step === "skills" && f === SK_KIND) {
      this.wiki = !this.wiki;
      this.catalog = [];
      this.fetched = undefined;
    } else if (this.step === "skills" && f === SK_PARTIAL) {
      this.acceptPartial = !this.acceptPartial;
    } else if (this.step === "catalog" && f >= this.skillsEntries().length) {
      this.toggleDoc(f - this.skillsEntries().length);
    } else if (this.step === "dynamic" && f >= DY_FIXED_ROWS) {
      this.toggleDynamic(f - DY_FIXED_ROWS);
    } else if (this.step === "hooks") {
      const id = this.hookEntries()[f]?.id;
      if (id === undefined) return;
      this.hooks = this.hooks.includes(id)
        ? this.hooks.filter((h) => h !== id)
        : [...this.hooks, id];
    }
  }

  private back() {
    this.message = undefined;
    this.focus = 0;
    this.scroll = 0;
    switch (this.step) {
      case "verify":
      case "agents":
      case "done":
        return;
      case "agentInstall":
        this.focus = this.agentInstallRow();
        this.step = "agents";
        return;
      case "paths":
        this.step = "agents";
        return;
      case "skills":
        if (this.adding) {
          this.stopAdding();
          return;
        }
        this.step = "paths";
        return;
      case "hooks":
        this.focus = SK_HOOKS;
        this.step = "skills";
        return;
      case "dynamic":
        this.focus = SK_DYNAMIC;
        this.step = "skills";
        return;
      case "preview":
        this.prepared = undefined;
        if (this.refreshing) {
          this.stopAdding();
          return;
        }
        this.step = "skills";
        return;
      case "catalog":
        this.focus = SK_CATALOGS;
        this.step = "skills";
        return;
      case "install":
        this.focus = this.installPick;
        this.step = "catalog";
        return;
      case "update":
        this.focus = this.verifyActions().indexOf("update");
        this.step = "verify";
        return;
    }
  }

  private go(step: Step) {
    this.step = step;
    this.focus = 0;
    this.scroll = 0;
    this.message = undefined;
  }

  private async enter() {
    switch (this.step) {
      case "verify":
        switch (this.verifyActions()[this.focus]) {
          case "skills":
            return this.startAdding("skills");
          case "hooks":
            return this.startAdding("hooks");
          case "guidance":
            return this.refreshGuidance();
          case "update":
            this.installResult = undefined;
            return this.go("update");
          default:
            this.quit = true;
            return;
        }
      case "update":
        return this.confirmUpdate();
      case "hooks":
        this.back();
        return;
      case "dynamic":
        if (this.focus >= DY_FIXED_ROWS) this.toggleDynamic(this.focus - DY_FIXED_ROWS);
        else await this.loadService();
        return;
      case "agents":
        if (this.focus === this.agentInstallRow()) {
          this.go("agentInstall");
        } else if (this.focus === this.agentInstallRow() + 1) {
          await this.detect();
          this.message = "다시 감지했습니다.";
        } else {
          this.leaveAgents();
        }
        return;
      case "agentInstall":
        return this.confirmAgentInstall();
      case "paths": {
        const l = attempt(() => this.layout());
        if (l.ok) this.go("skills");
        else this.message = l.error;
        return;
      }
      case "skills":
        switch (this.focus) {
          case SK_FETCH:
            return this.fetch();
          case SK_ADD:
            return this.addImport();
          case SK_LIST:
            return this.loadCatalog();
          case SK_CATALOGS:
            return this.go("catalog");
          case SK_HOOKS:
            return this.go("hooks");
          case SK_DYNAMIC:
            return this.go("dynamic");
          default:
            if (this.focus >= SK_FIXED_ROWS) return this.pickCatalog(this.focus - SK_FIXED_ROWS);
            return this.openPreview();
        }
      case "preview":
        return this.apply();
      case "done":
        this.quit = true;
        return;
      case "catalog":
        if (this.focus >= this.skillsEntries().length) {
          this.toggleDoc(this.focus - this.skillsEntries().length);
        } else if (this.rows() > 0) {
          this.installPick = this.focus;
          this.installResult = undefined;
          this.go("install");
        } else {
          this.back();
        }
        return;
      case "install":
        return this.confirmInstall();
    }
  }

  /** Skill names the harness deployed (lock) or selected in this session. */
  private harnessSkillNames(): string[] {
    const names = this.imports.map((i) => i.skillId);
    if (this.loaded.ok) names.push(...this.loaded.value.lock.skills.map((s) => s.id));
    return names;
  }

  installEntry(): SkillsEntry | undefined {
    return this.skillsEntries()[this.installPick];
  }

  private agentInstallRow(): number {
    return this.agents.length * 2;
  }

  /** Selected agents that are not detected as installed. */
  installTargets(): AgentRow[] {
    return this.agents.filter((r) => r.selected && r.detection?.kind !== "installed");
  }

  private leaveAgents() {
    const selected = this.agents.filter((r) => r.selected);
    if (selected.length === 0) {
      this.message = "에이전트를 하나 이상 선택하세요.";
    } else if (selected.some((r) => r.detection === undefined)) {
      this.message = "감지가 끝날 때까지 기다리세요.";
    } else if (!selected.some((r) => r.detection?.kind === "installed")) {
      this.message = "선택한 에이전트 중 설치된 것이 없습니다. [설치]로 하나 이상 설치하세요.";
    } else {
      this.go("paths");
    }
  }

  /** Queues every available install; nothing runs without this confirmation. */
  private confirmAgentInstall() {
    const run: PendingRun = { kind: "agents", requests: [], rows: [] };
    for (const r of this.installTargets()) {
      const req = installRequest(r.entry, this.pathValue);
      if ("program" in req) {
        run.requests.push(req);
        run.rows.push(r);
      }
    }
    if (run.requests.length === 0) {
      this.message = "실행할 수 있는 설치 명령이 없습니다.";
      return;
    }
    this.pending = run;
    this.message = undefined;
  }

  private installConflict(e: SkillsEntry): install.Conflict {
    return install.conflict(e, this.harnessSkillNames());
  }

  /** Queues the install; nothing runs without this explicit confirmation. */
  private confirmInstall() {
    const e = this.installEntry();
    if (!e) return;
    const args = install.args(e);
    if (!args) {
      this.message = "이 항목은 TUI가 실행하지 않습니다. 안내된 명령을 직접 실행하세요.";
      return;
    }
    const c = this.installConflict(e);
    if (c.kind === "with") {
      this.message = `하네스 스킬 \`${c.name}\`과 이름이 겹쳐 설치하지 않습니다.`;
      return;
    }
    if (!this.npx) {
      this.message = `\`${install.NPX}\`를 찾을 수 없어 설치할 수 없습니다.`;
      return;
    }
    this.pending = { kind: "skill", requests: [{ program: this.npx, args }], rows: [] };
    this.message = undefined;
  }

  /** The confirmed runs, for the caller to run with the terminal handed over. */
  takeRun(): PendingRun | undefined {
    const r = this.pending;
    this.pending = undefined;
    return r;
  }

  /**
   * Records the outcomes of a run returned by `takeRun`, in request order.
   * After agent installs, detection runs again.
   */
  async finishRun(run: PendingRun, results: Result<number | null>[]): Promise<void> {
    if (run.kind === "skill") {
      this.installResult = results[0];
      return;
    }
    run.rows.forEach((r, i) => {
      const res = results[i];
      if (res) r.installed = res;
    });
    await this.detect();
  }

  // --------------------------------------------------------------- actions

  /** Throws with a Korean-prefixed message. */
  private layout(): Layout {
    const resolve = (label: string, input: string) => {
      try {
        return this.root.resolve(input);
      } catch (e) {
        throw new Error(`${label}: ${(e as Error).message}`);
      }
    };
    if (this.instructions.trim() === "") throw new Error("지시서 경로는 비울 수 없습니다.");
    const optional = (label: string, input: string) =>
      input.trim() === "" ? undefined : resolve(label, input);
    const layout: Layout = {
      instructions: resolve("지시서 경로", this.instructions),
      backlogEnabled: this.backlog,
    };
    const artifacts = optional("임시 산출물 경로", this.artifacts);
    const docs = optional("산출물 경로", this.docs);
    const references = optional("참조 문서 경로", this.references);
    if (artifacts) layout.artifacts = artifacts;
    if (docs) layout.docs = docs;
    if (references) layout.references = references;
    const errs = validateLayout(layout, this.root);
    if (errs.length > 0) throw new Error(errs.map((e) => e.message).join("; "));
    return layout;
  }

  private localSource(): [RelPath, LocalDir] {
    let rel = this.localLocked;
    if (!rel) {
      try {
        rel = this.root.resolve(this.localDir);
      } catch (e) {
        throw new Error(`로컬 폴더는 프로젝트 안에 있어야 합니다: ${(e as Error).message}`);
      }
    }
    return [rel, new LocalDir(this.root.abs(rel))];
  }

  private gateway(): WikiGateway {
    const g = new WikiGateway(this.tokenEnv.trim());
    if (this.gatewayUrl) g.baseUrl = this.gatewayUrl;
    g.storedToken =
      Secret.from(this.token) ?? (this.storedToken.ok ? this.storedToken.value : undefined);
    return g;
  }

  private pageTypeValue(): string | undefined {
    const t = this.pageType.trim();
    return this.wiki && t !== "" ? t : undefined;
  }

  private loadCatalog() {
    if (this.wiki) {
      const lock = this.loaded.ok ? this.loaded.value.lock.skills : [];
      const imported = (uuid: string) =>
        [...lock.map((s) => s.reference), ...this.imports.map((i) => i.reference)].some(
          (r) => r.toLowerCase() === uuid.toLowerCase(),
        );
      this.catalog = (this.project.ok ? this.project.value.config.wikiSkills : []).map((e) => {
        const pick: CatalogPick = {
          reference: e.uuid.toLowerCase(),
          title: display(e.title),
          pageType: e.pageType,
          name: e.id,
        };
        if (e.status === "archived") pick.blocked = "보관된 항목은 가져올 수 없습니다";
        else if (imported(e.uuid)) pick.blocked = "이미 가져온 항목입니다";
        return pick;
      });
      this.message = `위키 스킬 ${this.catalog.length}개 (프로젝트 구성)`;
      return;
    }
    try {
      const list = this.localSource()[1].list();
      this.message = list.length === 0 ? "목록이 비어 있습니다." : `${list.length}개 항목`;
      this.catalog = list;
    } catch (e) {
      this.message = `목록 오류: ${(e as Error).message}`;
    }
  }

  private pickCatalog(i: number) {
    const e = this.catalog[i];
    if (!e) return;
    if (e.blocked) {
      this.message = `\`${e.title}\`: ${e.blocked}.`;
      return;
    }
    this.reference = e.reference;
    if (e.pageType) this.pageType = e.pageType;
    this.skillName = e.name ?? slugify(e.title);
    this.fetched = undefined;
    this.focus = SK_FETCH;
    this.message = `\`${e.title}\` 선택됨. [조회]로 내용을 가져오세요.`;
  }

  private async fetch() {
    const reference = this.reference.trim();
    try {
      const pkg = this.wiki
        ? await this.gateway().fetch(reference, this.pageTypeValue())
        : this.localSource()[1].fetch(reference);
      if (this.skillName.trim() === "") this.skillName = slugify(pkg.title ?? reference);
      this.message = `파일 ${pkg.files.length}개를 가져왔습니다.`;
      this.fetched = pkg;
    } catch (e) {
      this.fetched = undefined;
      const msg = (e as Error).message;
      this.message = msg.startsWith("로컬 폴더") ? msg : `조회 오류: ${msg}`;
    }
  }

  private addImport() {
    const pkg = this.fetched;
    if (!pkg) {
      this.message = "먼저 [조회]로 내용을 가져오세요.";
      return;
    }
    const name = this.skillName.trim();
    if (!isSlug(name)) {
      this.message = "스킬 이름은 영문·숫자·`.`·`_`·`-`만 쓸 수 있습니다.";
      return;
    }
    if (this.imports.some((i) => i.skillId.toLowerCase() === name.toLowerCase())) {
      this.message = `\`${name}\`은 이미 선택 목록에 있습니다.`;
      return;
    }
    if (pkg.missingLocales.length > 0 && !this.acceptPartial) {
      this.message = `빠진 언어: ${pkg.missingLocales.join(", ")}. 부분 가져오기를 수락해야 추가할 수 있습니다.`;
      return;
    }
    let sourceId = this.wikiSourceId;
    if (!this.wiki) {
      try {
        this.localLocked = this.localSource()[0];
      } catch (e) {
        this.message = (e as Error).message;
        return;
      }
      sourceId = this.localSourceId;
    }
    const pageType = this.pageTypeValue();
    this.imports.push({
      skillId: name,
      sourceId,
      reference: this.reference.trim(),
      acceptPartial: this.acceptPartial,
      package: pkg,
      ...(pageType === undefined ? {} : { pageType }),
    });
    this.fetched = undefined;
    this.reference = "";
    this.skillName = "";
    this.message = `\`${name}\`을 선택 목록에 추가했습니다.`;
  }

  config(): HarnessConfig {
    const base = this.loaded.ok ? this.loaded.value.config : undefined;
    if (this.adding && base) {
      // Additions only: the recorded config plus new skills, sources and hooks.
      const c: HarnessConfig = {
        ...base,
        sources: [...base.sources],
        skills: [...base.skills, ...this.importedSkills()],
      };
      const has = (id: string) => c.sources.some((s) => s.id === id);
      if (this.localLocked && !has(this.localSourceId)) {
        c.sources.push({ id: this.localSourceId, kind: "local-dir", path: this.localLocked });
      }
      if (this.imports.some((i) => i.sourceId === this.wikiSourceId) && !has(this.wikiSourceId)) {
        c.sources.push({
          id: this.wikiSourceId,
          kind: "wiki-gateway",
          tokenEnv: this.tokenEnv.trim(),
        });
      }
      if (this.hooks.length > 0) c.hooks = this.hooks.map((id) => ({ id }));
      else delete c.hooks;
      return this.withDynamic(c, base);
    }
    const layout = this.layout();
    const c = defaultConfig();
    const { backlogEnabled: _, ...paths } = layout;
    c.paths = paths;
    c.backlog = { enabled: this.backlog, path: backlogPath(layout) };
    c.agents = this.agents
      .filter((a) => a.selected)
      .map((a) => ({ id: a.entry.id, placement: a.placement }));
    if (this.localLocked) {
      c.sources.push({ id: "local", kind: "local-dir", path: this.localLocked });
    }
    if (this.imports.some((i) => i.sourceId === "wiki")) {
      c.sources.push({ id: "wiki", kind: "wiki-gateway", tokenEnv: this.tokenEnv.trim() });
    }
    c.skills = this.importedSkills();
    if (this.hooks.length > 0) c.hooks = this.hooks.map((id) => ({ id }));
    return this.withDynamic(c, undefined);
  }

  private importedSkills(): HarnessConfig["skills"] {
    return this.imports.map((i) => ({
      id: i.skillId,
      source: i.sourceId,
      reference: i.reference,
      ...(i.pageType === undefined ? {} : { pageType: i.pageType }),
    }));
  }

  hookEntries(): catalog.HookEntry[] {
    return this.project.ok ? this.project.value.config.hooks : [];
  }

  /** Additions are offered only when the check found no conflicts. */
  canAdd(): boolean {
    const p = this.prepared;
    return this.initialized() && this.project.ok && !!p?.ok && conflicts(p.value.plan).length === 0;
  }

  private startAdding(first: "skills" | "hooks") {
    const base = this.loaded.ok ? this.loaded.value.config : undefined;
    if (!base) return;
    this.adding = true;
    this.imports = [];
    this.hooks = (base.hooks ?? []).map((h) => h.id);
    // Reuse the recorded sources so new skills share them.
    const local = base.sources.find((s) => s.kind === "local-dir");
    const wiki = base.sources.find((s) => s.kind === "wiki-gateway");
    this.localSourceId = local?.id ?? "local";
    this.localLocked = local?.path;
    this.wikiSourceId = wiki?.id ?? "wiki";
    if (wiki?.tokenEnv) this.tokenEnv = wiki.tokenEnv;
    this.go("skills");
    if (first === "hooks") this.go("hooks");
  }

  /** Buttons on the check screen, in order. */
  verifyActions(): ("skills" | "hooks" | "guidance" | "update")[] {
    const a: ("skills" | "hooks" | "guidance" | "update")[] = [];
    if (this.canAdd()) a.push("skills", "hooks");
    if (this.guidanceStale()) a.push("guidance");
    // Skills the skills CLI installed in this project; it owns their files.
    if (
      this.initialized() &&
      this.project.ok &&
      fs.existsSync(this.root.abs(RelPath.unchecked(SKILLS_LOCK)))
    ) {
      a.push("update");
    }
    return a;
  }

  private confirmUpdate() {
    if (!this.npx) {
      this.message = `\`${install.NPX}\`를 찾을 수 없어 갱신할 수 없습니다.`;
      return;
    }
    this.pending = {
      kind: "skill",
      requests: [{ program: this.npx, args: install.UPDATE_ARGS }],
      rows: [],
    };
    this.message = undefined;
  }

  /** Guidance blocks the check would rewrite (rendered text differs, no conflict). */
  guidanceStale(): boolean {
    const p = this.prepared;
    const config = this.loaded.ok ? this.loaded.value.config : undefined;
    if (!this.canAdd() || !p?.ok || !config) return false;
    const files = groupByGuidance(config, this.agentEntries()).flatMap((g) =>
      g[0] ? guidanceFiles(g[0]).map(([, f]) => f.toString()) : [],
    );
    return p.value.plan.items.some(
      (i) =>
        (i.action.kind === "create" || i.action.kind === "update") &&
        files.includes(i.desired.path.toString()),
    );
  }

  /** Rewrites the managed blocks only; the preview shows every change first. */
  private async refreshGuidance() {
    this.startAdding("skills");
    this.refreshing = true;
    await this.openPreview();
  }

  private stopAdding() {
    this.adding = false;
    this.docPicks = [];
    this.dynSkillPicks.clear();
    this.dynRefPicks = [];
    this.dynRemove.clear();
    this.listing = undefined;
    this.refreshing = false;
    this.prepared = this.checked;
    this.imports = [];
    this.localLocked = undefined;
    this.hooks = [];
    this.step = "verify";
  }

  // ------------------------------------------------- content service (0030)

  /** Listed skills, then recorded skills the listing lacks (shown without a connection). */
  dynSkills(): service.SkillItem[] {
    const listed = this.listing?.skills ?? [];
    const recorded = (this.recordedService()?.dynamicSkills ?? [])
      .filter((d) => !listed.some((x) => x.address === d.address))
      .map((d) => ({ address: d.address, label: d.id, name: d.id, description: "" }));
    return [...listed, ...recorded];
  }

  /** Listed references, then recorded references the listing lacks. */
  dynRefs(): service.Item[] {
    const listed = this.listing?.references ?? [];
    const recorded = (this.recordedService()?.dynamicReferences ?? [])
      .filter((d) => !listed.some((x) => x.address === d.address))
      .map((d) => ({ address: d.address, label: d.title }));
    return [...listed, ...recorded];
  }

  /** Skills, then references: the rows of the dynamic screen. */
  dynItems(): (service.SkillItem | service.Item)[] {
    return [...this.dynSkills(), ...this.dynRefs()];
  }

  /**
   * Recorded stubs of dynamic skill `id`: "modified" if any differs from its
   * recorded hash, "missing" if none is left.
   */
  private stubCheck(id: string): "ok" | "missing" | "modified" {
    const deps = this.loaded.ok
      ? this.loaded.value.state.deployments.filter((d) => d.skill === id && d.hash)
      : [];
    let left = 0;
    for (const d of deps) {
      const abs = this.root.abs(d.target);
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile() || sha256(fs.readFileSync(abs)) !== d.hash) return "modified";
      left++;
    }
    return left > 0 ? "ok" : "missing";
  }

  /** State of a recorded item; "제거 선택" once picked for removal. */
  private recordedState(item: service.SkillItem | service.Item, label: string): string {
    if (this.dynRemove.has(item.address)) return "제거 선택";
    const notes = [label];
    if ("name" in item) {
      const stub = this.stubCheck(item.name);
      if (stub === "modified") return "수정됨";
      if (stub === "missing") notes.push("스텁 없음");
    }
    const l = this.listing;
    const listed = [...(l?.skills ?? []), ...(l?.references ?? [])];
    if (l?.status.kind === "connected" && !listed.some((x) => x.address === item.address)) {
      notes.push("서비스에 없음");
    }
    return notes.join("·");
  }

  /**
   * Token order: the environment variable, then the token typed in this
   * session, then the stored one. Never drawn.
   */
  serviceTokenValue(): Secret | undefined {
    const name = this.serviceTokenEnv.trim();
    const fromEnv = isEnvName(name) ? Secret.from(this.env[name] ?? "") : undefined;
    const stored = this.storedServiceToken.ok ? this.storedServiceToken.value : undefined;
    return fromEnv ?? Secret.from(this.serviceToken) ?? stored;
  }

  /** Tests the connection and lists items. Picks are cleared: they belong to one listing. */
  private async loadService() {
    let url: string;
    try {
      url = service.checkUrl(this.serviceUrl);
    } catch (e) {
      this.message = (e as Error).message;
      return;
    }
    if (!isUuid(this.serviceProject.trim())) {
      this.message = "프로젝트 ID는 서비스 프로젝트 UUID여야 합니다.";
      return;
    }
    if (!isEnvName(this.serviceTokenEnv.trim())) {
      this.message = "토큰 환경변수 이름은 A-Z, 0-9, _만 쓸 수 있습니다 (토큰 값이 아님).";
      return;
    }
    this.dynSkillPicks.clear();
    this.dynRefPicks = [];
    const token = this.serviceTokenValue();
    this.listing = await service.list(
      { url, project: this.serviceProject.trim(), token: token?.expose() },
      this.fetchService,
    );
    const st = this.listing.status;
    this.message =
      st.kind === "connected"
        ? `연결됨 (서비스 ${st.version}): 스킬 ${this.listing.skills.length}개, 참조 문서 ${this.listing.references.length}개`
        : statusText(st);
  }

  private recordedService(): HarnessConfig | undefined {
    return this.adding && this.loaded.ok ? this.loaded.value.config : undefined;
  }

  /** State of a listed item. Only "선택 가능" and the picked states can be toggled. */
  dynState(item: service.SkillItem | service.Item): string {
    const base = this.recordedService();
    if ("name" in item) {
      if (item.blocked) return "사용 불가";
      if (base?.dynamicSkills?.some((d) => d.address === item.address))
        return this.recordedState(item, "배치됨");
      const pick = this.dynSkillPicks.get(item.address);
      if (pick !== undefined) return pick ? "선택(Git 추적)" : "선택(Git 추적 안 함)";
      const name = item.name.toLowerCase();
      const taken = [
        ...this.harnessSkillNames(),
        ...this.imports.map((i) => i.skillId),
        ...(base?.dynamicSkills ?? []).map((d) => d.id),
        ...(this.listing?.skills ?? [])
          .filter((x) => this.dynSkillPicks.has(x.address))
          .map((x) => x.name),
      ];
      if (taken.some((t) => t.toLowerCase() === name)) return "충돌";
      return "선택 가능";
    }
    if (base?.dynamicReferences?.some((d) => d.address === item.address))
      return this.recordedState(item, "기록됨");
    return this.dynRefPicks.includes(item.address) ? "선택" : "선택 가능";
  }

  /**
   * Skills cycle: not picked → tracked → untracked → not picked. Recorded
   * items toggle removal; modified stubs are never removed.
   */
  private toggleDynamic(i: number) {
    const item = this.dynItems()[i];
    if (!item) return;
    const state = this.dynState(item);
    if (state === "제거 선택") {
      this.dynRemove.delete(item.address);
      return;
    }
    if (state.startsWith("배치됨") || state.startsWith("기록됨")) {
      this.dynRemove.add(item.address);
      return;
    }
    if ("name" in item) {
      if (state === "사용 불가") this.message = `\`${item.label}\`: ${item.blocked}.`;
      else if (state === "수정됨")
        this.message = `\`${item.name}\` 스텁이 배치 후 수정되어 제거하지 않습니다. 직접 정리하세요.`;
      else if (state === "충돌")
        this.message = `\`${item.name}\`은 다른 스킬과 이름이 같아 배치하지 않습니다.`;
      else if (state === "선택 가능") this.dynSkillPicks.set(item.address, true);
      else if (state === "선택(Git 추적)") this.dynSkillPicks.set(item.address, false);
      else this.dynSkillPicks.delete(item.address);
      return;
    }
    this.dynRefPicks =
      state === "선택"
        ? this.dynRefPicks.filter((a) => a !== item.address)
        : [...this.dynRefPicks, item.address];
  }

  /** Stubs to place in this apply. */
  private pickedStubs(): service.Stub[] {
    return (this.listing?.skills ?? [])
      .filter((x) => this.dynSkillPicks.has(x.address))
      .map((x) => ({ name: x.name, description: x.description, address: x.address }));
  }

  /** `[service]` and dynamic lists: the recorded ones, minus removals, plus this session's picks. */
  private withDynamic(c: HarnessConfig, base: HarnessConfig | undefined): HarnessConfig {
    const kept = <T extends { address: string }>(xs: T[] | undefined) =>
      (xs ?? []).filter((x) => !this.dynRemove.has(x.address));
    const skills = [
      ...kept(base?.dynamicSkills),
      ...this.pickedStubs().map((x) => ({
        id: x.name,
        address: x.address,
        track: this.dynSkillPicks.get(x.address) ?? true,
      })),
    ];
    const refs = [
      ...kept(base?.dynamicReferences),
      ...(this.listing?.references ?? [])
        .filter((x) => this.dynRefPicks.includes(x.address))
        .map((x) => ({ address: x.address, title: x.label })),
    ];
    // Written once the service was used: recorded, connected now, or picked from.
    const used =
      base?.service !== undefined ||
      this.listing?.status.kind === "connected" ||
      skills.length > 0 ||
      refs.length > 0;
    if (used && this.serviceUrl.trim() !== "") {
      c.service = {
        url: this.serviceUrl.trim().replace(/\/+$/, ""),
        project: this.serviceProject.trim().toLowerCase(),
        tokenEnv: this.serviceTokenEnv.trim(),
      };
    } else if (base?.service) {
      c.service = base.service;
    } else {
      delete c.service;
    }
    if (skills.length > 0) c.dynamicSkills = skills;
    else delete c.dynamicSkills;
    if (refs.length > 0) c.dynamicReferences = refs;
    else delete c.dynamicReferences;
    return c;
  }

  docEntries(): catalog.DocsEntry[] {
    return this.project.ok ? this.project.value.config.docs : [];
  }

  /** Catalog document state; only "available" ones can be picked. */
  docState(e: catalog.DocsEntry): "사용 불가" | "내려받음" | "선택됨" | "내려받기 가능" {
    const refs = attempt(() => this.config().paths.references);
    if (!refs.ok || !refs.value) return "사용 불가";
    const lock = this.loaded.ok ? (this.loaded.value.lock.docs ?? []) : [];
    if (lock.some((d) => d.id === e.id)) return "내려받음";
    return this.docPicks.includes(e.id) ? "선택됨" : "내려받기 가능";
  }

  private toggleDoc(i: number) {
    const e = this.docEntries()[i];
    if (!e) return;
    const state = this.docState(e);
    if (state === "사용 불가")
      this.message = "참조 문서 경로를 사용해야 문서를 내려받을 수 있습니다.";
    else if (state === "내려받음") this.message = `\`${e.id}\`은 이미 내려받았습니다.`;
    else
      this.docPicks =
        state === "선택됨" ? this.docPicks.filter((x) => x !== e.id) : [...this.docPicks, e.id];
  }

  /** Downloads picked documents; failures are reported and left out. */
  private async downloadDocs(): Promise<docs.Downloaded[]> {
    this.docNotes = [];
    const got: docs.Downloaded[] = [];
    for (const e of this.docEntries().filter((x) => this.docPicks.includes(x.id))) {
      try {
        const d = await docs.download(e, this.fetchDoc);
        got.push(d);
        if (d.warning) this.docNotes.push(`경고: ${d.warning}`);
      } catch (err) {
        this.docNotes.push(`문서 제외: ${(err as Error).message}`);
      }
    }
    return got;
  }

  private async openPreview() {
    const downloads = await this.downloadDocs();
    if (!this.loaded.ok) {
      this.prepared = { ok: false, error: this.loaded.error };
    } else {
      const loaded = this.loaded.value;
      this.prepared = await settle(
        (async () =>
          init.prepare(
            this.root,
            loaded,
            this.config(),
            this.imports,
            this.agentEntries(),
            this.hookEntries(),
            downloads,
            this.pickedStubs(),
          ))(),
      );
    }
    this.go("preview");
  }

  private apply() {
    const p = this.prepared;
    if (!p?.ok) {
      this.message = "계획에 오류가 있어 적용할 수 없습니다. Esc로 돌아가 수정하세요.";
      return;
    }
    if (conflicts(p.value.plan).length > 0) {
      this.message = "충돌을 해결한 뒤 다시 시도하세요. 아무것도 쓰지 않았습니다.";
      return;
    }
    if (!this.loaded.ok) return;
    const state = this.loaded.value.state;
    const result = attempt(() => init.applyPrepared(this.root, p.value, state));
    // The typed token is kept only after a successful apply.
    const applied = result.ok && result.value[0].failed === undefined;
    const typed = Secret.from(this.token);
    const stored = this.storedToken.ok ? this.storedToken.value : undefined;
    if (applied && typed && typed.expose() !== stored?.expose()) {
      this.tokenSaved = attempt(() => saveToken(this.root.path, typed));
    }
    const typedService = Secret.from(this.serviceToken);
    const storedService = this.storedServiceToken.ok ? this.storedServiceToken.value : undefined;
    if (applied && typedService && typedService.expose() !== storedService?.expose()) {
      this.serviceTokenSaved = attempt(() => saveToken(this.root.path, typedService, "service"));
    }
    this.result = result;
    this.go("done");
  }

  // ----------------------------------------------------------------- view

  /** Sidebar position; the catalog views belong to the skills step. */
  stepIndex(): number {
    const shown =
      this.step === "catalog" ||
      this.step === "install" ||
      this.step === "hooks" ||
      this.step === "dynamic"
        ? "skills"
        : this.step === "verify" || this.step === "agentInstall"
          ? "agents"
          : this.step;
    return Math.max(
      0,
      STEPS.findIndex(([s]) => s === shown),
    );
  }

  title(): string {
    const i = this.stepIndex();
    const base = `${i + 1}. ${STEPS[i]?.[1]}`;
    if (this.step === "catalog") return `${base} ─ 카탈로그`;
    if (this.step === "install") return `${base} ─ 공개 스킬 설치`;
    if (this.step === "agentInstall") return `${base} ─ 설치 확인`;
    if (this.step === "hooks") return `${base} ─ 훅 추가`;
    if (this.step === "dynamic") return `${base} ─ 동적 콘텐츠`;
    if (this.step === "verify") return "초기화된 프로젝트";
    if (this.step === "update") return "초기화된 프로젝트 ─ 스킬 갱신";
    return base;
  }

  /** Shown on every screen: the project root and the configuration source. */
  header(): string {
    const p = this.project;
    const source = !p.ok
      ? "구성 오류"
      : `${p.value.source === "project" ? catalog.PROJECT_FILE : "내장 default.json"}${
          p.value.config.catalogVersion ? ` (버전 ${p.value.config.catalogVersion})` : ""
        }`;
    return `${this.root.path} · 구성: ${source}`;
  }

  keys(): string {
    switch (this.step) {
      case "verify":
        return this.canAdd()
          ? "↑↓ 버튼 선택  PgUp PgDn 스크롤  Enter 실행  Esc·q 종료"
          : "↑↓ 스크롤  Enter·Esc·q 종료";
      case "hooks":
        return "↑↓ 이동  Space 선택  Enter·Esc 돌아가기";
      case "dynamic":
        return "↑↓ 이동  입력 칸·버튼에서 Enter 연결 시험  목록에서 Space·Enter 선택  Esc 돌아가기";
      case "agents":
        return "↑↓ 이동  Space 선택·배치 전환  Enter 버튼 실행·다음  Esc·q 종료";
      case "agentInstall":
        return "Enter 확인·실행  Esc 돌아가기  q 종료";
      case "preview":
        return "↑↓ PgUp PgDn 스크롤  Enter 적용  Esc 이전  q·Ctrl+C 취소";
      case "done":
        return "↑↓ 스크롤  Enter·q 종료";
      case "skills":
        return "↑↓ 이동  Space 선택  Enter 버튼 실행·다음  Esc 이전  Ctrl+C 취소";
      case "catalog":
        return this.rows() > 0
          ? "↑↓ 이동  Enter 스킬 설치 확인·문서 선택  Space 문서 선택  Esc 돌아가기"
          : "PgUp PgDn 스크롤  Enter·Esc 돌아가기  q 종료";
      case "install":
      case "update":
        return "Enter 확인·실행  Esc 돌아가기  q 종료";
      default:
        return "↑↓ 이동  Space 선택  Enter 다음  Esc 이전  Ctrl+C 취소";
    }
  }

  /** Body lines of the current step, message included. */
  lines(): Line[] {
    const v = {
      verify: () => this.verifyLines(),
      agents: () => this.agentLines(),
      agentInstall: () => this.agentInstallLines(),
      paths: () => this.pathsLines(),
      skills: () => this.skillLines(),
      preview: () => this.previewLines(),
      done: () => this.resultLines(),
      catalog: () => this.catalogLines(),
      install: () => this.installLines(),
      update: () => this.updateLines(),
      hooks: () => this.hookLines(),
      dynamic: () => this.dynamicLines(),
    }[this.step]();
    if (this.message) v.push(raw(""), { text: this.message, bold: true });
    return v;
  }

  private row(n: number, text: string): Line {
    return this.focus === n && this.rows() > 0
      ? { text: `▸ ${text}`, inverse: true }
      : raw(`  ${text}`);
  }

  private verifyLines(): Line[] {
    const v = [
      raw("현재 실행 디렉터리를 루트로 사용합니다. 상위 폴더를 찾거나 Git을 초기화하지 않습니다."),
      raw(""),
    ];
    if (!this.project.ok) {
      v.push(raw(`프로젝트 구성을 읽을 수 없습니다: ${this.project.error}`));
      v.push(raw("내장 default.json으로 대체하지 않습니다. 파일을 고친 뒤 다시 실행하세요."));
    }
    if (!this.loaded.ok) {
      v.push(raw(`기존 파일을 읽을 수 없습니다: ${this.loaded.error}`));
    }
    if (!this.project.ok || !this.loaded.ok) {
      v.push(raw("파일을 변경하지 않았습니다."));
      return v;
    }
    const { config: c, state, lock } = this.loaded.value;
    if (!c) return v;
    v.push(raw("이미 초기화된 프로젝트입니다. 요약과 무변경 검증을 보여 줍니다."));
    v.push(raw("경로·에이전트는 바꾸지 않습니다. 스킬·훅 추가와 지침 갱신만 할 수 있습니다."));
    v.push(raw(""));
    const shown = (p: RelPath | undefined) => (p ? `${p}/` : "사용 안 함");
    v.push(raw(`지시서: ${c.paths.instructions}/   임시 산출물: ${shown(c.paths.artifacts)}`));
    v.push(raw(`산출물(문서): ${shown(c.paths.docs)}   참조 문서: ${shown(c.paths.references)}`));
    v.push(raw(`백로그: ${c.backlog.enabled ? "사용" : "사용 안 함"}`));
    for (const a of c.agents) {
      const e = this.agentEntries().find((x) => x.id === a.id);
      v.push(
        raw(
          e
            ? `에이전트: ${agentTitle(e)} (${placementName(a.placement)})`
            : `에이전트: ${a.id} (알 수 없음: 구성에 없어 배치하지 않음)`,
        ),
      );
    }
    for (const s of lock.skills) {
      v.push(raw(`스킬: ${s.id} (소스 ${s.source}, 파일 ${s.files.length}개)`));
    }
    v.push(
      raw(
        state.lastSuccess
          ? `마지막 적용: ${state.lastSuccess.at}`
          : "로컬 적용 기록이 없습니다 (clone 직후일 수 있음).",
      ),
    );
    v.push(raw(""));
    const p = this.prepared;
    if (p?.ok) {
      const n = conflicts(p.value.plan).length;
      if (!hasWrites(p.value.plan) && n === 0) {
        v.push(raw("검증: 설정과 파일이 일치합니다. 변경할 항목이 없습니다."));
      } else {
        v.push(
          raw(`검증: 설정과 다른 항목이 있습니다 (충돌 ${n}개). 이 화면에서는 적용하지 않습니다.`),
        );
        v.push(...textLines(preview(p.value.plan)));
      }
    } else if (p) {
      v.push(raw(`검증 오류: ${p.error}`));
    }
    for (const h of c.hooks ?? []) {
      const e = this.hookEntries().find((x) => x.id === h.id);
      v.push(raw(`훅(참고): ${e ? display(e.title) : `${h.id} (알 수 없음)`}`));
    }
    if (c.service) {
      v.push(raw(`콘텐츠 서비스: ${c.service.url} (프로젝트 ${c.service.project})`));
    }
    for (const d of c.dynamicSkills ?? []) {
      v.push(raw(`동적 스킬: ${d.id}  ${d.address}${d.track ? "" : "  (Git 추적 안 함)"}`));
    }
    for (const d of c.dynamicReferences ?? []) {
      v.push(raw(`동적 참조 문서: ${d.title}  ${d.address}`));
    }
    const actions = this.verifyActions();
    if (actions.length > 0) v.push(raw(""), raw("작업:"));
    if (this.canAdd()) {
      v.push(raw("추가 작업은 기존 내용을 바꾸지 않고 더하기만 합니다(동적 콘텐츠 제거는 예외)."));
      v.push(this.row(0, "[스킬 추가] 로컬 폴더·위키·공개 스킬·동적 콘텐츠"));
      v.push(this.row(1, "[훅 추가] 참고 항목 기록과 안내"));
      if (this.guidanceStale()) {
        v.push(
          raw(""),
          raw("지침 블록이 현재 구성으로 만든 내용과 다릅니다. 블록 밖 사용자 글은 그대로 둡니다."),
        );
        v.push(this.row(2, "[지침 갱신] 관리 블록 다시 쓰기 (미리보기 후 적용)"));
      }
    }
    const u = actions.indexOf("update");
    if (u >= 0) {
      v.push(
        raw(""),
        this.row(u, "[스킬 갱신] skills CLI로 설치한 프로젝트 스킬 (npx skills update -p)"),
      );
    }
    return v;
  }

  private pathsLines(): Line[] {
    const f = this.focus;
    return [
      this.row(0, `지시서 (필수):     ${input(this.instructions, f === 0)}`),
      this.row(1, `임시 산출물:       ${optionalInput(this.artifacts, f === 1)}  Git 무시`),
      this.row(2, `산출물(문서):      ${optionalInput(this.docs, f === 2)}  Git 추적`),
      this.row(3, `참조 문서:         ${optionalInput(this.references, f === 3)}  Git 추적`),
      this.row(4, `백로그 agent.db: ${check(this.backlog)}`),
      raw(""),
      raw("선택 경로는 비우면 사용하지 않습니다(만들지 않고 .gitignore·지침에도 적지 않음)."),
      raw(
        "이름 형식은 강제하지 않습니다. TUI는 경로를 만들기만 하며, 기존 폴더를 옮기거나 지우지 않습니다.",
      ),
      raw("새로 만드는 추적 폴더에는 빈 .gitkeep을 둡니다."),
      raw(
        `지시서 폴더 바로 아래 *.md는 Git에서 제외합니다(README.md 제외). .completed/와 completed.log는 추적합니다.`,
      ),
      raw(""),
      raw("고정 경로:"),
      raw(`  ${skillsDir()}/  스킬 원본`),
      raw(
        `  ${this.instructions.replace(/\/+$/, "")}/agent.db·agent-db.sh·agent-db.ps1  백로그 (지시서 경로를 따름)`,
      ),
    ];
  }

  private agentLines(): Line[] {
    const v: Line[] = [];
    if (this.agents.length === 0) v.push(raw("구성에 에이전트가 없습니다."));
    this.agents.forEach((r, i) => {
      v.push(this.row(i * 2, `${check(r.selected)} ${agentTitle(r.entry)}  ${detectionText(r)}`));
      const target =
        r.placement === "copy"
          ? `복사 → ${r.entry.skillsDir}/<id>/`
          : "참조 (지침에서 .skills/ 안내)";
      v.push(this.row(i * 2 + 1, `    배치: ${target}   지침: ${r.entry.guidance}`));
    });
    const n = this.agents.length * 2;
    v.push(this.row(n, "[설치] 선택했지만 감지되지 않은 에이전트 설치"));
    v.push(this.row(n + 1, "[다시 감지]"));
    v.push(raw(""));
    for (const [m, why] of methods("")) {
      if (m === "symlink" && why) v.push(raw(`심볼릭 링크 배치: 선택 불가 (${why})`));
    }
    v.push(raw("선택한 에이전트 중 하나 이상이 설치되어 있어야 다음 단계로 갑니다."));
    v.push(raw("에이전트는 지침 경로만으로 .skills/를 자동으로 찾지 않습니다."));
    return v;
  }

  private agentInstallLines(): Line[] {
    const targets = this.installTargets();
    if (targets.length === 0) {
      return [raw("설치할 에이전트가 없습니다. 감지되지 않은 에이전트를 선택하세요.")];
    }
    const v = [raw("실행할 명령 (셸 없이, 프로젝트 루트에서, 하나씩 차례로):"), raw("")];
    let ready = 0;
    for (const r of targets) {
      const req = installRequest(r.entry, this.pathValue);
      if ("program" in req) {
        ready++;
        v.push(raw(`${agentTitle(r.entry)}:  ${install.display(req)}`));
      } else {
        v.push(raw(`${agentTitle(r.entry)}:  사용 불가 (${req.unavailable})`));
      }
      if (r.installed?.ok) {
        v.push(raw(`    지난 결과: ${exitText(r.installed.value)}`));
      } else if (r.installed) {
        v.push(raw(`    지난 결과: 실행하지 못함 (${r.installed.error})`));
      }
    }
    v.push(raw(""));
    v.push(
      raw(
        "npm 전역 설치입니다. npm prefix에 쓸 권한이 없으면 EACCES로 실패하며, sudo나 권한 상승은 쓰지 않습니다.",
      ),
    );
    v.push(
      raw(
        "Claude Code는 Node.js 22 이상이 필요합니다. 셸 설치 스크립트(curl | bash 등)는 지원하지 않습니다.",
      ),
    );
    if (ready > 0) {
      v.push(raw(""));
      v.push(raw("Enter를 누르면 TUI 화면을 잠시 닫고 터미널을 설치 명령에 넘깁니다."));
      v.push(raw("끝나면 Enter로 돌아오고, 종료 코드를 보여 준 뒤 다시 감지합니다."));
    }
    return v;
  }

  private skillLines(): Line[] {
    const f = this.focus;
    const kind = this.wiki ? "위키 게이트웨이 (md.zerotymer.net)" : "로컬 폴더 (프로젝트 안)";
    const location = this.wiki
      ? `토큰 환경변수 이름(선택): ${input(this.tokenEnv, f === SK_LOCATION)}`
      : this.localLocked
        ? `로컬 폴더: ${this.localLocked}  (고정됨)`
        : `로컬 폴더: ${input(this.localDir, f === SK_LOCATION)}`;
    let token = "게이트웨이 토큰: 해당 없음";
    if (this.wiki) {
      // The value itself is never drawn.
      const state =
        this.token.trim() !== ""
          ? "입력됨 (표시하지 않음, 적용 후 .harness/local.toml에 저장)"
          : !this.storedToken.ok
            ? "저장된 토큰을 읽지 못함"
            : this.storedToken.value
              ? "저장된 토큰 사용"
              : "없음 (토큰 없이 진행)";
      token = `게이트웨이 토큰(선택): ${state}${f === SK_TOKEN ? "▏" : ""}`;
    }
    const pageType = this.wiki
      ? `경로 접두어(type): ${input(this.pageType, f === SK_TYPE)}`
      : "경로 접두어(type): 해당 없음";
    const reference = this.wiki ? "페이지 UUID" : "스킬 폴더 이름";
    const v = [
      this.row(SK_KIND, `소스: ${kind}`),
      this.row(SK_LOCATION, location),
      this.row(SK_TOKEN, token),
      this.row(SK_TYPE, pageType),
      this.row(SK_REF, `${reference}: ${input(this.reference, f === SK_REF)}`),
      this.row(SK_FETCH, "[조회] 내용 가져오기 (네트워크는 이때만 사용)"),
      this.row(SK_NAME, `스킬 이름(.skills/<이름>): ${input(this.skillName, f === SK_NAME)}`),
      this.row(SK_PARTIAL, `${check(this.acceptPartial)} 한 언어만 있어도 부분 가져오기 수락`),
      this.row(SK_ADD, "[추가] 선택 목록에 넣기"),
      this.row(SK_LIST, this.wiki ? "[목록 불러오기] 로컬 폴더만" : "[목록 불러오기]"),
      this.row(
        SK_CATALOGS,
        `[카탈로그 보기] 공개 스킬 설치·문서 내려받기 (문서 ${this.docPicks.length}개 선택)`,
      ),
      this.row(SK_HOOKS, `[훅 추가] 참고 항목 선택 (${this.hooks.length}개 선택)`),
      this.row(
        SK_DYNAMIC,
        `[동적 콘텐츠] 콘텐츠 서비스 스킬·참조 문서 (스킬 ${this.dynSkillPicks.size}개·문서 ${this.dynRefPicks.length}개 선택${this.dynRemove.size > 0 ? `, ${this.dynRemove.size}개 제거` : ""})`,
      ),
    ];
    if (this.wiki && !this.storedToken.ok) {
      v.push(raw(`  토큰 파일 오류: ${this.storedToken.error}`));
    }
    this.catalog.forEach((e, i) => {
      v.push(this.row(SK_FIXED_ROWS + i, `  ${e.title}  ${e.reference}`));
    });
    const p = this.fetched;
    if (p) {
      v.push(raw(""), raw(`조회 결과: ${p.title ?? ""}`));
      for (const file of p.files) v.push(raw(`  ${file.path} (${file.bytes.length} bytes)`));
      if (p.missingLocales.length > 0) {
        v.push(raw(`  빠진 언어: ${p.missingLocales.join(", ")} (번역을 만들지 않습니다)`));
      }
      v.push(...p.warnings.map((w) => raw(`  경고: ${w}`)));
    }
    v.push(raw(""));
    if (this.imports.length === 0) {
      v.push(raw("선택한 스킬: 없음 (스킬 없이 진행할 수 있습니다)"));
    } else {
      v.push(raw("선택한 스킬:"));
      for (const i of this.imports) v.push(raw(`  ${i.skillId} ← ${i.sourceId} ${i.reference}`));
    }
    v.push(raw("버튼 밖에서 Enter를 누르면 미리보기로 이동합니다."));
    return v;
  }

  private previewLines(): Line[] {
    const p = this.prepared;
    if (!p) return [];
    if (!p.ok) return [raw(`계획 오류: ${p.error}`)];
    const n = conflicts(p.value.plan).length;
    return [
      raw(
        n === 0
          ? "아래 변경을 적용합니다. Enter를 눌러야만 파일을 씁니다."
          : `충돌 ${n}개: 해결 전에는 적용할 수 없습니다.`,
      ),
      raw(""),
      ...textLines(preview(p.value.plan)),
      ...p.value.warnings.map((w) => raw(`경고: ${w}`)),
      ...this.docNotes.map(raw),
      raw(""),
      ...gitLines(p.value.git),
    ];
  }

  private resultLines(): Line[] {
    const v: Line[] = [];
    const r = this.result;
    if (r?.ok) {
      const [report, hidden] = r.value;
      if (report.failed !== undefined) {
        v.push(raw(`적용 실패: ${report.failed}`), raw("성공 상태를 기록하지 않았습니다."));
        v.push(...report.restored.map((p) => raw(`복구: ${p}`)));
        v.push(...report.residual.map((p) => raw(`복구 못 함: ${p}`)));
      } else {
        v.push(raw("적용을 완료했습니다."));
        for (const [label, list] of [
          ["생성", report.created],
          ["갱신", report.updated],
          ["삭제", report.deleted],
          ["변경 없음", report.unchanged],
          ["보존", report.preserved],
        ] as const) {
          v.push(...list.map((p) => raw(`${label}: ${p}`)));
        }
        if (report.applyId) v.push(raw(`백업 위치: .harness/backups/${report.applyId}/`));
        if (hidden.kind === "failed") {
          v.push(raw(`산출물 폴더 숨김 속성 적용 실패: ${hidden.message}`));
        }
      }
    } else if (r) {
      v.push(raw(`적용하지 않았습니다: ${r.error}`));
    }
    const t = this.tokenSaved;
    if (t?.ok) v.push(raw(`게이트웨이 토큰을 ${LOCAL_FILE}에 저장했습니다 (Git 무시 경로).`));
    else if (t) v.push(raw(`게이트웨이 토큰 저장 실패: ${t.error}`));
    const st = this.serviceTokenSaved;
    if (st?.ok) v.push(raw(`서비스 토큰을 ${LOCAL_FILE}에 저장했습니다 (Git 무시 경로).`));
    else if (st) v.push(raw(`서비스 토큰 저장 실패: ${st.error}`));
    v.push(raw(""), raw("Git 커밋·푸시는 하지 않았습니다."));
    return v;
  }

  private dynamicLines(): Line[] {
    const f = this.focus;
    const name = this.serviceTokenEnv.trim();
    const fromEnv = isEnvName(name) && Secret.from(this.env[name] ?? "") !== undefined;
    // The token value is never drawn.
    const token = fromEnv
      ? `환경변수 ${name} 사용`
      : this.serviceToken.trim() !== ""
        ? "입력됨 (표시하지 않음, 적용 후 .harness/local.toml에 저장)"
        : !this.storedServiceToken.ok
          ? "저장된 토큰을 읽지 못함"
          : this.storedServiceToken.value
            ? "저장된 토큰 사용"
            : "없음";
    const v = [
      this.row(0, `서비스 URL: ${input(this.serviceUrl, f === 0)}`),
      this.row(1, `프로젝트 UUID: ${input(this.serviceProject, f === 1)}`),
      this.row(2, `토큰 환경변수 이름: ${input(this.serviceTokenEnv, f === 2)}`),
      this.row(DY_TOKEN, `토큰: ${token}${f === DY_TOKEN ? "▏" : ""}`),
      this.row(DY_LIST, "[연결 시험·목록 불러오기] (네트워크는 이때만 사용)"),
    ];
    if (!this.storedServiceToken.ok)
      v.push(raw(`  토큰 파일 오류: ${this.storedServiceToken.error}`));
    const l = this.listing;
    if (l) v.push(raw(""), { text: `상태: ${statusText(l.status)}`, bold: true });
    const skills = this.dynSkills();
    const refs = this.dynRefs();
    if (skills.length > 0) v.push(raw(""), { text: "동적 스킬 (스텁만 배치)", bold: true });
    skills.forEach((x, i) => {
      v.push(
        this.row(DY_FIXED_ROWS + i, `[${this.dynState(x)}] ${x.name || x.label}  ${x.address}`),
      );
      if (x.description) v.push(raw(`      ${x.description}`));
      if (x.blocked) v.push(raw(`      ${x.blocked}`));
    });
    if (refs.length > 0) {
      v.push(raw(""), { text: "동적 참조 문서 (지침에 주소만 기록)", bold: true });
    }
    refs.forEach((x, i) => {
      const at = DY_FIXED_ROWS + skills.length + i;
      v.push(this.row(at, `[${this.dynState(x)}] ${x.label}  ${x.address}`));
    });
    v.push(raw(""));
    v.push(
      raw("본문은 저장하지 않습니다. 에이전트가 쓸 때마다 서비스에서 최신 리비전을 읽습니다."),
    );
    v.push(raw("스킬은 Space로 선택(Git 추적) → 선택(Git 추적 안 함) → 해제 순서로 바뀝니다."));
    v.push(raw("목록을 다시 불러오면 이번 선택은 지워집니다. 이미 배치한 항목은 바꾸지 않습니다."));
    v.push(
      raw(
        "배치됨·기록됨 항목은 Space로 제거를 선택합니다(연결 없이도 가능). 수정된 스텁은 제거하지 않습니다.",
      ),
    );
    v.push(
      raw(
        "에이전트 MCP 설정 등록은 하지 않습니다. 필요하면 `<URL>/mcp`(Streamable HTTP, Bearer 토큰)를 에이전트 설정에 직접 등록하세요.",
      ),
    );
    return v;
  }

  private hookLines(): Line[] {
    const v = [
      raw(
        "훅은 참고 항목입니다. 고른 훅을 harness.toml과 지침에 기록할 뿐, 설치하거나 실행하지 않습니다.",
      ),
      raw("사용하는 훅은 에이전트 설정에 직접 추가하고 조정하세요."),
      raw(""),
    ];
    const entries = this.hookEntries();
    if (entries.length === 0) v.push(raw("구성에 훅이 없습니다."));
    entries.forEach((e, i) => {
      const summary = e.summary ? `  ${display(e.summary)}` : "";
      v.push(
        this.row(i, `${check(this.hooks.includes(e.id))} ${e.id}  ${display(e.title)}${summary}`),
      );
      if (e.url) v.push(raw(`      ${e.url}`));
    });
    for (const id of this.hooks.filter((h) => !entries.some((e) => e.id === h))) {
      v.push(raw(`  [x] ${id}  (알 수 없음: 구성에 없어 그대로 둡니다)`));
    }
    return v;
  }

  private catalogLines(): Line[] {
    const v = [
      raw("목록은 프로젝트 구성에서 읽습니다. 고른 문서는 미리보기 직전에 내려받습니다."),
      raw(""),
    ];
    if (!this.project.ok) {
      v.push({ text: `구성 오류: ${this.project.error}`, bold: true });
      return v;
    }
    const c = this.project.value.config;
    v.push({ text: `공개 스킬 ${c.skills.length}개`, bold: true });
    c.skills.forEach((e, i) => {
      const state =
        e.installer !== SKILLS_CLI
          ? "직접 설치"
          : !this.npx
            ? "사용 불가"
            : this.installConflict(e).kind === "with"
              ? "충돌"
              : "설치 가능";
      v.push(this.row(i, `[${state}] ${e.id}  ${display(e.title)}  ← ${e.installer} ${e.source}`));
      if (e.installer === SKILLS_CLI) v.push(raw(`      스킬: ${e.skill ?? "*"}`));
      else if (e.install) v.push(raw(`      직접 실행: ${e.install}`));
    });
    // Wiki skills are imported from the skills step and hooks are added with
    // [훅 추가]; documents are picked here and downloaded before the preview.
    v.push(raw(""), { text: `위키 스킬 ${c.wikiSkills.length}개 (목록만)`, bold: true });
    for (const e of c.wikiSkills) {
      const archived = e.status === "archived" ? "  (보관됨)" : "";
      v.push(raw(`  ${e.id}  ${display(e.title)}  (type ${e.pageType})${archived}`));
      v.push(raw(`      ${e.uuid}`));
    }
    v.push(raw(""), { text: `문서 ${c.docs.length}개 (참조 문서 경로에 저장)`, bold: true });
    c.docs.forEach((e, i) => {
      const at = c.skills.length + i;
      v.push(this.row(at, `[${this.docState(e)}] ${e.id}  ${display(e.title)}  → ${e.filename}`));
      v.push(raw(`      ${e.url}${e.sha256 ? "" : "  (sha256 없음: 검증하지 않음)"}`));
    });
    v.push(raw(""), { text: `훅 ${c.hooks.length}개 (참고용)`, bold: true });
    for (const e of c.hooks) {
      v.push(raw(`  ${e.id}  ${display(e.title)}${e.summary ? `  ${display(e.summary)}` : ""}`));
      if (e.url) v.push(raw(`      ${e.url}`));
    }
    return v;
  }

  private updateLines(): Line[] {
    const v = [
      raw(`${SKILLS_LOCK}가 있어 skills CLI로 설치한 프로젝트 스킬을 갱신합니다.`),
      raw(""),
      raw("실행할 명령 (셸 없이, 프로젝트 루트에서):"),
      raw(`  ${install.display({ program: this.npx ?? install.NPX, args: install.UPDATE_ARGS })}`),
      raw(""),
    ];
    if (!this.npx) {
      v.push(raw(`사용 불가: PATH에서 \`${install.NPX}\`를 찾을 수 없습니다.`));
    } else {
      v.push(raw("Enter를 누르면 TUI 화면을 잠시 닫고 터미널을 skills CLI에 넘깁니다."));
      v.push(raw("-p: 프로젝트 스킬만 갱신합니다. 사용자 전역 스킬은 건드리지 않습니다."));
      v.push(
        raw(
          "갱신 대상과 파일은 skills CLI와 skills-lock.json이 관리하며, 하네스는 소유하지 않습니다.",
        ),
      );
      v.push(raw("미리 보려면 터미널에서 `npx skills check`를 실행하세요(읽기 전용)."));
    }
    const r = this.installResult;
    if (r?.ok) v.push(raw(""), raw(`결과: ${exitText(r.value)}`));
    else if (r) v.push(raw(""), raw(`결과: 실행하지 못함 (${r.error})`));
    return v;
  }

  private installLines(): Line[] {
    const e = this.installEntry();
    if (!e) return [raw("선택한 항목이 없습니다.")];
    const v: Line[] = [{ text: `${e.id}  ${display(e.title)}`, bold: true }];
    v.push(raw(`출처: ${e.source}`));
    if (e.summary) v.push(raw(`설명: ${display(e.summary)}`));
    if (e.version) v.push(raw(`버전(표시용): ${e.version}`));
    v.push(raw(""));
    const args = install.args(e);
    if (!args) {
      v.push(raw(`설치 도구 \`${e.installer}\` 항목은 TUI가 실행하지 않습니다. 직접 실행하세요:`));
      v.push(raw(`  ${e.install ?? ""}`));
      return v;
    }
    v.push(raw("실행할 명령 (셸 없이, 프로젝트 루트에서):"));
    v.push(raw(`  ${install.display({ program: this.npx ?? install.NPX, args })}`));
    v.push(raw(""));
    let ready = true;
    if (!this.npx) {
      ready = false;
      v.push(raw(`사용 불가: PATH에서 \`${install.NPX}\`를 찾을 수 없습니다.`));
    }
    const c = this.installConflict(e);
    if (c.kind === "none") {
      v.push(raw("이름 충돌: 없음"));
    } else if (c.kind === "with") {
      ready = false;
      v.push(raw(`이름 충돌: 하네스 스킬 \`${c.name}\`과 같은 이름이라 설치하지 않습니다.`));
    } else {
      v.push(
        raw(
          "경고: 모든 스킬을 설치하므로 이름 충돌 검사를 할 수 없습니다 (사용 불가). 하네스 스킬과 이름이 겹치면 CLI가 덮어쓸 수 있습니다.",
        ),
      );
    }
    v.push(raw(""));
    if (ready) {
      v.push(raw("Enter를 누르면 TUI 화면을 잠시 닫고 터미널을 skills CLI에 넘깁니다."));
      v.push(raw("대상 에이전트, project·user 범위, 스킬 선택은 CLI가 직접 묻습니다."));
      v.push(raw("설치 위치와 파일은 skills CLI가 관리하며, 하네스는 소유하지 않습니다."));
    }
    const r = this.installResult;
    if (r?.ok) {
      v.push(raw(`결과: ${exitText(r.value)}`));
    } else if (r) {
      v.push(raw(`결과: 실행하지 못함 (${r.error})`));
    }
    return v;
  }
}

async function settle<T>(p: Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

const raw = (text: string): Line => ({ text });

function statusText(st: service.Status): string {
  switch (st.kind) {
    case "connected":
      return `연결됨 (서비스 ${st.version})`;
    case "auth-failed":
      return st.noToken
        ? `인증 실패: 토큰이 없습니다. 프로젝트 목록은 프로젝트 토큰이 있어야 읽을 수 있습니다 (서비스 ${st.version})`
        : `인증 실패: 토큰이 틀렸거나 만료됐거나, 프로젝트 UUID가 없습니다 (서비스는 둘을 구분하지 않음, 서비스 ${st.version})`;
    case "unreachable":
      return `연결 불가: ${st.detail}`;
    case "incompatible":
      return `호환되지 않는 버전: ${st.detail}`;
  }
}
const textLines = (s: string) =>
  s
    .split("\n")
    .filter((l) => l !== "")
    .map(raw);

function detectionText(r: AgentRow): string {
  const d = r.detection;
  if (!d) return "감지 중…";
  if (d.kind === "installed") return `설치됨${d.version ? ` (${d.version})` : ""}`;
  return `미설치 (${d.reason})`;
}

const exitText = (code: number | null) =>
  code === 0
    ? "성공 (종료 코드 0)"
    : code === null
      ? "실패 (신호로 종료됨)"
      : `실패 (종료 코드 ${code})`;

function gitLines(g: GitReport): Line[] {
  return [
    ...(g.unavailable ? [raw(`Git: ${g.unavailable}`)] : []),
    ...g.excludedShared.map((e) => raw(`Git 경고: 공유 경로가 제외됨 ${e}`)),
    ...g.trackedIgnored.map((e) => raw(`Git 경고: 이미 추적 중 ${e}`)),
    ...g.notes.map((e) => raw(`Git 안내: ${e}`)),
  ];
}

const check = (on: boolean) => (on ? "[x]" : "[ ]");
const optionalInput = (value: string, focused: boolean) =>
  value === "" && !focused ? "(사용 안 함)" : input(value, focused);
const input = (value: string, focused: boolean) => (focused ? `${value}▏` : value);
const placementName = (p: Placement) => (p === "copy" ? "복사" : "참조");
