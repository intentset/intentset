/**
 * `checkArchitecture`: the Traceable VSA check over one snapshot (VSA §2,
 * profile §2–§4). It is pure: the graph and registries come from core, the
 * repository arrives as a map of path to text, and nothing is read from disk,
 * executed or fetched (invariant 7), so the conformance harness can run it
 * over an in-memory tree.
 *
 * Order: configuration (`.intentset/architecture.yaml` in the tree, then the
 * caller's), claims and ownership, the import graph and its boundaries,
 * dependencies and cycles, then exceptions (VSA §9), then the baseline in
 * migration mode. What could not be checked is listed in `unresolved` and,
 * for imports, reported as a TS004 warning: never a pass (invariant 6).
 */
import {
  type Diagnostic,
  type Graph,
  type Level,
  type OwnershipEntry,
  type OwnershipReportSection,
  type Registries,
  sortDiagnostics,
} from "@intentset/core";
import { AREA_REVIEW_REQUIRED, checkAreas } from "./areas.ts";
import {
  applyBaseline,
  type BaselineEntry,
  type BaselineSubject,
  type Mode,
  staleEntryDiagnostics,
} from "./baseline.ts";
import { checkBoundaries, checkJsx, checkUnclassified } from "./boundaries.ts";
import { checkClaims } from "./claims.ts";
import type { ArchitectureConfig } from "./config.ts";
import { checkDependencies } from "./dependencies.ts";
import { applyExceptions, type ExceptionRecord, readExceptionRecord, readExceptions } from "./exceptions.ts";
import { type Finding, finding } from "./finding.ts";
import type { ImportEdge } from "./imports.ts";
import { NameIndex } from "./names.ts";
import { checkOwnership } from "./ownership.ts";
import { runs } from "./layers.ts";
import { compareStrings } from "./patterns.ts";
import { checkNextjs } from "./nextjs.ts";
import { loadConfig, PROFILE_PATH } from "./profile.ts";
import { buildModel } from "./regions.ts";

export interface CheckOptions {
  /** Laid over the profile and over `.intentset/architecture.yaml`. */
  config?: Partial<ArchitectureConfig>;
  /** Conformance level; VSA001 runs at L2 and above. Default L2. */
  level?: Level;
  /** Exception records handed in, in addition to architecture/exceptions/*.yaml in the tree. */
  exceptions?: readonly (ExceptionRecord | Record<string, unknown>)[];
  baseline?: readonly BaselineEntry[];
  /** The baseline file's repository-relative path, which a stale entry's VSA014 names. Default none. */
  baselinePath?: string;
  /** "migration" applies the baseline; "strict" ignores it. Default migration. */
  mode?: Mode;
  /** The date exceptions expire against, YYYY-MM-DD. Default today, UTC. */
  today?: string;
  /** Where registries.yaml lives, for diagnostics about resources. Default "registries.yaml". */
  registriesPath?: string;
}

export interface ArchitectureSummary {
  mode: Mode;
  level: Level;
  /** Active (non-retired) slices. */
  slices: number;
  /** Files, tests excluded, that some slice claims. */
  filesClaimed: number;
  /** In-scope code files under source and backend roots that no slice, region or resource owns. */
  filesUnclaimed: number;
  /** Code files outside the declared scope: counted, never reported one by one (Core §11). */
  outOfScope: number;
  /** Resolved file-to-file import edges from in-scope production files. */
  edges: number;
  /** Those that cross from one slice into another. */
  crossSliceEdges: number;
  /** Dependency cycles found (VSA005), excepted or not. */
  cycles: number;
  /** Diagnostics a current exception turned into warnings. */
  excepted: number;
  /** Diagnostics the baseline turned into warnings (migration mode only). */
  baselined: number;
  /** Baseline entries that matched nothing: each is a VSA014 error until the baseline is written without it. */
  baselineStale: number;
  /** What could not be checked: never a pass (invariant 6). */
  unresolved: string[];
  /** Rules this check cannot decide from source and leaves to review (VSA §2). */
  reviewRequired: string[];
}

export interface ArchitectureResult {
  diagnostics: Diagnostic[];
  summary: ArchitectureSummary;
  /** The resolved import graph, for reports and impact views. */
  edges: ImportEdge[];
  /**
   * What each diagnostic that came from a finding is about, keyed by the diagnostic objects in `diagnostics`: what
   * `writeBaseline` needs to write entries a later run matches (VSA §9).
   */
  subjects: ReadonlyMap<Diagnostic, BaselineSubject>;
  /**
   * Where every file falls, sorted by path: each production file's region and
   * owner, every test file with the slice its claims match, and nothing for a
   * file in the external region (root configuration, scripts, documents that
   * nothing claims). Out-of-scope files are attributed too: scope decides what
   * is reported, not who owns what.
   */
  ownership: OwnershipEntry[];
}

/** VSA §2: the rules that are review assertions, snapshot diffs or contract diffs rather than structure. */
export const REVIEW_REQUIRED = [
  "VSA007 business behavior is not owned by shared, infrastructure or composition: an architecture review assertion",
  "VSA008 verification definitions cover negative and authorization cases: core links plus review",
  "VSA010 backend access passes through the seam: imports are checked, dynamic network access is not",
  "VSA011 public contract changes carry a compatibility assessment: needs a contract diff and review record",
  "VSA012 deleting or splitting a slice dispositions what it owned: needs a diff between two snapshots",
  "TS005 runtime resolver and type-checker agree on aliases: bundler configuration is not read",
];

/** The review assertions every language has: `REVIEW_REQUIRED` without those a reader owns. */
const PORTABLE_REVIEW_REQUIRED = REVIEW_REQUIRED.filter((line) => line.startsWith("VSA"));

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

export function checkArchitecture(
  graph: Graph,
  registries: Registries,
  tree: { files: ReadonlyMap<string, string> },
  options: CheckOptions = {},
): ArchitectureResult {
  const level = options.level ?? "L2";
  const mode = options.mode ?? "migration";
  const registriesPath = options.registriesPath ?? "registries.yaml";
  const loaded = loadConfig(tree.files, options.config);
  if (loaded.profileFailed) return profileRefused(loaded.diagnostics, level, mode);
  const configDiagnostics: Diagnostic[] = loaded.diagnostics;
  const config = loaded.config;
  const model = buildModel(graph, registries, tree.files, config, loaded.reader);
  const unresolved: string[] = [];

  for (const slice of model.slices) {
    for (const i of slice.invalidClaims) {
      unresolved.push(
        `${slice.path}: claim ${i} of ${slice.id} (${slice.meta.claims[i].path}) is not a valid pattern and was not resolved`,
      );
    }
  }

  const reader = model.reader;
  const reading = reader.read(model.files, config);
  const imports = reading.graph();
  const findings: Finding[] = [];
  for (const item of imports.unresolved) {
    if (!model.inScope(item.path)) continue;
    const where = item.line === null ? item.path : `${item.path}:${item.line}`;
    unresolved.push(`${where}: ${item.message}`);
    findings.push(
      finding({
        code: item.code ?? reader.unresolved.code,
        severity: "warning",
        artifact: model.regionOf(item.path).kind === "slice" ? (model.regionOf(item.path).owner ?? null) : null,
        path: item.path,
        ...(item.line !== null ? { location: { line: item.line } } : {}),
        message:
          item.code === undefined
            ? `${item.message.charAt(0).toUpperCase()}${item.message.slice(1)}; the reference was left out of boundary analysis.`
            : `${item.message.charAt(0).toUpperCase()}${item.message.slice(1)}.`,
        remediation: item.remediation ?? reader.unresolved.remediation,
      }),
    );
  }
  for (const note of reading.notes()) unresolved.push(`${note.path}: ${note.message}`);

  findings.push(...checkClaims(model, graph, registriesPath));
  findings.push(...checkOwnership(model, graph, level));
  const boundaries = checkBoundaries(model, imports.edges, reading, new NameIndex(imports.edges, imports.exports));
  findings.push(...boundaries.findings);
  unresolved.push(...boundaries.untraced);
  findings.push(...checkJsx(model, imports.jsx));
  findings.push(...checkUnclassified(model));
  const areaCheck = runs(config, "amplify") ? checkAreas(model, imports.edges) : { findings: [], unresolved: [] };
  findings.push(...areaCheck.findings);
  unresolved.push(...areaCheck.unresolved);
  if (runs(config, "nextjs")) {
    const next = checkNextjs(model, imports);
    findings.push(...next.findings);
    unresolved.push(...next.unresolved);
  }
  const dependencies = checkDependencies(model, graph, boundaries.sliceEdges);
  findings.push(...dependencies.findings);

  // Exceptions: the tree's records and any handed in.
  const fromTree = readExceptions(model.files);
  const records = [...fromTree.records];
  const recordProblems = [...fromTree.findings];
  for (const raw of options.exceptions ?? []) {
    const { source, ...fields } = raw as Record<string, unknown>;
    const read = readExceptionRecord(fields, typeof source === "string" ? source : null);
    recordProblems.push(...read.findings);
    if (read.record !== null) records.push(read.record);
  }
  const excepted = applyExceptions(findings, records, options.today ?? today());

  let diagnostics: Diagnostic[] = [
    ...configDiagnostics,
    ...excepted.findings.map((item) => item.diagnostic),
    ...recordProblems.map((item) => item.diagnostic),
    ...excepted.recordFindings.map((item) => item.diagnostic),
  ];
  const about = new Map<Diagnostic, BaselineSubject>();
  for (const item of [...excepted.findings, ...recordProblems, ...excepted.recordFindings]) {
    about.set(item.diagnostic, { edges: item.edges, ...(item.taken !== undefined ? { taken: item.taken } : {}) });
  }
  const baseline = applyBaseline(diagnostics, options.baseline ?? [], mode, (diagnostic) => about.get(diagnostic));
  // applyBaseline maps one for one, so the subjects follow the diagnostics it returns.
  const subjects = new Map<Diagnostic, BaselineSubject>();
  baseline.diagnostics.forEach((diagnostic, i) => {
    const subject = about.get(diagnostics[i]);
    if (subject !== undefined) subjects.set(diagnostic, subject);
  });
  const stale = staleEntryDiagnostics(baseline.stale, options.baseline ?? [], options.baselinePath ?? null);
  diagnostics = sortDiagnostics([...baseline.diagnostics, ...stale]);

  const owned = (path: string) => {
    const kind = model.regionOf(path).kind;
    return kind !== "backend" && kind !== "unowned";
  };
  const summary: ArchitectureSummary = {
    mode,
    level,
    slices: model.slices.length,
    filesClaimed: model.production.filter((path) => (model.claimOwners.get(path) ?? []).length > 0).length,
    filesUnclaimed: model.production.filter((path) => reader.isSource(path) && model.inScope(path) && !owned(path))
      .length,
    outOfScope: [...model.files.keys()].filter((path) => reader.isSource(path) && !model.inScope(path)).length,
    edges: boundaries.fileEdges,
    crossSliceEdges: boundaries.crossSliceEdges,
    cycles: dependencies.cycles,
    excepted: excepted.excepted,
    baselined: baseline.baselined,
    baselineStale: baseline.stale.length,
    unresolved: [...new Set(unresolved)].sort(compareStrings),
    reviewRequired: [
      ...PORTABLE_REVIEW_REQUIRED,
      ...reader.reviewRequired,
      ...(config.areas.length > 0 ? AREA_REVIEW_REQUIRED : []),
    ],
  };
  const ownership: OwnershipEntry[] = [];
  for (const path of model.files.keys()) {
    if (model.isTest(path)) {
      ownership.push({ path, region: "test", owner: model.testOwner(path) });
      continue;
    }
    const region = model.regionOf(path);
    if (region.kind === "external") continue;
    ownership.push({ path, region: region.kind, owner: region.owner ?? null });
  }
  ownership.sort((a, b) => compareStrings(a.path, b.path));
  return { diagnostics, summary, edges: imports.edges, ownership, subjects };
}

/**
 * The result for a repository whose profile file has an error (profile contract §2): the file's errors and nothing
 * else. No other profile stands in for it, no file is read, and what was not checked is said, never passed.
 */
function profileRefused(errors: Diagnostic[], level: Level, mode: Mode): ArchitectureResult {
  return {
    diagnostics: sortDiagnostics(errors),
    summary: {
      mode,
      level,
      slices: 0,
      filesClaimed: 0,
      filesUnclaimed: 0,
      outOfScope: 0,
      edges: 0,
      crossSliceEdges: 0,
      cycles: 0,
      excepted: 0,
      baselined: 0,
      baselineStale: 0,
      unresolved: [
        errors.every((error) => error.path === null)
          ? "the language the check was given has no reader, so nothing was checked"
          : `${PROFILE_PATH}: the profile has ${errors.length === 1 ? "an error" : "errors"}, so nothing was checked`,
      ],
      reviewRequired: [...REVIEW_REQUIRED],
    },
    edges: [],
    ownership: [],
    subjects: new Map(),
  };
}

/**
 * `reports.ownership` for the export (spec/export.md §4.4): the check's file
 * attribution, stamped with the snapshot it was read at, so a consumer can
 * turn a file from a stack frame into a slice, its behaviors and its owner.
 */
export function ownershipReport(
  result: ArchitectureResult,
  snapshot: { commit: string | null; graphHash: string },
): OwnershipReportSection {
  return {
    commit: snapshot.commit,
    graphHash: snapshot.graphHash,
    files: result.ownership.map((entry) => ({ ...entry })),
    withheld: 0,
  };
}
