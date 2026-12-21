import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Diagnostic, EMPTY_REGISTRIES, type Graph, plainCarrier, validate } from "@intentset/core";
import {
  type ArchitectureConfig,
  applyBaseline,
  applyExceptions,
  type BaselineEntry,
  baselineKeys,
  buildImportGraph,
  buildModel,
  checkArchitecture,
  compareBaselines,
  covers,
  expandClaims,
  extractImports,
  fingerprint,
  matchAlias,
  matchPattern,
  parseBaseline,
  plainMessage,
  extractSchema,
  findCalls,
  MAX_AREAS,
  NameIndex,
  type Origin,
  type Reader,
  READERS,
  readArchitectureConfig,
  readExceptionRecord,
  resolveConfig,
  Resolver,
  seamPatterns,
  shortestCycle,
  staleEntryDiagnostics,
  stripJsonComments,
  stronglyConnected,
  typescriptReader,
  UI_FRAMEWORKS,
  validatePattern,
  writeBaseline,
  DEFAULT_ARCHITECTURE_CONFIG,
  inSeam,
  isPure,
  loadConfig,
  PROFILE_PATH,
  readProfile,
  REFERENCE_PROFILE,
  SHIPPED_PROFILES,
  shippedProfile,
  TYPESCRIPT_PROFILE,
  NEXTJS_PROFILE,
  PYTHON_PROFILE,
  pythonReader,
  pythonRoots,
  readToml,
  scanPython,
  tomlAt,
} from "../src/index.ts";
import { finding } from "../src/finding.ts";
import { SCANNER_PATHS, TypeScriptMissingError, typescriptVersion } from "../src/typescript.ts";

describe("patterns (VSA §3)", () => {
  test("validatePattern names each forbidden form", () => {
    assert.equal(validatePattern("src/features/**"), null);
    assert.equal(validatePattern("src/*.ts"), null);
    assert.equal(validatePattern("src/app/[id]/page.tsx"), null);
    assert.equal(validatePattern(""), "is empty");
    assert.equal(validatePattern("/src/x.ts"), "is absolute");
    assert.equal(validatePattern("src/../x"), "contains `..`");
    assert.equal(validatePattern("./src"), "contains a `.` segment");
    assert.equal(validatePattern("src/{a,b}"), "uses brace expansion");
    assert.equal(validatePattern("!src/x"), "uses negation");
    assert.equal(validatePattern("src\\x"), "uses a backslash; patterns are POSIX paths");
    assert.equal(validatePattern("src//x"), "has an empty segment");
    assert.equal(validatePattern("src/"), "has an empty segment");
    assert.match(validatePattern("src/**.ts") ?? "", /stands alone/);
    assert.match(validatePattern("src/***/x") ?? "", /stands alone/);
  });

  test("matchPattern: literal segments, * within one segment, ** across zero or more", () => {
    assert.ok(matchPattern("src/a.ts", "src/a.ts"));
    assert.ok(!matchPattern("src/a.ts", "src/b.ts"));
    assert.ok(matchPattern("src/*.ts", "src/a.ts"));
    assert.ok(!matchPattern("src/*.ts", "src/x/a.ts"), "* never crosses a slash");
    assert.ok(matchPattern("src/**", "src/a.ts"));
    assert.ok(matchPattern("src/**", "src/x/y/a.ts"));
    assert.ok(matchPattern("src/**/a.ts", "src/a.ts"), "** matches zero segments");
    assert.ok(matchPattern("src/**/a.ts", "src/x/y/a.ts"));
    assert.ok(matchPattern("**/ui/screens/**", "src/f/d/s/ui/screens/S.tsx"));
    assert.ok(!matchPattern("**/ui/screens/**", "src/f/d/s/ui/hooks/h.ts"));
    assert.ok(matchPattern("src/app/[id]/*.tsx", "src/app/[id]/page.tsx"), "brackets are literal");
    assert.ok(!matchPattern("src/app/[id]/*.tsx", "src/app/i/page.tsx"));
    assert.ok(!matchPattern("../x", "x"), "an invalid pattern matches nothing");
  });

  test("expandClaims resolves each claim, sorted, minus the ignore list", () => {
    const files = ["src/b.ts", "src/a.ts", "dist/a.js", "src/x/c.test.ts"];
    const out = expandClaims([{ path: "src/**" }, { path: "docs/**" }, { path: "**/*.js" }], files, [
      "dist/**",
      "**/*.test.ts",
    ]);
    assert.deepEqual(out, [["src/a.ts", "src/b.ts"], [], []]);
  });
});

describe("import extraction (profile TS004)", () => {
  const source = `import type { A } from "./a.js";
import d, { type B, c } from "../b";
import { type T1, type T2 } from "./t";
import * as ns from "ns-pkg";
import "./side";
import X = require("./req");
export * from "./star";
export * as nsx from "./starns";
export { a, b as bb } from "./named";
export type { Q } from "./q";
export { local };
const r = /import "x"/g; const t = \`a\${import("./dyn")}b\${ {a:1}.a }\`;
const z = import(name);
type Y = typeof import("./typed");
// import "./commented"
const s = "import './instring'";
class K { import(x) { return x; } }
const q = 4 / 2 / 1; const cjs = require("./cjs");
`;
  const { imports, problems } = extractImports("x.ts", source);
  const by = (specifier: string) => imports.find((i) => i.specifier === specifier);

  test("every declaration shape is found, and nothing inside strings, comments or regular expressions", () => {
    assert.deepEqual(
      imports.map((i) => i.specifier),
      [
        "./a.js",
        "../b",
        "./t",
        "ns-pkg",
        "./side",
        "./req",
        "./star",
        "./starns",
        "./named",
        "./q",
        "./dyn",
        "./typed",
        "./cjs",
      ],
    );
  });

  test("flags: type-only, dynamic, re-export, wildcard, line", () => {
    assert.equal(by("./a.js")?.typeOnly, true);
    assert.equal(by("../b")?.typeOnly, false, "a default binding makes the import a value import");
    assert.equal(by("./t")?.typeOnly, true, "every named specifier marked type");
    assert.equal(by("./q")?.typeOnly, true);
    assert.equal(by("./q")?.reexport, true);
    assert.equal(by("./star")?.wildcard, true);
    assert.equal(by("./starns")?.wildcard, true);
    assert.equal(by("./named")?.wildcard, false);
    assert.equal(by("./dyn")?.dynamic, true);
    assert.equal(by("./typed")?.typeOnly, true);
    assert.equal(by("./cjs")?.dynamic, true);
    assert.equal(by("./req")?.line, 6);
    assert.equal(by("./dyn")?.line, 12);
  });

  test("a computed dynamic specifier is a problem, a method named import is not", () => {
    assert.deepEqual(problems, [
      { line: 13, message: "a dynamic import has a computed specifier, so its target cannot be known" },
    ]);
  });

  test("import type from and import type, {} bind a default named type", () => {
    assert.equal(extractImports("x.ts", 'import type from "./t";').imports[0].typeOnly, false);
    assert.equal(extractImports("x.ts", 'import type, { a } from "./t";').imports[0].typeOnly, false);
  });

  test("JSX text with an apostrophe costs nothing in a .tsx file", () => {
    const tsx = `import { A } from "./a";\nexport const v = <p>Don't panic</p>;\nexport const w = import("./later");\n`;
    const out = extractImports("x.tsx", tsx);
    assert.deepEqual(
      out.imports.map((i) => i.specifier),
      ["./a", "./later"],
    );
    assert.deepEqual(out.problems, []);
  });

  test("an unterminated template literal is reported", () => {
    const out = extractImports("x.ts", 'import "./a";\nconst t = `never closed\n');
    assert.equal(out.imports.length, 1);
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0].message, /template literal/);
  });

  test("BEH-ARCH-LAYER-NAMES: each reference records the names it takes, and the file what it exports itself", () => {
    const names = (specifier: string) =>
      by(specifier)?.names.map((n) => `${n.name}>${n.as}${n.typeOnly ? ":type" : ""}`);
    assert.deepEqual(names("./a.js"), ["A>A:type"]);
    assert.deepEqual(names("../b"), ["default>d", "B>B:type", "c>c"]);
    assert.deepEqual(names("./t"), ["T1>T1:type", "T2>T2:type"]);
    assert.deepEqual(names("ns-pkg"), ["*>ns"], "a namespace import takes every name");
    assert.deepEqual(names("./side"), [], "a side-effect import takes none");
    assert.deepEqual(names("./req"), ["*>X"]);
    assert.deepEqual(names("./star"), ["*>*"], "export * passes every name on under its own");
    assert.deepEqual(names("./starns"), ["*>nsx"]);
    assert.deepEqual(names("./named"), ["a>a", "b>bb"]);
    assert.deepEqual(names("./q"), ["Q>Q:type"]);
    assert.deepEqual(names("./dyn"), ["*>"]);
    assert.deepEqual(names("./typed"), ["*>:type"]);
    assert.deepEqual(names("./cjs"), ["*>"]);

    const own = extractImports(
      "y.ts",
      [
        'import d from "./d";',
        "export { local, d as dee, type T };",
        "export default d;",
        "export const k = 1;",
        "export async function f() {}",
        "export function* g() {}",
        "export abstract class K {}",
        "export declare const dd: number;",
        "export type TT = string;",
        "export interface II {}",
        "export const enum E { A }",
      ].join("\n"),
    ).exports;
    assert.deepEqual(own.declared, ["k", "f", "g", "K", "dd", "TT", "II", "E"]);
    assert.deepEqual(
      own.bindings.map((n) => `${n.name}>${n.as}${n.typeOnly ? ":type" : ""}`),
      ["local>local", "d>dee", "T>T:type", "d>default"],
    );
    assert.equal(own.opaque, false);
    assert.deepEqual(extractImports("z.ts", "export default function () {}\n").exports.declared, ["default"]);
    assert.equal(extractImports("z.js", "module.exports = { a: 1 };\n").exports.opaque, true);
    assert.equal(extractImports("z.ts", "export = thing;\n").exports.opaque, true);
    assert.equal(extractImports("z.ts", "export const { a, b } = thing;\n").exports.opaque, true);
  });
});

test("BEH-ARCH-LAYER-PACKAGES: the extractor gives the line of a file's first JSX element, and none in a .ts file", () => {
  assert.equal(
    extractImports("a.tsx", "const n = 1;\nexport const A = () => (\n  <>\n    <b>{n}</b>\n  </>\n);\n").jsx,
    3,
  );
  assert.equal(extractImports("a.tsx", "export const f = <T,>(x: T) => x;\n").jsx, null, "type parameters are not JSX");
  assert.equal(extractImports("a.ts", "export const lt = 1 < 2;\n").jsx, null);
});

describe("BEH-ARCH-LAYER-NAMES: following a name to the file that defines it (VSA006)", () => {
  const files = new Map<string, string>([
    [
      "src/index.ts",
      'export { api } from "./client/api";\nexport * from "./barrel";\nexport * as all from "./barrel";\n',
    ],
    ["src/client/api.ts", "export const api = 1;\n"],
    ["src/barrel.ts", 'import { model } from "./model";\nexport { model };\nexport * from "./more";\n'],
    ["src/model.ts", "export interface model {}\n"],
    ["src/more.ts", 'export const more = 1;\nexport default 2;\nexport * from "some-pkg";\n'],
    ["src/loop-a.ts", 'export { x } from "./loop-b";\n'],
    ["src/loop-b.ts", 'export { x } from "./loop-a";\n'],
    ["src/cjs.js", "module.exports = {};\n"],
    ["src/through-cjs.ts", 'export * from "./cjs.js";\n'],
  ]);
  const resolver = new Resolver(files, resolveConfig());
  const graph = buildImportGraph(files, resolver);
  const index = new NameIndex(graph.edges, graph.exports);
  const where = (origin: Origin) =>
    origin.kind === "file"
      ? `${origin.file} via [${origin.through.join(", ")}]`
      : origin.kind === "package"
        ? `package ${origin.specifier}`
        : `untraced: ${origin.why}`;

  test("through export from, an exported import binding and export *, however deep", () => {
    assert.equal(where(index.trace("src/index.ts", "api")), "src/client/api.ts via [src/index.ts]");
    assert.equal(where(index.trace("src/index.ts", "model")), "src/model.ts via [src/index.ts, src/barrel.ts]");
    assert.equal(where(index.trace("src/index.ts", "more")), "src/more.ts via [src/index.ts, src/barrel.ts]");
    assert.equal(where(index.trace("src/more.ts", "more")), "src/more.ts via []", "a file that declares the name");
    assert.equal(where(index.trace("src/index.ts", "all")), "src/barrel.ts via [src/index.ts]");
  });

  test("export * never passes default on, and a name only a package can provide is the package's", () => {
    assert.equal(where(index.trace("src/barrel.ts", "default")), "src/barrel.ts via []");
    assert.equal(where(index.trace("src/index.ts", "elsewhere")), "package some-pkg");
  });

  test("a re-export cycle or an export this reader cannot name is untraced, never guessed", () => {
    assert.match(where(index.trace("src/loop-a.ts", "x")), /^untraced: its re-exports form a cycle/);
    assert.match(where(index.trace("src/through-cjs.ts", "y")), /^untraced: src\/cjs\.js exports names/);
  });

  test("a namespace import takes every name, each traced", () => {
    const edges = buildImportGraph(
      new Map([...files, ["src/use.ts", 'import * as everything from "./barrel";\n']]),
      resolver,
    ).edges.filter((edge) => edge.from === "src/use.ts");
    assert.deepEqual(
      index.definitions(edges[0]).map((d) => `${d.name}: ${where(d.origin)}`),
      ["model: src/model.ts via [src/barrel.ts]", "more: src/more.ts via [src/barrel.ts]"],
    );
  });
});

describe("resolution (profile TS002, TS004–TS006)", () => {
  const files = new Map<string, string>([
    [
      "tsconfig.json",
      '{\n  // comment\n  "compilerOptions": { "baseUrl": ".", "paths": { "@x/*": ["./src/x/*"], "@x/special/*": ["./src/special/*"], "@one": ["./src/one.ts"] }, },\n}\n',
    ],
    ["src/a.ts", ""],
    ["src/b.ts", ""],
    ["src/c.tsx", ""],
    ["src/dir/index.ts", ""],
    ["src/x/y.ts", ""],
    ["src/special/z.ts", ""],
    ["src/one.ts", ""],
    ["src/lib/util.ts", ""],
    ["apps/web/tsconfig.json", '{ "extends": "./base.json", "compilerOptions": { "jsx": "react-jsx" } }'],
    ["apps/web/base.json", '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }'],
    ["apps/web/src/main.ts", ""],
    ["apps/web/src/routes.ts", ""],
    [
      "packages/core/package.json",
      JSON.stringify({
        name: "@w/core",
        exports: { ".": { types: "./src/index.ts", default: "./dist/index.js" }, "./sub/*": "./src/sub/*.ts" },
      }),
    ],
    ["packages/core/src/index.ts", ""],
    ["packages/core/src/sub/thing.ts", ""],
    ["packages/legacy/package.json", JSON.stringify({ name: "legacy", main: "lib/main.js" })],
    ["packages/legacy/lib/main.ts", ""],
    [
      "packages/cond/package.json",
      JSON.stringify({ name: "cond", exports: { source: "./src/index.ts", default: "./dist/index.js" } }),
    ],
    ["packages/cond/src/index.ts", ""],
  ]);
  const resolver = new Resolver(files, { conditions: [] });
  const to = (from: string, specifier: string) => resolver.resolve(from, specifier);

  test("relative specifiers with extension probes, .js -> .ts and index files", () => {
    assert.equal(to("src/a.ts", "./b").to, "src/b.ts");
    assert.equal(to("src/a.ts", "./b.js").to, "src/b.ts");
    assert.equal(to("src/a.ts", "./c.js").to, "src/c.tsx");
    assert.equal(to("src/a.ts", "./c").to, "src/c.tsx");
    assert.equal(to("src/a.ts", "./dir").to, "src/dir/index.ts");
    assert.equal(to("src/dir/index.ts", ".").to, "src/dir/index.ts");
    assert.equal(to("src/a.ts", "./missing").problem, "names no file in the tree");
    assert.equal(to("src/a.ts", "../../x").problem, "climbs above the repository root");
  });

  test("paths: an exact key wins, then the longest wildcard prefix", () => {
    assert.deepEqual({ ...to("src/a.ts", "@one") }, { to: "src/one.ts", via: "alias", wildcard: false });
    assert.deepEqual({ ...to("src/a.ts", "@x/y") }, { to: "src/x/y.ts", via: "alias", wildcard: true });
    assert.equal(to("src/a.ts", "@x/special/z").to, "src/special/z.ts");
    assert.match(to("src/a.ts", "@x/nothing").problem ?? "", /matches the alias @x\/\* in tsconfig.json/);
    const catchAll = new Resolver(
      new Map([
        ["tsconfig.json", '{ "compilerOptions": { "paths": { "*": ["./types/*"] } } }'],
        ["src/a.ts", ""],
      ]),
      { conditions: [] },
    );
    assert.deepEqual(
      { ...catchAll.resolve("src/a.ts", "react") },
      { to: null, via: "package", wildcard: false },
      "a catch-all key falls back to packages",
    );
  });

  test("baseUrl resolves non-relative paths before packages", () => {
    assert.deepEqual({ ...to("src/a.ts", "src/lib/util") }, { to: "src/lib/util.ts", via: "baseUrl", wildcard: false });
  });

  test("the nearest tsconfig governs, with extends followed in the tree", () => {
    assert.equal(to("apps/web/src/main.ts", "@/routes").to, "apps/web/src/routes.ts");
    assert.equal(to("src/a.ts", "@/routes").problem !== undefined, true, "the root tsconfig has no @/* alias");
  });

  test("workspace packages resolve through exports, subpath patterns, main and conditions", () => {
    assert.deepEqual(
      { ...to("src/a.ts", "@w/core") },
      { to: "packages/core/src/index.ts", via: "workspace", wildcard: false },
    );
    assert.deepEqual(
      { ...to("src/a.ts", "@w/core/sub/thing") },
      { to: "packages/core/src/sub/thing.ts", via: "workspace", wildcard: true },
    );
    assert.match(to("src/a.ts", "@w/core/hidden").problem ?? "", /exports do not include/);
    assert.equal(to("src/a.ts", "legacy").to, "packages/legacy/lib/main.ts");
    assert.match(
      to("src/a.ts", "cond").problem ?? "",
      /whose entry is no file in the tree/,
      "dist is not in the tree and nothing is guessed",
    );
    assert.equal(
      new Resolver(files, { conditions: ["source"] }).resolve("src/a.ts", "cond").to,
      "packages/cond/src/index.ts",
    );
  });

  test("an external package is ignored; a specifier that is no package name is a problem", () => {
    assert.deepEqual({ ...to("src/a.ts", "aws-amplify/data") }, { to: null, via: "package", wildcard: false });
    assert.equal(to("src/a.ts", "node:fs").problem, undefined);
    assert.match(to("src/a.ts", "~/thing").problem ?? "", /not a package name/);
  });

  test("aliasFor finds the configured specifier for a file", () => {
    assert.equal(resolver.aliasFor("src/a.ts", "src/one.ts"), "@one");
    assert.equal(resolver.aliasFor("src/a.ts", "packages/core/src/index.ts"), "@w/core");
    assert.equal(resolver.aliasFor("src/a.ts", "src/b.ts"), null, "a baseUrl path is not an alias");
    assert.equal(resolver.aliasFor("src/a.ts", "src/x/y.ts"), "@x/y");
  });

  test("tsconfig helpers", () => {
    assert.equal(stripJsonComments('{ "a": "//x", /* c */ "b": [1,], }'), '{ "a": "//x",  "b": [1] }');
    assert.equal(matchAlias([{ key: "@a/*", targets: ["src/*"] }], "@a/b/c")?.candidates[0], "src/b/c");
    assert.equal(matchAlias([{ key: "@a/*", targets: ["src/*"] }], "@b/c"), null);
  });
});

describe("Tarjan (VSA005)", () => {
  test("components are found, sorted and deterministic", () => {
    const successors = new Map([
      ["A", ["B"]],
      ["B", ["C"]],
      ["C", ["A", "D"]],
      ["D", ["E"]],
      ["E", ["D"]],
      ["F", []],
    ]);
    const components = stronglyConnected(["F", "E", "D", "C", "B", "A"], successors);
    assert.deepEqual(components, [["A", "B", "C"], ["D", "E"], ["F"]]);
    assert.deepEqual(stronglyConnected(["A", "B", "C", "D", "E", "F"], successors), components);
  });

  test("shortestCycle closes a path through the start", () => {
    const successors = new Map([
      ["A", ["B", "C"]],
      ["B", ["C"]],
      ["C", ["A"]],
    ]);
    assert.deepEqual(shortestCycle("A", successors, new Set(["A", "B", "C"])), ["A", "C", "A"]);
  });
});

const RECORD = {
  id: "EXC-ONE",
  rule: "VSA003",
  paths: ["src/a.ts"],
  rationale: "Migrating.",
  owner: "team-a",
  approver: "team-b",
  created: "2026-01-01",
  expires: "2026-12-31",
  remediation: "ISSUE-1",
};

describe("BEH-ARCH-BASELINE: exceptions (VSA §9)", () => {
  const target = finding({
    code: "VSA003",
    artifact: "SLICE-A",
    path: "src/a.ts",
    location: { line: 3 },
    message: "SLICE-A imports a private file.",
    remediation: "Import the entrypoint.",
    edges: [{ from: "SLICE-A", to: "SLICE-B" }],
  });

  test("a complete record reads; a missing field, bad date or no paths is VSA013", () => {
    assert.ok(readExceptionRecord(RECORD, "x.yaml").record !== null);
    const { approver: _, ...noApprover } = RECORD;
    assert.deepEqual(
      readExceptionRecord(noApprover, "x.yaml").findings.map((f) => f.diagnostic.code),
      ["VSA013"],
    );
    assert.equal(readExceptionRecord({ ...RECORD, expires: "2026-02-30" }, null).record, null);
    assert.equal(readExceptionRecord({ ...RECORD, paths: [] }, null).record, null);
    assert.equal(readExceptionRecord({ ...RECORD, paths: ["../x"] }, null).record, null);
    assert.equal(
      readExceptionRecord({ ...RECORD, expires: "2025-01-01" }, null).record,
      null,
      "expires before created",
    );
  });

  test("covers matches rule and an exact path or edge", () => {
    const record = readExceptionRecord(RECORD, null).record!;
    assert.ok(covers(record, target));
    assert.ok(!covers({ ...record, rule: "VSA004" }, target));
    assert.ok(!covers({ ...record, paths: ["src/b.ts"] }, target));
    assert.ok(covers({ ...record, paths: [], edges: [{ from: "SLICE-A", to: "SLICE-B" }] }, target));
  });

  test("current: a warning naming the exception; expired: VSA013 and the error stays", () => {
    const record = readExceptionRecord(RECORD, "architecture/exceptions/one.yaml").record!;
    const current = applyExceptions([target], [record], "2026-06-01");
    assert.equal(current.excepted, 1);
    assert.equal(current.findings[0].diagnostic.severity, "warning");
    assert.equal(
      current.findings[0].diagnostic.message,
      "SLICE-A imports a private file (excepted by EXC-ONE until 2026-12-31).",
    );
    assert.deepEqual(current.recordFindings, []);

    const expired = applyExceptions([target], [record], "2027-01-01");
    assert.equal(expired.excepted, 0);
    assert.equal(expired.findings[0].diagnostic.severity, "error");
    assert.match(expired.findings[0].diagnostic.message, /exception EXC-ONE expired 2026-12-31/);
    assert.deepEqual(
      expired.recordFindings.map((f) => [f.diagnostic.code, f.diagnostic.severity]),
      [["VSA013", "error"]],
    );
  });

  test("an unused exception is a warning, a duplicate ID an error", () => {
    const record = readExceptionRecord({ ...RECORD, paths: ["src/z.ts"] }, "a.yaml").record!;
    const twice = { ...record, source: "b.yaml" };
    const out = applyExceptions([target], [record, twice], "2026-06-01");
    assert.deepEqual(out.recordFindings.map((f) => [f.diagnostic.code, f.diagnostic.severity]).sort(), [
      ["VSA013", "error"],
      ["VSA013", "warning"],
    ]);
  });
});

describe("BEH-ARCH-BASELINE: baseline (VSA §9)", () => {
  const error = (path: string, message: string): Diagnostic => ({
    code: "VSA003",
    severity: "error",
    origin: "architecture",
    artifact: "SLICE-A",
    path,
    location: { line: 4 },
    message,
    remediation: "Fix it.",
  });
  const known = error("src/a.ts", "SLICE-A imports a private file of SLICE-B.");
  const fresh = error("src/new.ts", "SLICE-A imports a private file of SLICE-B.");

  test("migration: known violations become baselined warnings, new ones stay errors", () => {
    const baseline = writeBaseline([known]);
    assert.deepEqual(Object.keys(baseline[0]), ["code", "path", "artifact", "message", "fingerprint"]);
    assert.equal(baseline[0].message, "SLICE-A imports a private file of SLICE-B.");
    const out = applyBaseline([known, fresh], baseline, "migration");
    assert.equal(out.baselined, 1);
    assert.equal(out.diagnostics[0].severity, "warning");
    assert.equal(out.diagnostics[0].message, "SLICE-A imports a private file of SLICE-B (baselined).");
    assert.equal(out.diagnostics[1].severity, "error");
    assert.deepEqual(out.stale, []);
  });

  test("strict mode ignores the baseline", () => {
    const out = applyBaseline([known], writeBaseline([known]), "strict");
    assert.equal(out.baselined, 0);
    assert.equal(out.diagnostics[0].severity, "error");
  });

  test("a moved line keeps its fingerprint; one entry absorbs one diagnostic; unmatched entries are stale", () => {
    assert.equal(fingerprint({ ...known, location: { line: 40 } }), fingerprint(known));
    const out = applyBaseline([known, known], writeBaseline([known]), "migration");
    assert.deepEqual(
      out.diagnostics.map((d) => d.severity),
      ["warning", "error"],
    );
    assert.equal(applyBaseline([], writeBaseline([known])).stale.length, 1);
  });

  test("notes are stripped before fingerprinting, and a baseline round-trips through JSON", () => {
    assert.equal(plainMessage("A thing (excepted by EXC-ONE until 2026-12-31) (baselined)."), "A thing.");
    const baseline = writeBaseline([known, fresh]);
    assert.deepEqual(parseBaseline(JSON.stringify(baseline)), baseline);
    assert.throws(() => parseBaseline("{}"), /JSON array/);
  });
});

describe("BEH-ARCH-BASELINE-STALE: a baseline only shrinks (VSA §9)", () => {
  const entry = (code: string, path: string, message: string, fingerprint = `${code}:${path}:${message}`) => ({
    code,
    path,
    artifact: "SLICE-A",
    message,
    fingerprint,
  });

  test("a stale entry is VSA014, pointing at its index, and writing the baseline again leaves it out", () => {
    const kept = entry("VSA006", "src/a/ui/h.ts", "src/a/ui/h.ts imports the client.");
    const gone = entry("VSA006", "src/a/ui/g.ts", "src/a/ui/g.ts imports the client.");
    const [stale] = staleEntryDiagnostics([gone], [kept, gone], ".intentset/baseline.json");
    assert.deepEqual(
      [stale.code, stale.severity, stale.artifact, stale.path, stale.field],
      ["VSA014", "error", "SLICE-A", ".intentset/baseline.json", "/1"],
    );
    assert.equal(
      stale.message,
      "A baseline entry matches no diagnostic, so the violation it held is gone and the entry would let it come back: VSA006 src/a/ui/g.ts: src/a/ui/g.ts imports the client.",
    );
    assert.deepEqual(writeBaseline([stale]), [], "VSA014 is never recorded");
    const old = { code: "VSA003", path: "src/x.ts", fingerprint: "0123456789abcdef0123" };
    assert.match(
      staleEntryDiagnostics([old], [old], null)[0].message,
      /: VSA003 src\/x\.ts \(fingerprint 0123456789abcdef\)\.$/,
    );
  });

  test("an entry's message is optional when read, and must be a string", () => {
    const old = '[{"code":"VSA003","path":"src/x.ts","fingerprint":"f"}]';
    assert.deepEqual(parseBaseline(old), [{ code: "VSA003", path: "src/x.ts", fingerprint: "f" }]);
    assert.throws(() => parseBaseline('[{"code":"VSA003","path":null,"message":1,"fingerprint":"f"}]'), /message\?/);
  });

  test("compareBaselines: entries match one for one; the rest are added or retired", () => {
    const a = entry("VSA006", "src/a.ts", "a.");
    const b = entry("VSA006", "src/b.ts", "b.");
    const c = entry("VSA003", "src/c.ts", "c.");
    const result = compareBaselines([a, b], [a, a, c]);
    assert.deepEqual(
      result.added.map((e) => e.path),
      ["src/c.ts", "src/a.ts"],
      "a second copy of a held entry is new; sorted by code, then path",
    );
    assert.deepEqual(
      result.removed.map((e) => e.path),
      ["src/b.ts"],
    );
    assert.deepEqual(compareBaselines(null, [a]).added, [a], "with no base copy every entry is new");
  });

  test("compareBaselines: an entry whose file was renamed moved, with or without a message", () => {
    const from = entry("VSA006", "src/old.ts", "src/old.ts imports src/client/api.ts.");
    const to = entry("VSA006", "src/new.ts", "src/new.ts imports src/client/api.ts.");
    const renames = new Map([["src/old.ts", "src/new.ts"]]);
    assert.deepEqual(compareBaselines([from], [to], renames), {
      added: [],
      removed: [],
      moved: [{ from, to }],
      replaced: [],
      rewritten: [],
    });
    const different = entry("VSA006", "src/new.ts", "src/new.ts imports src/client/other.ts.");
    assert.equal(compareBaselines([from], [different], renames).added.length, 1, "a different violation is not a move");
    const bare = (e: ReturnType<typeof entry>) => ({
      code: e.code,
      path: e.path,
      artifact: e.artifact,
      fingerprint: e.fingerprint,
    });
    assert.equal(compareBaselines([bare(from)], [bare(to)], renames).moved.length, 1);
    assert.equal(compareBaselines([from], [to]).added.length, 1, "no rename, no move");
  });

  test("compareBaselines: a cycle replaced by one among fewer slices, or the same with no more edges, is a shrink", () => {
    const cycle = (slices: string[], observed: number) =>
      entry(
        "VSA005",
        "product/a.md",
        `Slices ${slices.join(", ")} form a compile-time dependency cycle, ${[...slices, slices[0]].join(" -> ")}, from ${observed} observed import edges and 0 declared dependsOn edges.`,
      );
    const big = cycle(["SLICE-A", "SLICE-B", "SLICE-C"], 3);
    assert.equal(compareBaselines([big], [cycle(["SLICE-A", "SLICE-B"], 5)]).replaced.length, 1);
    assert.equal(compareBaselines([big], [cycle(["SLICE-A", "SLICE-B", "SLICE-C"], 2)]).replaced.length, 1);
    const grown = compareBaselines([big], [cycle(["SLICE-A", "SLICE-B", "SLICE-C"], 4)]);
    assert.deepEqual([grown.added.length, grown.removed.length, grown.replaced.length], [1, 1, 0]);
    assert.equal(compareBaselines([big], [cycle(["SLICE-A", "SLICE-D"], 1)]).added.length, 1);
  });
});

describe("BEH-ARCH-BASELINE-IDENTITY: an entry holds what a finding is about, one imported name at a time", () => {
  const diagnostic = (fields: Partial<Diagnostic>): Diagnostic => ({
    code: "VSA006",
    severity: "error",
    origin: "architecture",
    artifact: "SLICE-A",
    path: "src/a/ui/hook.ts",
    message: "src/a/ui/hook.ts imports the client.",
    remediation: "Fix it.",
    ...fields,
  });
  const taken = (names: string[]) => ({
    edges: [{ from: "src/a/ui/hook.ts", to: "src/a/client/api.ts" }],
    taken: { kind: "import", to: "src/a/client/api.ts", names },
  });

  test("a message that names unrelated state no longer moves a fingerprint (#20)", () => {
    const before = diagnostic({
      code: "AMP007",
      field: "/intentset/slice/domain",
      message: "…; the areas are platform.",
    });
    const after = { ...before, message: "…; the areas are delivery, platform." };
    assert.deepEqual(baselineKeys(after), baselineKeys(before));
    assert.notEqual(fingerprint(after), fingerprint(before), "the fingerprint before 0.9 did move");
    const noField = diagnostic({ code: "TS004", message: "A computed specifier." });
    assert.notDeepEqual(
      baselineKeys(noField),
      baselineKeys({ ...noField, message: "Another." }),
      "with no other identity the message is it",
    );
    assert.match(baselineKeys(before)[0].fingerprint, /^v2-[0-9a-f]{64}$/);
  });

  test("an import is one key per name: a type-only name is its own, and the order of names does not matter", () => {
    const d = diagnostic({});
    const keys = baselineKeys(d, taken(["submitOrder", "fetchOrder", "type Order"]));
    assert.deepEqual(
      keys.map((key) => key.name),
      ["fetchOrder", "submitOrder", "type Order"],
    );
    assert.deepEqual(baselineKeys(d, taken(["fetchOrder"]))[0], keys[0]);
    assert.notEqual(baselineKeys(d, taken(["Order"]))[0].fingerprint, keys[2].fingerprint);
    assert.deepEqual(
      baselineKeys(d, taken([])).map((key) => key.name),
      [null],
      "a side-effect import is one key",
    );
    const written = writeBaseline([d], () => taken(["fetchOrder", "submitOrder"]));
    assert.deepEqual(written.map((entry) => entry.name).sort(), ["fetchOrder", "submitOrder"]);
    assert.ok(written.every((entry) => entry.fingerprint.startsWith("v2-") && entry.message === d.message));
  });

  test("a baselined import that takes another name is an error naming it, and the name it held is not stale", () => {
    const d = diagnostic({});
    const baseline = writeBaseline([d], () => taken(["fetchOrder"]));
    const grown = applyBaseline([d], baseline, "migration", () => taken(["fetchOrder", "submitOrder"]));
    assert.equal(grown.diagnostics[0].severity, "error");
    assert.equal(
      grown.diagnostics[0].message,
      "src/a/ui/hook.ts imports the client (not in the baseline: submitOrder).",
    );
    assert.equal(plainMessage(grown.diagnostics[0].message), d.message);
    assert.deepEqual(grown.stale, []);
    const shrunk = applyBaseline(
      [d],
      writeBaseline([d], () => taken(["fetchOrder", "submitOrder"])),
      "migration",
      () => taken(["fetchOrder"]),
    );
    assert.equal(shrunk.diagnostics[0].severity, "warning");
    assert.deepEqual(
      shrunk.stale.map((entry) => entry.name),
      ["submitOrder"],
      "a dropped name retires its entry",
    );
  });

  test("an entry written before 0.9 still matches by its whole message", () => {
    const d = diagnostic({});
    const old = { code: d.code, path: d.path, artifact: "SLICE-A", fingerprint: fingerprint(d) };
    const out = applyBaseline([d], [old], "migration", () => taken(["fetchOrder", "submitOrder"]));
    assert.equal(out.diagnostics[0].severity, "warning");
    assert.deepEqual(out.stale, []);
  });

  test("compareBaselines reads an old entry written again as one entry per name as a rewrite, not growth", () => {
    const d = diagnostic({});
    const old = { code: d.code, path: d.path, artifact: "SLICE-A", fingerprint: fingerprint(d) };
    const now = writeBaseline([d], () => taken(["fetchOrder", "submitOrder"]));
    const result = compareBaselines([old], now);
    assert.deepEqual([result.added, result.removed], [[], []]);
    assert.deepEqual(result.rewritten, [{ from: old, to: now }]);
    const elsewhere = writeBaseline([diagnostic({ path: "src/a/ui/other.ts" })], () => taken(["x"]));
    assert.equal(compareBaselines([old], [...now, ...elsewhere]).added.length, 1, "another file's entry is growth");
  });

  test("checkArchitecture: the swap #88 measured is a new error and a stale entry, and a renamed area list is neither", () => {
    const layered = slice("SLICE-A", "src/a").replace(
      "layers: {}",
      "layers:\n      presentation: [src/a/ui/**]\n      external: [src/a/client/**]",
    );
    const graph = graphOf({ "SLICE-A.md": layered });
    const run = (hook: string, baseline?: BaselineEntry[]) =>
      checkArchitecture(
        graph,
        EMPTY_REGISTRIES,
        {
          files: new Map([
            ["src/a/index.ts", "export {};\n"],
            ["src/a/client/orders.ts", "export const fetchOrder = 1;\nexport const submitOrder = 2;\n"],
            ["src/a/client/payments.ts", "export const capture = 3;\n"],
            ["src/a/ui/hook.ts", hook],
          ]),
        },
        { today: "2026-10-02", ...(baseline ? { baseline, mode: "migration" as const } : {}) },
      );
    const first = run('import { fetchOrder } from "../client/orders";\n');
    const baseline = writeBaseline(first.diagnostics, (d) => first.subjects.get(d));
    assert.deepEqual(
      baseline.map((entry) => `${entry.code} ${entry.name}`),
      ["VSA006 fetchOrder"],
    );
    const more = run('import { fetchOrder, submitOrder } from "../client/orders";\n', baseline);
    assert.deepEqual(
      more.diagnostics.map((d) => `${d.severity} ${d.code}`),
      ["error VSA006"],
    );
    assert.match(more.diagnostics[0].message, /\(not in the baseline: submitOrder\)\.$/);
    const swapped = run('import { capture } from "../client/payments";\n', baseline);
    assert.deepEqual(swapped.diagnostics.map((d) => `${d.severity} ${d.code}`).sort(), [
      "error VSA006",
      "error VSA014",
    ]);
  });
});

describe("area schemas (profile §9)", () => {
  test("extractSchema reads top-level members by builder, by const and by shorthand, and every reference by name", () => {
    const text = `import { a } from "@aws-amplify/backend";
const Organization = a.model({ name: a.string() });
const schema = a.schema({
  Organization,
  "Quoted": a.enum(["x"]),
  Member: a.model({ organization: a.belongsTo("Organization", "organizationId"), tags: a.ref("Tag").array() }),
  lookup: a.query().returns(a.ref("LookupResult")).handler(a.handler.function(fn)),
  LookupResult: a.customType({ id: a.id() }),
  Later: someOtherValue,
  ...extra,
});
const notASchema = { Ignored: a.model({}) };
`;
    const read = extractSchema("data/resource.ts", text);
    assert.equal(read.found, true);
    assert.deepEqual(
      read.declarations.map((d) => [d.name, d.kind]),
      [
        ["Organization", "model"],
        ["Quoted", "enum"],
        ["Member", "model"],
        ["lookup", "query"],
        ["LookupResult", "customType"],
        ["Later", null],
      ],
    );
    assert.deepEqual(
      read.references.map((r) => `${r.via}:${r.target}`),
      ["belongsTo:Organization", "ref:Tag", "ref:LookupResult"],
    );
    assert.deepEqual(
      read.problems.map((p) => p.message),
      [
        "the kind of the schema member Later could not be read",
        "the schema spreads another object in, and its members were not read",
      ],
    );
    assert.equal(extractSchema("x.ts", "export const x = 1;\n").found, false);
  });

  test("findCalls finds generateClient calls, typed or not, and not its import, a method or its declaration", () => {
    const text = `import { generateClient } from "aws-amplify/data";
export function generateClient() {}
const a = generateClient<Schema>();
const b = generateClient();
const c = api.generateClient();
`;
    assert.deepEqual(findCalls("x.ts", text, "generateClient"), [3, 4]);
  });
});

describe("configuration", () => {
  test("readArchitectureConfig: known keys read, unknown keys and bad patterns are CFG001 with origin architecture", () => {
    const { config, diagnostics } = readArchitectureConfig(
      "routerFiles:\n- src/app/routes/Router.tsx\nscope:\n- ../outside\nrouters:\n- x\nlayerMatrix:\n  model: [model]\n",
      ".intentset/architecture.yaml",
    );
    assert.deepEqual(config, { routerFiles: ["src/app/routes/Router.tsx"], layerMatrix: { model: ["model"] } });
    assert.deepEqual(
      diagnostics.map((d) => [d.code, d.origin, d.field]),
      [
        ["CFG001", "architecture", "/routers"],
        ["CFG001", "architecture", "/scope/0"],
      ],
    );
  });

  test("BEH-ARCH-LAYER-PACKAGES: forbiddenPackages maps layers to package patterns and replaces the default whole", () => {
    const good = readArchitectureConfig('forbiddenPackages:\n  policy: [react/**, "@mui/**"]\n  external: []\n');
    assert.deepEqual(good.diagnostics, []);
    assert.deepEqual(good.config.forbiddenPackages, { policy: ["react/**", "@mui/**"], external: [] });
    assert.deepEqual(resolveConfig(good.config).forbiddenPackages, { policy: ["react/**", "@mui/**"], external: [] });
    assert.deepEqual(resolveConfig().forbiddenPackages, {
      policy: UI_FRAMEWORKS,
      model: UI_FRAMEWORKS,
      external: UI_FRAMEWORKS,
    });
    for (const bad of ["forbiddenPackages: [react]\n", "forbiddenPackages:\n  policy: [../react]\n"]) {
      const read = readArchitectureConfig(bad);
      assert.deepEqual(
        read.diagnostics.map((d) => [d.code, d.field]),
        [["CFG001", "/forbiddenPackages"]],
      );
      assert.equal(read.config.forbiddenPackages, undefined, "the key keeps its default");
    }
  });

  test("BEH-ARCH-LAYER-PACKAGES: a package pattern matches the specifier and its subpaths, not a longer name", () => {
    assert.ok(matchPattern("react/**", "react"));
    assert.ok(matchPattern("react/**", "react/jsx-runtime"));
    assert.ok(!matchPattern("react/**", "react-dom"));
    assert.ok(matchPattern("@mui/**", "@mui/material/styles"));
  });

  test("a parse failure is CFG001 with its line", () => {
    const { diagnostics } = readArchitectureConfig("a: 1\na: 2\n");
    assert.equal(diagnostics[0].code, "CFG001");
    assert.equal(diagnostics[0].location?.line, 2);
  });

  test("areas: read with their schema and patterns; a bad entry, a pattern schema or an eleventh area is CFG001", () => {
    const area = (name: string) =>
      `- name: ${name}\n  backend:\n  - amplify-${name}/amplify/**\n  schema: amplify-${name}/amplify/data/resource.ts\n`;
    const good = readArchitectureConfig(
      `areas:\n${area("platform")}  frontend:\n  - src/features/platform/**\n${area("content")}sharedBackend:\n- packages/shared/**\nschemaBridge: src/client.ts\n`,
    );
    assert.deepEqual(good.diagnostics, []);
    assert.deepEqual(good.config.areas, [
      {
        name: "platform",
        backend: ["amplify-platform/amplify/**"],
        schema: "amplify-platform/amplify/data/resource.ts",
        frontend: ["src/features/platform/**"],
      },
      {
        name: "content",
        backend: ["amplify-content/amplify/**"],
        schema: "amplify-content/amplify/data/resource.ts",
        frontend: [],
      },
    ]);
    assert.deepEqual(good.config.sharedBackend, ["packages/shared/**"]);
    assert.equal(good.config.schemaBridge, "src/client.ts");

    const messages = (text: string) => readArchitectureConfig(text).diagnostics.map((d) => `${d.field} ${d.message}`);
    const eleven = Array.from({ length: MAX_AREAS + 1 }, (_, i) => area(`a${i}`)).join("");
    assert.match(
      messages(`areas:\n${eleven}`)[0],
      /^\/areas areas names 11 areas, and an AppSync Merged API joins at most 10/,
    );
    assert.match(messages(`areas:\n${area("x")}${area("x")}`)[0], /name the area x twice/);
    assert.match(messages("areas:\n- name: Platform\n  backend: [a/**]\n  schema: a/r.ts\n")[0], /lowercase name/);
    assert.match(messages("areas:\n- name: p\n  backend: [a/**]\n  schema: a/**\n")[0], /schema must name one file/);
    assert.match(messages("areas:\n- name: p\n  backend: []\n  schema: a/r.ts\n")[0], /at least one backend pattern/);
    assert.match(
      messages("areas:\n- name: p\n  backend: [a/**]\n  schema: a/r.ts\n  stack: x\n")[0],
      /unknown key `stack`/,
    );
    assert.match(messages("schemaBridge: src/**\n")[0], /^\/schemaBridge schemaBridge must name one file/);
  });

  test("resolveConfig lays partial configurations over the defaults, later winning", () => {
    const config = resolveConfig({ routerFiles: ["a.tsx"] }, { routerFiles: ["b.tsx"], scope: ["src/**"] });
    assert.deepEqual(config.routerFiles, ["b.tsx"]);
    assert.deepEqual(config.scope, ["src/**"]);
    assert.deepEqual(config.backendRoots, ["amplify/**"]);
  });
});

// --- checkArchitecture over a small graph -------------------------------------------

function slice(id: string, root: string, extra = ""): string {
  return `---
markset: 0
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: ${id}
  type: slice
  title: ${id}
  status: draft
  owner: team-a
  visibility: internal
  audiences:
  - engineering
${extra}  slice:
    kind: technical
    rationale: Test fixture.
    domain: test
    entrypoints:
    - ${root}/index.ts
    layers: {}
    claims:
    - kind: source
      path: ${root}/**
    usesResources: []
---

# ${id}

## Responsibility

Test.

## Public contract

Test.

## Verification

Test.
`;
}

function graphOf(documents: Record<string, string>): Graph {
  return validate(
    Object.entries(documents).map(([path, text]) => plainCarrier(path, text)),
    EMPTY_REGISTRIES,
  ).graph;
}

describe("checkArchitecture: declared scope and modes", () => {
  const graph = graphOf({
    "SLICE-A.md": slice("SLICE-A", "packages/a/src"),
    "SLICE-B.md": slice("SLICE-B", "packages/b/src"),
  });
  const files = new Map<string, string>([
    ["packages/a/src/index.ts", 'export { b } from "../../b/src/internal";\n'],
    ["packages/b/src/index.ts", "export const b = 1;\n"],
    ["packages/b/src/internal.ts", "export const b = 2;\n"],
    ["legacy/src/old.ts", 'import { b } from "../../packages/b/src/internal";\nexport const old = b;\n'],
    ["amplify/functions/orphan/handler.ts", "export const handler = 1;\n"],
    ["amplify/functions/other/handler.ts", "export const handler = 2;\n"],
  ]);
  const config = { sourceRoots: ["packages/**", "legacy/**"], scope: ["packages/a/**", "amplify/functions/orphan/**"] };

  test("findings in scope are reported, out-of-scope files are counted only", () => {
    const { diagnostics, summary } = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files },
      { config, today: "2026-10-02" },
    );
    const seen = diagnostics.map((d) => `${d.code} ${d.path}`);
    assert.ok(seen.includes("AMP004 amplify/functions/orphan/handler.ts"));
    assert.ok(!seen.some((s) => s.includes("amplify/functions/other")), "AMP004 outside scope is not reported");
    assert.ok(!seen.some((s) => s.includes("legacy/src/old.ts")), "neither VSA009 nor its import from outside scope");
    assert.ok(
      seen.includes("VSA003 packages/a/src/index.ts"),
      "an in-scope edge into an out-of-scope slice file is checked",
    );
    assert.ok(seen.includes("VSA004 packages/a/src/index.ts"));
    assert.equal(summary.outOfScope, 4);
    assert.equal(summary.slices, 2);
  });

  test("an import from outside the scope past a slice's surface is a VSA003 warning and counts toward no edge", () => {
    const withInternal = new Map(files);
    withInternal.set("packages/a/src/internal.ts", "export const a = 1;\n");
    const leaking = new Map(withInternal);
    leaking.set(
      "legacy/src/new.ts",
      'import { a } from "../../packages/a/src/internal";\nimport { b } from "../../packages/a/src/index";\nexport const both = [a, b];\n',
    );
    const before = checkArchitecture(graph, EMPTY_REGISTRIES, { files: withInternal }, { config, today: "2026-10-02" });
    const after = checkArchitecture(graph, EMPTY_REGISTRIES, { files: leaking }, { config, today: "2026-10-02" });
    const leak = after.diagnostics.filter((d) => d.path === "legacy/src/new.ts");
    assert.deepEqual(
      leak.map((d) => `${d.severity} ${d.code} ${d.location?.line}`),
      ["warning VSA003 1"],
      "the private file is reported and the entrypoint is not",
    );
    assert.match(
      leak[0].message,
      /^legacy\/src\/new\.ts lies outside the declared scope and imports "\.\.\/\.\.\/packages\/a\/src\/internal", a private file of SLICE-A .*; its public contract surface is packages\/a\/src\/index\.ts\.$/,
    );
    assert.equal(after.summary.edges, before.summary.edges);
    assert.equal(after.summary.crossSliceEdges, before.summary.crossSliceEdges);
    assert.equal(after.summary.outOfScope, before.summary.outOfScope + 1, "the importer is counted as before");
    assert.equal(
      after.diagnostics.filter((d) => d.severity === "error").length,
      before.diagnostics.filter((d) => d.severity === "error").length,
    );
  });

  test("the same input gives the same bytes", () => {
    const one = checkArchitecture(graph, EMPTY_REGISTRIES, { files }, { config, today: "2026-10-02" });
    const two = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files: new Map([...files].reverse()) },
      { config, today: "2026-10-02" },
    );
    assert.equal(JSON.stringify(one.diagnostics), JSON.stringify(two.diagnostics));
    assert.equal(JSON.stringify(one.summary), JSON.stringify(two.summary));
  });

  test("migration applies a baseline and strict ignores it", () => {
    const first = checkArchitecture(graph, EMPTY_REGISTRIES, { files }, { config, today: "2026-10-02" });
    const baseline = writeBaseline(first.diagnostics, (d) => first.subjects.get(d));
    const migration = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files },
      { config, baseline, mode: "migration", today: "2026-10-02" },
    );
    assert.ok(!migration.diagnostics.some((d) => d.severity === "error"));
    assert.equal(migration.summary.baselined, baseline.length);
    const strict = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files },
      { config, baseline, mode: "strict", today: "2026-10-02" },
    );
    assert.equal(strict.summary.baselined, 0);
    assert.equal(strict.diagnostics.filter((d) => d.severity === "error").length, baseline.length);
  });

  test("exceptions handed in apply like those in the tree", () => {
    const exceptions = [{ ...RECORD, rule: "AMP004", paths: ["amplify/functions/orphan/**"], expires: "2999-01-01" }];
    const { diagnostics, summary } = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files },
      { config, exceptions, today: "2026-10-02" },
    );
    const amp = diagnostics.find((d) => d.code === "AMP004");
    assert.equal(amp?.severity, "warning");
    assert.match(amp?.message ?? "", /excepted by EXC-ONE until 2999-01-01/);
    assert.equal(summary.excepted, 1);
  });

  test("BEH-ARCH-CHECK: unresolved lists what could not be checked, with a TS004 warning beside it", () => {
    const withDynamic = new Map(files);
    withDynamic.set("packages/a/src/lazy.ts", "export const load = (name: string) => import(name);\n");
    const { diagnostics, summary } = checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files: withDynamic },
      { config, today: "2026-10-02" },
    );
    assert.deepEqual(summary.unresolved, [
      "packages/a/src/lazy.ts:1: a dynamic import has a computed specifier, so its target cannot be known",
    ]);
    assert.ok(diagnostics.some((d) => d.code === "TS004" && d.severity === "warning" && d.location?.line === 1));
    assert.ok(summary.reviewRequired.some((rule) => rule.startsWith("VSA012")));
  });
});

describe("BEH-ARCH-LAYER-NAMES: checkArchitecture judges a name by the file that defines it", () => {
  const layered = slice("SLICE-A", "src/a").replace(
    "layers: {}",
    "layers:\n      presentation: [src/a/ui/**]\n      application: [src/a/use-cases/**]\n      external: [src/a/client/**]",
  );
  const graph = graphOf({ "SLICE-A.md": layered });
  const run = (hook: string, extra: [string, string][] = []) =>
    checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      {
        files: new Map<string, string>([
          ["src/a/index.ts", 'export { call } from "./client/api";\nexport { run } from "./use-cases/run";\n'],
          ["src/a/client/api.ts", "export const call = 1;\n"],
          ["src/a/use-cases/run.ts", 'import { call } from "../client/api";\nexport const run = call;\n'],
          ["src/a/ui/hook.ts", hook],
          ...extra,
        ]),
      },
      { today: "2026-10-02" },
    );

  test("a use-case through the entrypoint is allowed; the client through it is VSA006, naming the name and its file", () => {
    assert.deepEqual(run('import { run } from "../index";\nexport const h = run;\n').diagnostics, []);
    const { diagnostics } = run('import { call, run } from "../index";\nexport const h = [call, run];\n');
    assert.deepEqual(
      diagnostics.map((d) => `${d.code} ${d.path}:${d.location?.line}`),
      ["VSA006 src/a/ui/hook.ts:1"],
    );
    assert.equal(
      diagnostics[0].message,
      'src/a/ui/hook.ts is in the presentation layer of SLICE-A and imports "../index", which passes on call from src/a/client/api.ts, in the external layer.',
    );
  });

  test("a name that cannot be followed is listed as not checked, never passed", () => {
    const { diagnostics, summary } = run('import { legacy } from "../index";\nexport const h = legacy;\n', [
      ["src/a/index.ts", 'export * from "./client/legacy.js";\n'],
      ["src/a/client/legacy.js", "module.exports = { legacy: 1 };\n"],
    ]);
    assert.deepEqual(
      diagnostics.map((d) => d.code),
      ["TS001"],
    );
    assert.deepEqual(summary.unresolved, [
      'src/a/ui/hook.ts:1: the name legacy "../index" passes on could not be followed to the file that defines it (src/a/client/legacy.js exports names this reader cannot list), so its layer was not checked',
    ]);
  });
});

describe("BEH-ARCH-LAYER-PACKAGES: what a layer may import from packages, and where JSX may be rendered", () => {
  // SLICE-A declares no layers, so the reference layout's client/, domain/policies/ and domain/models/ are its own.
  const graph = graphOf({ "SLICE-A.md": slice("SLICE-A", "src/a") });
  const run = (files: [string, string][], config = {}) =>
    checkArchitecture(
      graph,
      EMPTY_REGISTRIES,
      { files: new Map<string, string>([["src/a/index.ts", "export const a = 1;\n"], ...files]) },
      { today: "2026-10-02", config },
    ).diagnostics.filter((d) => d.code !== "VSA006");

  test("a UI framework in a policy, a model or the client seam is VSA016, by the specifier as written", () => {
    const diagnostics = run([
      ["src/a/domain/policies/p.ts", 'import { useMemo } from "react";\nexport const p = useMemo;\n'],
      ["src/a/domain/models/m.ts", 'import type { ReactNode } from "react";\nexport type M = ReactNode;\n'],
      ["src/a/client/c.ts", 'import { jsx } from "react/jsx-runtime";\nexport const c = jsx;\n'],
      ["src/a/ui/u.ts", 'import { useState } from "react";\nexport const u = useState;\n'],
    ]);
    assert.deepEqual(
      diagnostics.map((d) => `${d.code} ${d.path}:${d.location?.line}`),
      ["VSA016 src/a/client/c.ts:1", "VSA016 src/a/domain/models/m.ts:1", "VSA016 src/a/domain/policies/p.ts:1"],
    );
    assert.equal(
      diagnostics[2].message,
      'src/a/domain/policies/p.ts is in the policy layer of SLICE-A and imports "react", a package the policy layer may not import (forbiddenPackages: react/**).',
    );
  });

  test("a repository's forbiddenPackages replaces the default, and a backend SDK stays AMP006's", () => {
    const files: [string, string][] = [
      ["src/a/domain/policies/p.ts", 'import { useMemo } from "react";\nimport { alpha } from "@mui/material";\n'],
      ["src/a/domain/models/m.ts", 'import type { Schema } from "@aws-amplify/backend";\nexport type M = Schema;\n'],
    ];
    const diagnostics = run(files, { forbiddenPackages: { policy: ["@mui/**"], model: ["@aws-amplify/**"] } });
    assert.deepEqual(
      diagnostics.map((d) => `${d.code} ${d.path}:${d.location?.line}`),
      ["AMP006 src/a/domain/models/m.ts:1", "VSA016 src/a/domain/policies/p.ts:2"],
    );
  });

  test("JSX outside the presentation layer is TS008 at its first element; presentation, entrypoints and tests may render", () => {
    const diagnostics = run([
      ["src/a/client/Badge.tsx", "export const n = 1;\nexport const Badge = () => <b>{n}</b>;\n"],
      ["src/a/ui/Card.tsx", "export const Card = () => <div />;\n"],
      ["src/a/client/Badge.test.tsx", "export const t = <i />;\n"],
    ]);
    assert.deepEqual(
      diagnostics.map((d) => `${d.code} ${d.path}:${d.location?.line}`),
      ["TS008 src/a/client/Badge.tsx:2"],
    );
  });
});

describe("a slice with an entrypoint in each package it spans (VSA §3)", () => {
  const record = `---
markset: 0
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: SLICE-M
  type: slice
  title: SLICE-M
  status: draft
  owner: team-a
  visibility: internal
  audiences:
  - engineering
  slice:
    kind: technical
    rationale: Test fixture.
    domain: test
    entrypoints:
    - packages/a/src/index.ts
    - apps/web/src/index.ts
    layers: {}
    claims:
    - kind: source
      path: packages/a/src/**
    - kind: source
      path: apps/web/src/**
    usesResources: []
---

# SLICE-M

## Responsibility

Test.

## Public contract

Test.

## Verification

Test.
`;
  const graph = graphOf({ "SLICE-M.md": record });
  const files = new Map<string, string>([
    ["packages/a/package.json", '{ "name": "a" }\n'],
    ["packages/a/src/index.ts", 'export * from "./domain/models/m";\n'],
    ["packages/a/src/domain/models/m.ts", 'import { c } from "../../client/c";\nexport const m = c;\n'],
    ["packages/a/src/client/c.ts", "export const c = 1;\n"],
    ["apps/web/package.json", '{ "name": "web" }\n'],
    ["apps/web/src/index.ts", 'export * from "./domain/models/w";\n'],
    ["apps/web/src/domain/models/w.ts", 'import { k } from "../../client/k";\nexport const w = k;\n'],
    ["apps/web/src/client/k.ts", "export const k = 1;\n"],
  ]);
  const config = { sourceRoots: ["packages/**", "apps/**"] };

  test("each entrypoint is a surface: TS001 applies to each, and the layer fallback uses the root above each file", () => {
    const { diagnostics } = checkArchitecture(graph, EMPTY_REGISTRIES, { files }, { config, today: "2026-10-02" });
    assert.deepEqual(
      diagnostics
        .filter((d) => d.code !== "VSA006") // layers: {} leaves every file unclassified, which is beside the point here
        .map((d) => `${d.code} ${d.path}`)
        .sort(),
      [
        "AMP006 apps/web/src/domain/models/w.ts",
        "AMP006 packages/a/src/domain/models/m.ts",
        "TS001 apps/web/src/index.ts",
        "TS001 packages/a/src/index.ts",
      ],
    );
  });

  test("a file's package is the nearest directory with a package.json, and its root the nearest entrypoint directory", () => {
    const model = buildModel(graph, EMPTY_REGISTRIES, files, resolveConfig(config));
    const slice = model.sliceById.get("SLICE-M")!;
    assert.deepEqual(slice.roots, ["apps/web/src", "packages/a/src"]);
    assert.equal(model.packageOf("apps/web/src/domain/models/w.ts"), "apps/web");
    assert.equal(model.packageOf("packages/a/src/index.ts"), "packages/a");
    assert.equal(model.packageOf("src/features/x.ts"), "", "no package.json above: the repository root");
    assert.deepEqual(seamPatterns(slice), ["apps/web/src/client/**", "packages/a/src/client/**"]);
    assert.deepEqual(seamPatterns(slice, "apps/web/src/ui/x.ts"), ["apps/web/src/client/**"]);
    assert.deepEqual(seamPatterns(slice, "elsewhere/x.ts"), []);
  });

  test("two entrypoints in one package is VSA002, naming both and the package", () => {
    const twice = graphOf({
      "SLICE-M.md": record.replace(
        "    - apps/web/src/index.ts\n",
        "    - apps/web/src/index.ts\n    - apps/web/src/ui.ts\n",
      ),
    });
    const { diagnostics } = checkArchitecture(
      twice,
      EMPTY_REGISTRIES,
      { files: new Map([...files, ["apps/web/src/ui.ts", "export const ui = 1;\n"]]) },
      { config, today: "2026-10-02" },
    );
    const vsa002 = diagnostics.filter((d) => d.code === "VSA002");
    assert.deepEqual(
      vsa002.map((d) => `${d.field} ${d.message}`),
      [
        "/intentset/slice/entrypoints/2 SLICE-M declares two entrypoints in the package at apps/web, apps/web/src/index.ts and apps/web/src/ui.ts; a slice has one public contract surface per package it spans.",
      ],
    );
  });
});

test("JSX text starting with #{ does not stop the scan, and imports after it are found", () => {
  // Found on Streamlane: TypeScript 7's scanner returned an empty token at the
  // `#` without advancing, and the extractor allocated until the heap ran out.
  const text = 'import a from "./a";\nconst e = <A>\n  #{String(n)} · {x}\n</A>;\nimport b from "./b";\n';
  const extracted = extractImports("x.tsx", text);
  assert.deepEqual(
    extracted.imports.map((i) => i.specifier),
    ["./a", "./b"],
  );
});

test("a verification claim resolves against test files, and a source claim does not sweep them in", () => {
  // Found on Streamlane: claims resolved against production files only, so a
  // verification claim naming a test file always read as matching nothing.
  const slice = `---
markset: 0
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: SLICE-X
  type: slice
  title: X slice
  status: draft
  owner: o
  visibility: internal
  audiences: [engineering]
  slice:
    kind: technical
    rationale: test
    domain: x
    entrypoints: [src/x/index.ts]
    layers: {}
    claims:
      - kind: source
        path: src/x/**
      - kind: verification
        path: test/x.test.ts
    usesResources: []
---

# X slice

## Responsibility

r

## Public contract

p

## Verification

v
`;
  const graph = validate([plainCarrier("SLICE-X.md", slice)], EMPTY_REGISTRIES, { level: "L2" }).graph;
  const files = new Map([
    ["SLICE-X.md", slice],
    ["src/x/index.ts", "export const x = 1;\n"],
    ["src/x/index.test.ts", 'import { x } from "./index.ts";\n'],
    ["test/x.test.ts", 'import { x } from "../src/x/index.ts";\n'],
  ]);
  const result = checkArchitecture(graph, EMPTY_REGISTRIES, { files }, { level: "L2", today: "2026-10-02" });
  const vsa009 = result.diagnostics.filter((d) => d.code === "VSA009").map((d) => d.message);
  assert.deepEqual(vsa009, []);
  assert.equal(result.summary.filesClaimed, 1, "the source claim owns index.ts, not the test beside it");
});

describe("JSX is not lexed as code (found on Streamlane: a slash in JSX text read as an unterminated regex)", () => {
  /** Specifiers and problems, for a file whose last line imports "./after". */
  const read = (path: string, text: string) => {
    const out = extractImports(path, text);
    return { specifiers: out.imports.map((i) => i.specifier), problems: out.problems };
  };

  test("a slash alone on its line of JSX text", () => {
    // Streamlane's TeamSectionPage.tsx and CompanyRoadmap.tsx: a breadcrumb separator.
    const text =
      'import a from "./a";\nconst slash = (\n  <Text span c="dimmed" inherit>\n    /\n  </Text>\n);\nimport b from "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./a", "./after"], problems: [] });
  });

  test("a slash alone between tags on one line", () => {
    const text = 'export const v = <Text c="dimmed">/</Text>;\nimport b from "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("operators in JSX text, '+ - * /'", () => {
    // Streamlane's ComputedFields.tsx: help text naming the operators.
    const text =
      '<Text size="xs" c="dimmed" mt={4}>\n  Use + - * / and comparisons, and the functions {functionList}.\n</Text>;\nimport b from "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("a closing tag right after a slash, and siblings after it", () => {
    const text =
      'const v = (\n  <Group>\n    <Text>a/</Text>\n    <Text>/b</Text>\n  </Group>\n);\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("a URL in JSX text does not comment out the rest of its line", () => {
    const text = 'const v = <p>see https://example.com</p>; const w = import("./later");\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./later", "./after"], problems: [] });
  });

  test("a backtick and quotes in JSX text open nothing", () => {
    const text = 'const v = <p>press ` then "q</p>;\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("attribute strings are attribute values, slashes and all", () => {
    const text =
      'const v = <a href="/docs/" title=\'a / b\' aria-label="it\'s" data-x={1 / 2}>x</a>;\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("expression containers are still code: imports, regexes and division in them are read", () => {
    const text = [
      'const v = <div title={a / b}>{/<\\/p>/.test(s) ? "y" : "n"}{import("./lazy")}</div>;',
      "const w = <A render={() => <B>/</B>} {...rest} />;",
      'import "./after";',
      "",
    ].join("\n");
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./lazy", "./after"], problems: [] });
  });

  test("a computed import inside an expression container is still a problem", () => {
    const out = extractImports("x.tsx", "const v = <div>{import(name)}</div>;\n");
    assert.equal(out.problems.length, 1);
    assert.match(out.problems[0].message, /computed specifier/);
  });

  test("fragments, nested and self-closing elements, member and namespaced names", () => {
    const text =
      'const v = <><Menu.Item a:b="c" icon={<Icon />}>1 / 2</Menu.Item><br/><my-el>/</my-el></>;\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("regular expressions and division keep working in a .tsx file", () => {
    const text = [
      "const r = /<\\/Text>/g;",
      "const d = a / b / c;",
      "const e = (x) / 2;",
      "const ok = x < y && y > z;",
      "const f = <T,>(x: T) => x;",
      "const g = <T extends object>(x: T): T => x;",
      "let h: <T>(x: T) => T = (x) => x;",
      "const m = list.filter((s) => /^a\\/b$/.test(s));",
      'import "./after";',
      "",
    ].join("\n");
    assert.deepEqual(read("x.tsx", text), { specifiers: ["./after"], problems: [] });
  });

  test("a .ts file has no JSX: a comparison before a slash is not an element", () => {
    const text = 'const a = x < y / 2;\nconst t = <string>v;\nimport "./after";\n';
    assert.deepEqual(read("x.ts", text), { specifiers: ["./after"], problems: [] });
  });

  test("an element left open is no worse than before: the code after it is still read", () => {
    const text = 'const v = <p>never closed;\nimport "./after";\n';
    assert.deepEqual(read("x.tsx", text).specifiers, ["./after"]);
  });
});

describe("BEH-ARCH-CHECK: the scanner's TypeScript is loaded when a check first needs it", () => {
  test("typescriptVersion names the TypeScript the package resolves, which is 7 here", () => {
    assert.match(typescriptVersion() ?? "none", /^7\./);
  });
  test("TypeScriptMissingError names the version found, or that none resolves, and keeps its cause", () => {
    const older = new TypeScriptMissingError("5.9.3", new Error("Cannot find module"));
    assert.equal(older.name, "TypeScriptMissingError");
    assert.equal(older.found, "5.9.3");
    assert.match(
      older.message,
      /needs TypeScript 7, and the `typescript` that resolves from @intentset\/architecture is 5\.9\.3\./,
    );
    assert.equal((older.cause as Error).message, "Cannot find module");
    assert.match(
      new TypeScriptMissingError(null, null).message,
      /no `typescript` resolves from @intentset\/architecture/,
    );
    assert.match(
      new TypeScriptMissingError("7.9.0", null).message,
      /reads TypeScript's scanner from `typescript\/ast` or `typescript\/unstable\/ast`, and the `typescript` that resolves from @intentset\/architecture, 7\.9\.0, exports neither\./,
    );
  });
  // #187: 7.1 moved the scanner from `typescript/unstable/ast` to `typescript/ast`. Both minors in the peer range are
  // installed here (7.0 as the alias `typescript-7.0`), and each must offer the scanner at one of SCANNER_PATHS.
  for (const [name, expected] of [
    ["typescript", "typescript/ast"],
    ["typescript-7.0", "typescript/unstable/ast"],
  ] as const) {
    test(`the scanner loads from ${name}'s TypeScript at ${expected}, and reads an import`, () => {
      const require = createRequire(import.meta.url);
      const at = (id: string) => require(fileURLToPath(import.meta.resolve(id.replace(/^typescript/, name))));
      const path = SCANNER_PATHS.find((p) => {
        try {
          at(p.ast);
          at(p.scanner);
          return true;
        } catch {
          return false;
        }
      });
      assert.ok(path !== undefined, `${name} offers no scanner path`);
      assert.equal(path.ast, expected);
      const { SyntaxKind, LanguageVariant } = at(path.ast);
      const { createScanner } = at(path.scanner);
      const scanner = createScanner(true, LanguageVariant.Standard, 'import a from "./a";');
      const kinds: string[] = [];
      for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
        kinds.push(SyntaxKind[kind]);
      }
      assert.deepEqual(kinds, ["ImportKeyword", "Identifier", "FromKeyword", "StringLiteral", "SemicolonToken"]);
    });
  }
});

describe("readers (ADR 0030)", () => {
  const files = new Map([
    ["package.json", "{}"],
    ["src/a.ts", 'import { b } from "./b";\nimport { join } from "node:path";\nimport { gone } from "./gone";\n'],
    ["src/b.ts", "export const b = 1;\n"],
    ["src/c.py", "import a\n"],
  ]);

  test("the TypeScript reader says which files are source, what each imports and where it resolves", () => {
    assert.deepEqual(
      READERS.map((reader) => reader.language),
      ["typescript", "python"],
    );
    assert.equal(typescriptReader.isSource("src/a.ts"), true);
    assert.equal(typescriptReader.isSource("src/c.py"), false);

    const reading = typescriptReader.read(files, { conditions: [] });
    const graph = reading.graph();
    assert.deepEqual(
      graph.edges.map((edge) => `${edge.from} -> ${edge.to ?? edge.specifier}`),
      ["src/a.ts -> src/b.ts", "src/a.ts -> node:path"],
    );
    assert.deepEqual(
      graph.unresolved.map((item) => `${item.path}:${item.line} ${item.specifier}`),
      ["src/a.ts:3 ./gone"],
      "what it cannot follow is returned beside the edges, never dropped and never guessed",
    );
    assert.deepEqual(
      graph,
      buildImportGraph(files, new Resolver(files, { conditions: [] })),
      "the same graph as before",
    );
    assert.deepEqual(reading.importsOf("src/a.ts"), ["src/b.ts"]);
    assert.deepEqual(reading.importsOf("src/c.py"), [], "a file it does not read imports nothing it can see");
    assert.deepEqual(reading.notes(), []);
  });

  test("the model asks its reader which files are source, so another language's files are not this one's to own", () => {
    const graph = graphOf({});
    const config = resolveConfig({ sourceRoots: ["src/**"] });
    assert.equal(buildModel(graph, EMPTY_REGISTRIES, files, config).regionOf("src/a.ts").kind, "unowned");
    assert.equal(buildModel(graph, EMPTY_REGISTRIES, files, config).regionOf("src/c.py").kind, "external");

    const python: Reader = { ...typescriptReader, language: "python", isSource: (path) => path.endsWith(".py") };
    const model = buildModel(graph, EMPTY_REGISTRIES, files, config, python);
    assert.equal(model.reader.language, "python");
    assert.equal(model.regionOf("src/c.py").kind, "unowned");
    assert.equal(model.regionOf("src/a.ts").kind, "external");
  });
});

describe("BEH-ARCH-PROFILE: profiles (profile contract, ADR 0030)", () => {
  test("the example in the guide to writing a profile reads without a diagnostic", () => {
    const guide = readFileSync(join(import.meta.dirname, "..", "..", "..", "docs", "writing-a-profile.md"), "utf8");
    const example = /```yaml\n(id: [\s\S]*?)```/.exec(guide)?.[1] ?? "";
    const read = readProfile(example);
    assert.deepEqual(read.diagnostics, []);
    assert.equal(read.config?.profile, "acme/web/1");
    assert.deepEqual(read.config?.roles, { seam: "adapters", pure: ["domain"], rendering: ["ui"] });
    assert.deepEqual(read.config?.ruleSets, [], "the plain profile it extends runs no rule set");
  });

  test("the reference profile, read from its profile file, is the configuration the check always had", () => {
    assert.deepEqual(SHIPPED_PROFILES, [TYPESCRIPT_PROFILE, REFERENCE_PROFILE, NEXTJS_PROFILE, PYTHON_PROFILE].sort());
    assert.deepEqual(shippedProfile(REFERENCE_PROFILE), DEFAULT_ARCHITECTURE_CONFIG);
    assert.deepEqual(resolveConfig(), DEFAULT_ARCHITECTURE_CONFIG);
    assert.equal(shippedProfile("intentset/none/0.4"), null);
  });

  test("the plain TypeScript profile is the reference profile without the Amplify rule set and its backend", () => {
    const plain = shippedProfile(TYPESCRIPT_PROFILE)!;
    assert.deepEqual(plain.ruleSets, []);
    assert.deepEqual(plain.backendRoots, []);
    assert.deepEqual(plain.backendSdks, []);
    assert.deepEqual(
      {
        ...plain,
        profile: REFERENCE_PROFILE,
        ruleSets: ["amplify"],
        backendRoots: ["amplify/**"],
        backendSdks: DEFAULT_ARCHITECTURE_CONFIG.backendSdks,
      },
      DEFAULT_ARCHITECTURE_CONFIG,
      "everything else is the same data",
    );
  });

  test("one order: the shipped profile, the profile file, the architecture configuration, the caller", () => {
    const files = new Map([
      [PROFILE_PATH, `id: acme/web/1\nextends: ${TYPESCRIPT_PROFILE}\ntests: ["**/*.spec.ts"]\nshared: ["lib/**"]\n`],
      [".intentset/architecture.yaml", "shared:\n- common/**\ncomposition:\n- app/**\n"],
    ]);
    const loaded = loadConfig(files, { composition: ["routes/**"] });
    assert.deepEqual(loaded.diagnostics, []);
    assert.equal(loaded.config.profile, "acme/web/1");
    assert.equal(loaded.reader, typescriptReader);
    assert.equal(loaded.read, true);
    assert.deepEqual(loaded.config.tests, ["**/*.spec.ts"], "the profile file's, whole");
    assert.deepEqual(loaded.config.shared, ["common/**"], "the architecture configuration over the profile");
    assert.deepEqual(loaded.config.composition, ["routes/**"], "the caller over both");
    assert.deepEqual(loaded.config.ruleSets, [], "what nothing above states is the shipped profile's");
    assert.deepEqual(loadConfig(new Map()).config, DEFAULT_ARCHITECTURE_CONFIG, "no file: the reference profile");
  });

  test("a profile with an error is not applied in part, and each error says where", () => {
    const read = readProfile(`id: acme/web/1\nextends: ${TYPESCRIPT_PROFILE}\nshared: ["lib/**"]\nruleSets: [rails]\n`);
    assert.equal(read.config, null);
    assert.deepEqual(
      read.diagnostics.map((d) => `${d.code} ${d.origin} ${d.path}:${d.location?.line} ${d.field}`),
      ["CFG001 architecture .intentset/profile.yaml:4 /ruleSets"],
    );
    // The check stops with the file's errors: no other profile stands in, and nothing else is checked.
    const files = new Map([
      [PROFILE_PATH, `extends: ${TYPESCRIPT_PROFILE}\nscope: ["src/**"]\n`],
      [".intentset/architecture.yaml", "routers:\n- src/app/Router.tsx\n"],
      ["src/a.ts", 'import { gone } from "./gone";\n'],
    ]);
    const loaded = loadConfig(files);
    assert.equal(loaded.profileFailed, true);
    assert.equal(loaded.read, false);
    const result = checkArchitecture(graphOf({}), EMPTY_REGISTRIES, { files });
    assert.deepEqual(
      result.diagnostics.map((d) => `${d.code} ${d.path} ${d.field ?? "-"}`),
      ["CFG001 .intentset/profile.yaml -", "CFG001 .intentset/profile.yaml /scope"],
      "the profile's errors only: not the architecture configuration's, and no finding",
    );
    assert.match(result.diagnostics[1].message, /`scope` is a fact about one repository/);
    assert.match(result.diagnostics[1].remediation, /State `scope` in \.intentset\/architecture\.yaml/);
    assert.deepEqual(result.summary.unresolved, [
      ".intentset/profile.yaml: the profile has errors, so nothing was checked",
    ]);
    assert.equal(result.summary.edges, 0);
    assert.deepEqual(result.ownership, []);
  });

  test("a language with no reader is an error that names the languages read, and nothing is passed", () => {
    const profile =
      "id: acme/api/1\nlanguage: ruby\nlayers: [handlers, domain]\nlayerMatrix:\n  handlers: [handlers, domain]\n  domain: [domain]\n";
    const read = readProfile(profile);
    assert.equal(read.config, null);
    assert.match(read.diagnostics[0].message, /language is ruby, which this release does not read/);
    assert.match(read.diagnostics[0].remediation, /This release reads typescript, python/);

    // A caller that hands the language in is refused with the same error, and the check stops on it the same way.
    const loaded = loadConfig(new Map(), { language: "ruby" });
    assert.equal(loaded.read, false);
    assert.equal(loaded.profileFailed, true);
    const result = checkArchitecture(
      graphOf({}),
      EMPTY_REGISTRIES,
      { files: new Map([["src/a.ts", 'import { gone } from "./gone";\n']]) },
      { config: { language: "ruby" } },
    );
    assert.deepEqual(
      result.diagnostics.map((d) => `${d.code} ${d.path} ${d.field}: ${d.message}`),
      [`CFG001 null /language: ${read.diagnostics[0].message}`],
      "the same CFG001 as for a profile file, and nothing else",
    );
    assert.equal(result.diagnostics[0].remediation, read.diagnostics[0].remediation);
    assert.equal(result.summary.edges, 0);
  });

  test("BEH-ARCH-OUTSIDE-PACKAGES: a package that reaches outside is the seam's to import, and never a pure layer's (VSA015)", () => {
    const slice = `---
markset: 0
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: SLICE-O
  type: slice
  title: Outside
  status: draft
  owner: team-assessment
  visibility: internal
  audiences: [engineering]
  slice:
    kind: technical
    rationale: A slice for the rule.
    domain: outside
    entrypoints: [src/o/index.ts]
    layers:
      presentation: [src/o/ui/**]
      policy: [src/o/policies/**]
      external: [src/o/client/**]
    claims:
    - kind: source
      path: src/o/**
    usesResources: []
---

# Outside

## Responsibility

Outside.

## Public contract

None.

## Verification

None.
`;
    const files = new Map([
      ["src/o/index.ts", ""],
      ["src/o/client/c.ts", 'import { Client } from "pg";\nexport const c = Client;\n'],
      ["src/o/ui/u.ts", 'import { Client } from "pg";\nexport const u = Client;\n'],
      ["src/o/policies/p.ts", 'import type { Client } from "pg/types";\nexport type P = Client;\n'],
    ]);
    const run = (config: Partial<ArchitectureConfig>) =>
      checkArchitecture(graphOf({ "SLICE-O.md": slice }), EMPTY_REGISTRIES, { files }, { config })
        .diagnostics.filter((d) => d.code === "VSA015")
        .map((d) => `${d.path}: ${d.message}`);
    const plain = shippedProfile(TYPESCRIPT_PROFILE)!;
    assert.deepEqual(run({ ...plain, outsidePackages: ["pg/**"] }), [
      'src/o/policies/p.ts: src/o/policies/p.ts is in a pure layer of SLICE-O and type-imports "pg/types", a package that reaches outside the product.',
      'src/o/ui/u.ts: src/o/ui/u.ts imports "pg", a package that reaches outside the product, outside the seam of SLICE-O.',
    ]);
    assert.deepEqual(run(plain), [], "a profile that lists no such package judges none");
    assert.deepEqual(run({ outsidePackages: [] }), [], "and nor does the reference profile");
    assert.deepEqual(
      run({ ...plain, outsidePackages: ["pg/**"], roles: { seam: null, pure: ["policy"], rendering: [] } }).length,
      1,
      "with no seam named, only the pure layers are judged",
    );
  });

  test("the layer functions read the roles from the profile, and the reference profile's by default", () => {
    const record = `---
markset: 0
intentset:
  spec: '0.4'
  profile: intentset/slice/0.4
  id: SLICE-R
  type: slice
  title: Roles
  status: draft
  owner: team-assessment
  visibility: internal
  audiences: [engineering]
  slice:
    kind: technical
    rationale: A slice for the roles.
    domain: roles
    entrypoints: [src/r/index.ts]
    layers:
      domain: [src/r/core/**]
      adapters: [src/r/io/**]
      external: [src/r/client/**]
    claims:
    - kind: source
      path: src/r/**
    usesResources: []
---

# Roles

## Responsibility

Roles.

## Public contract

None.

## Verification

None.
`;
    const files = new Map([
      ["src/r/index.ts", ""],
      ["src/r/core/a.ts", ""],
      ["src/r/io/b.ts", ""],
      ["src/r/client/c.ts", ""],
    ]);
    const model = buildModel(graphOf({ "SLICE-R.md": record }), EMPTY_REGISTRIES, files, resolveConfig());
    const slice = model.sliceById.get("SLICE-R")!;
    const own = {
      layers: ["domain", "adapters"],
      roles: { seam: "adapters", pure: ["domain"], rendering: [] },
      layerFolders: {},
    };
    assert.equal(inSeam(slice, "src/r/client/c.ts"), true, "the reference profile's seam is `external`");
    assert.equal(inSeam(slice, "src/r/io/b.ts"), false);
    assert.equal(inSeam(slice, "src/r/io/b.ts", own), true, "this profile's is `adapters`");
    assert.equal(inSeam(slice, "src/r/client/c.ts", own), false);
    assert.equal(isPure(slice, "src/r/core/a.ts", own), true);
    assert.equal(isPure(slice, "src/r/core/a.ts"), false, "`domain` is no layer of the reference profile");
    assert.deepEqual(seamPatterns(slice, undefined, { ...own, roles: { ...own.roles, seam: null } }), []);
  });
});

describe("a renamed code (ADR 0030)", () => {
  const about = (code: string): Diagnostic => ({
    code,
    severity: "error",
    origin: "architecture",
    artifact: "SLICE-A",
    path: "src/a/domain/policies/p.ts",
    message:
      'src/a/domain/policies/p.ts is in the policy layer of SLICE-A and imports "react", a package the policy layer may not import (forbiddenPackages: react/**).',
    remediation: "",
  });
  const subject = { edges: [], taken: { kind: "import" as const, to: "react", names: ["useMemo"] } };

  test("BEH-ARCH-BASELINE-IDENTITY: a baseline entry written for TS007 still holds the finding now reported as VSA016", () => {
    assert.deepEqual(baselineKeys(about("VSA016"), subject), baselineKeys(about("TS007"), subject));
    assert.equal(fingerprint(about("VSA016")), fingerprint(about("TS007")), "an entry from before 0.9 too");
    assert.notDeepEqual(baselineKeys(about("VSA016"), subject), baselineKeys(about("VSA006"), subject));

    const [key] = baselineKeys(about("TS007"), subject);
    const written: BaselineEntry[] = [
      { code: "TS007", path: about("TS007").path, name: "useMemo", fingerprint: key.fingerprint },
    ];
    const applied = applyBaseline([about("VSA016")], written, "migration", () => subject);
    assert.equal(applied.baselined, 1);
    assert.deepEqual(applied.stale, [], "the entry is not stale, so the rename raises no VSA014");
  });
});

describe("BEH-ARCH-NEXTJS: the Next.js profile and its rule set", () => {
  test("a directive is a string statement a file opens with, and the same string later is not one", () => {
    const of = (text: string) => extractImports("src/a.tsx", text).directives;
    assert.deepEqual(of('"use client";\nimport { a } from "./a";\n'), ["use client"]);
    assert.deepEqual(of("// a comment first\n'use client'\n'use strict';\nexport const a = 1;\n"), [
      "use client",
      "use strict",
    ]);
    assert.deepEqual(of('import { a } from "./a";\n"use client";\n'), []);
    assert.deepEqual(of('"use client" + suffix;\n'), [], "an expression that starts with a string");
    assert.deepEqual(of(""), []);
  });

  test("the shipped profile is the plain TypeScript one with the rule set, the router as composition and the defaults", () => {
    const next = shippedProfile(NEXTJS_PROFILE)!;
    const plain = shippedProfile(TYPESCRIPT_PROFILE)!;
    assert.deepEqual(next.ruleSets, ["nextjs"]);
    assert.deepEqual(next.serverOnly, ["**/server/**", "**/*.server.ts", "**/*.server.tsx"]);
    assert.deepEqual(next.middlewareFiles, ["middleware.ts", "src/middleware.ts"]);
    assert.deepEqual(next.composition, ["app/**", "src/app/**", "middleware.ts", "src/middleware.ts"]);
    assert.deepEqual(
      next.outsidePackages,
      [
        "pg/**",
        "mysql2/**",
        "mongodb/**",
        "mongoose/**",
        "@prisma/client/**",
        "drizzle-orm/**",
        "sequelize/**",
        "typeorm/**",
        "knex/**",
        "better-sqlite3/**",
        "redis/**",
        "ioredis/**",
        "firebase-admin/**",
        "stripe/**",
        "nodemailer/**",
        "@aws-sdk/**",
      ],
      "a starting point a team replaces whole",
    );
    assert.deepEqual(plain.outsidePackages, []);
    assert.deepEqual(shippedProfile(REFERENCE_PROFILE)?.outsidePackages, []);
    assert.deepEqual([next.layers, next.roles, next.layerMatrix], [plain.layers, plain.roles, plain.layerMatrix]);
    assert.deepEqual(shippedProfile(REFERENCE_PROFILE)?.serverOnly, [], "no other profile has the settings");
  });

  test("a file that says nothing is not judged, and the check says for how many, never that they passed", () => {
    const files = new Map([
      [".intentset/profile.yaml", `id: acme/shop/1\nextends: ${NEXTJS_PROFILE}\noutsidePackages: ["pg/**"]\n`],
      [
        "app/page.tsx",
        'import { Cart } from "../src/shared/Cart";\nexport default function Page() {\n  return <Cart />;\n}\n',
      ],
      [
        "src/shared/Cart.tsx",
        '"use client";\nimport { total } from "./total";\nexport const Cart = () => <b>{total}</b>;\n',
      ],
      ["src/shared/total.ts", "export const total = 1;\n"],
      ["src/shared/server/db.ts", 'import { Client } from "pg";\nexport const db = Client;\n'],
      ["src/shared/quiet.ts", "export const quiet = 1;\n"],
      ["middleware.ts", "export function middleware() {}\n"],
    ]);
    const result = checkArchitecture(graphOf({}), EMPTY_REGISTRIES, { files });
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(
      result.summary.unresolved.filter((line) => line.includes("boundary")),
      [
        'the server and client boundary was not judged for 3 files that client code does not import and that say neither "use client" nor "use server", import no server-only and match no serverOnly pattern: app/page.tsx, middleware.ts, src/shared/quiet.ts',
      ],
      "the client file, what it imports and the server-only file are judged; the rest are named",
    );

    // The same tree with the client file reaching the database: reported once, by the Next.js rule.
    files.set("src/shared/total.ts", 'import { Client } from "pg";\nexport const total = Client;\n');
    assert.deepEqual(
      checkArchitecture(graphOf({}), EMPTY_REGISTRIES, { files }).diagnostics.map(
        (d) => `${d.code} ${d.path}:${d.location?.line}`,
      ),
      ["NEXT003 src/shared/total.ts:1"],
    );
  });
});

describe("BEH-ARCH-PYTHON: the Python reader", () => {
  const imports = (text: string) =>
    scanPython(text).imports.map(
      (item) =>
        `${item.line}: ${".".repeat(item.level)}${item.module}${
          item.names === null
            ? item.alias === ""
              ? ""
              : ` as ${item.alias}`
            : item.names === "*"
              ? " *"
              : ` ${item.names.map((n) => (n.as === n.name ? n.name : `${n.name} as ${n.as}`)).join(",")}`
        }${item.typeOnly ? " [type]" : ""}${item.moduleLevel ? "" : " [local]"}`,
    );

  test("every import form is read, with its line, and nothing inside a string or a comment is", () => {
    assert.deepEqual(
      imports(
        [
          '"""Docstring: import fake1"""',
          "import a.b.c, d as e",
          "from . import x",
          "from ..pkg import y as z, w",
          "from m import (",
          "    one,  # a comment",
          "    two as deux,",
          ")",
          "from n \\",
          "    import three",
          "from o import *",
          "# import fake2",
          "s = \"import fake3\"; t = 'from fake4 import x'",
          "r = rb'import fake5\\''",
          'f = f"{value!r} import fake6 {d["key"]} {\'from fake7 import q\'}"',
          "g = f'''",
          "import fake8 {x}",
          "'''",
          "import last",
        ].join("\n"),
      ),
      [
        "2: a.b.c",
        "2: d as e",
        "3: . x",
        "4: ..pkg y as z,w",
        "5: m one,two as deux",
        "9: n three",
        "11: o *",
        "19: last",
      ],
    );
  });

  test("blocks say what an import is: type-only under TYPE_CHECKING, local in a function or class, and neither after the block ends", () => {
    assert.deepEqual(
      imports(
        [
          "import typing",
          "if typing.TYPE_CHECKING:",
          "    import t1",
          "else:",
          "    import t2",
          "if TYPE_CHECKING: import t3; import t4",
          "if not TYPE_CHECKING:",
          "    import t5",
          "try:",
          "    import fast",
          "except ImportError:",
          "    import slow as fast",
          "def f(a: int = 1) -> dict[str, int]:",
          "    import inner",
          "    if TYPE_CHECKING:",
          "\timport deep",
          "class C:",
          "    import in_class",
          "async def g(): import one_line",
          "import after",
        ].join("\n"),
      ),
      [
        "1: typing",
        "3: t1 [type]",
        "5: t2",
        "6: t3 [type]",
        "6: t4 [type]",
        "8: t5",
        "10: fast",
        "12: slow as fast",
        "14: inner [local]",
        "16: deep [type] [local]",
        "18: in_class [local]",
        "19: one_line [local]",
        "20: after",
      ],
    );
  });

  test("a module's names are what it defines at module level, and a computed __all__ or a module __getattr__ makes a star import unlistable", () => {
    const scan = scanPython(
      [
        "A = 1",
        "b: int = 2",
        "c, d = 3, 4",
        "def f(): local = 1",
        "class K: inside = 1",
        "async def g(): pass",
        "x.y = 5",
        "if A: e = 6",
        '__all__ = ["A", "f"]',
      ].join("\n"),
    );
    assert.deepEqual(scan.declared, ["A", "K", "b", "c", "d", "e", "f", "g"]);
    assert.equal(scan.opaque, false);
    assert.equal(scanPython("__all__ = [n for n in dir()]\n").opaque, true);
    assert.equal(scanPython('__all__ = ["a"]\n__all__ += other.__all__\n').opaque, true);
    assert.equal(scanPython("def __getattr__(name): ...\n").opaque, true);
  });

  test("a dynamic import is found wherever it is called, and a statement that starts as an import and is not one is a problem", () => {
    const scan = scanPython(
      [
        "m = importlib.import_module(name)",
        "with import_module(n) as k: pass",
        'n = __import__("os")',
        'text = "import_module(x)"',
        "import",
        "from x",
      ].join("\n"),
    );
    assert.deepEqual(
      scan.dynamic.map((call) => `${call.line} ${call.call}`),
      ["1 import_module", "2 import_module", "3 __import__"],
    );
    assert.deepEqual(
      scan.problems.map((problem) => problem.line),
      [5, 6],
    );
  });

  test("source roots come from pyproject.toml, then the profile, and setup.py is noted and not read", () => {
    const of = (files: Record<string, string>, sourceRoots: string[] = []) =>
      pythonRoots(new Map(Object.entries(files)), sourceRoots);
    assert.deepEqual(of({ "pyproject.toml": '[tool.setuptools.packages.find]\nwhere = ["lib", "more"]\n' }).roots, [
      "lib",
      "more",
      "",
    ]);
    assert.deepEqual(of({ "svc/pyproject.toml": '[tool.setuptools]\npackage-dir = { "" = "code" }\n' }).roots, [
      "svc/code",
      "svc",
      "",
    ]);
    assert.deepEqual(
      of({
        "pyproject.toml":
          '[[tool.poetry.packages]]\ninclude = "a"\nfrom = "py"\n\n[[tool.poetry.packages]]\ninclude = "b"\n',
      }).roots,
      ["", "py"],
    );
    assert.deepEqual(of({ "pyproject.toml": "[project]\nname = 'x'\n", "src/x/__init__.py": "" }).roots, ["src", ""]);
    assert.deepEqual(of({ "a.py": "" }, ["src/**", "tools/*.py"]).roots, ["src", "tools", ""]);
    assert.deepEqual(of({ "pyproject.toml": '[tool.hatch.build.targets.wheel]\npackages = ["lib/a", "b"]\n' }).roots, [
      "",
      "lib",
    ]);
    assert.deepEqual(of({ "pyproject.toml": '[tool.pdm.build]\npackage-dir = "code"\n' }).roots, ["code", ""]);
    assert.deepEqual(
      of({ "pyproject.toml": "[tool.setuptools.packages.find]\ninclude = ['a*']\n" }).guessed,
      [],
      "told to find, and not where",
    );
    assert.deepEqual(
      of({ "pyproject.toml": "[project]\nname = 'x'\n", "x/__init__.py": "" }).guessed,
      [""],
      "nothing states the root",
    );
    assert.deepEqual(
      of({ "shop/__init__.py": "" }, ["shop/**"]).roots,
      [""],
      "a pattern that names a package gives the directory it is under",
    );
    assert.deepEqual(
      of({ "a.py": "" }, ["**/shop/**"]).guessed,
      [""],
      "a pattern that opens with a wildcard states no root",
    );
    const setup = of({
      "setup.py": "setup(package_dir={'': 'lib'})\n",
      "pyproject.toml": "[build-system]\nrequires = []\n",
    });
    assert.deepEqual(setup.roots, [""]);
    assert.match(setup.notes[0].message, /^is code, which this reader does not run/);
    assert.equal(setup.notes[0].path, "setup.py");
    const broken = of({ "pyproject.toml": "[tool.setuptools\n" });
    assert.match(
      broken.notes[0].message,
      /^line 1 has a table header that is not closed, so the source roots it states are unknown$/,
    );
  });

  test("the TOML reader reads what a pyproject.toml says of its packages, and refuses what it cannot read with the line", () => {
    const read = readToml(
      [
        "# a comment",
        "[project]",
        'name = "x" # trailing',
        "version = 1.2",
        "",
        '[tool."quoted.key"]',
        "flag = true",
        "list = [",
        '  "a", # one',
        "  'b',",
        "]",
        'inline = { k = "v", n = { deep = "w" } }',
        "a.b = 'dotted'",
        "",
        "[[things]]",
        'id = "1"',
        "[[things]]",
        'id = "2"',
        'text = """',
        "many",
        'lines"""',
      ].join("\n"),
    );
    assert.ok(read.ok);
    assert.equal(tomlAt(read.value, "project", "name"), "x");
    assert.equal(tomlAt(read.value, "project", "version"), "1.2");
    assert.deepEqual(tomlAt(read.value, "tool", "quoted.key", "list"), ["a", "b"]);
    assert.equal(tomlAt(read.value, "tool", "quoted.key", "inline", "n", "deep"), "w");
    assert.equal(tomlAt(read.value, "tool", "quoted.key", "a", "b"), "dotted");
    assert.deepEqual(tomlAt(read.value, "things"), [{ id: "1" }, { id: "2", text: "many\nlines" }]);
    assert.deepEqual(readToml('a = "1"\na = "2"\n'), { ok: false, line: 2, message: "states a twice" });
    assert.deepEqual(readToml('ok = "1"\nbad = "no end\n'), {
      ok: false,
      line: 2,
      message: "has a string that does not end on its line",
    });
    assert.equal(readToml("__proto__ = 1\n").ok, false);
  });

  test("the reader owns none of TypeScript's rules, and says what marks a package and an entrypoint in Python", () => {
    assert.deepEqual([...pythonReader.rules], []);
    assert.equal(pythonReader.manifest, "pyproject.toml");
    assert.equal(pythonReader.unresolved.code, "PY001");
    assert.equal(pythonReader.isSource("a/b.py"), true);
    assert.equal(pythonReader.isSource("a/b.pyi"), false);
    assert.deepEqual([...typescriptReader.rules].sort(), ["TS001", "TS002", "TS003", "TS006", "TS008"]);
  });
});
