/**
 * The Python reader (spec/profile-python-0.4.md, ADR 0030): which files are source, what each imports, and where
 * each import resolves, read from source text and from `pyproject.toml`. It runs nothing: no interpreter, no pip, no
 * build tool, and `setup.py`, which is code, is not read.
 *
 * It is a scanner, not a parser. It reads Python's tokens (names, strings of every prefix, f-strings with their
 * nested expressions, comments, brackets and line joins), joins them into logical lines, and reads the statements
 * that matter: `import`, `from ... import`, the blocks that make an import type-only or local to a function, and the
 * names a module defines. Everything else is passed over. What it cannot follow is returned as unresolved with the
 * reason and is never guessed (design invariant 6): a dynamic import, a module path that leads to no file, a
 * relative import past the top of the tree, and a star import of a module whose names cannot be listed.
 */
import type { ArchitectureConfig } from "./config.ts";
import type { LocalExports, TakenName } from "./extract.ts";
import type { ImportEdge, ImportGraph, UnresolvedImport } from "./imports.ts";
import { dirname } from "./paths.ts";
import { compareStrings } from "./patterns.ts";
import type { Reader, ReaderNote, Reading } from "./reader.ts";
import { readToml, type TomlTable, type TomlValue, tomlAt } from "./toml.ts";

interface Token {
  kind: "name" | "string" | "number" | "op";
  text: string;
  /** For a string that is not an f-string, its content; null for an f-string or bytes. */
  value: string | null;
  line: number;
}

interface LogicalLine {
  indent: number;
  tokens: Token[];
}

const STRING_PREFIX = /^(?:[rRuUbBfFtT]|[rR][bBfFtT]|[bBfFtT][rR])$/;
const NAME_START = /[A-Za-z_\u0080-￿]/;
const NAME_PART = /[A-Za-z0-9_\u0080-￿]/;
const OPERATORS = [
  "**=",
  "//=",
  ">>=",
  "<<=",
  "...",
  ":=",
  "->",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "@=",
  "**",
  "//",
  "<<",
  ">>",
];

/** The logical lines of a Python source: its tokens with comments gone, and lines joined inside brackets and after `\`. */
export function pythonLines(text: string): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let i = 0;
  let line = 1;
  let depth = 0;
  let current: LogicalLine | null = null;
  let atLineStart = true;
  let indent = 0;

  /** Skip a string whose opening quote is at `i`; returns its content when it is a plain string. */
  const string = (prefix: string): string | null => {
    const quote = text[i];
    const triple = text[i + 1] === quote && text[i + 2] === quote;
    i += triple ? 3 : 1;
    const formatted = /[fFtT]/.test(prefix);
    const plain = !formatted && !/[bB]/.test(prefix);
    let out = "";
    while (i < text.length) {
      const char = text[i];
      if (char === "\\") {
        if (text[i + 1] === "\n") line++;
        out += text.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (triple ? text.startsWith(quote.repeat(3), i) : char === quote) {
        i += triple ? 3 : 1;
        return plain ? out : null;
      }
      if (char === "\n") {
        if (!triple) return plain ? out : null; // an unterminated string ends with its line
        line++;
      }
      if (formatted && char === "{") {
        if (text[i + 1] === "{") {
          i += 2;
          continue;
        }
        // A replacement field: an expression, which may hold brackets and strings of its own, quotes included.
        i++;
        let nested = 1;
        while (i < text.length && nested > 0) {
          const inner = text[i];
          if (inner === "{" || inner === "[" || inner === "(") nested++;
          else if (inner === "}" || inner === "]" || inner === ")") nested--;
          else if (inner === "'" || inner === '"') {
            let start = i;
            while (start > 0 && /[A-Za-z]/.test(text[start - 1])) start--;
            string(text.slice(start, i));
            continue;
          } else if (inner === "\n") line++;
          i++;
        }
        continue;
      }
      out += char;
      i++;
    }
    return plain ? out : null;
  };

  const push = (token: Token) => {
    if (current === null) {
      current = { indent, tokens: [] };
      lines.push(current);
    }
    current.tokens.push(token);
  };

  while (i < text.length) {
    const char = text[i];
    if (atLineStart && depth === 0) {
      indent = 0;
      while (text[i] === " " || text[i] === "\t" || text[i] === "\f") {
        indent += text[i] === "\t" ? 8 - (indent % 8) : 1;
        i++;
      }
      atLineStart = false;
      continue;
    }
    if (char === "\n") {
      line++;
      i++;
      if (depth === 0) {
        current = null;
        atLineStart = true;
      }
      continue;
    }
    if (char === "\\" && (text[i + 1] === "\n" || (text[i + 1] === "\r" && text[i + 2] === "\n"))) {
      i += text[i + 1] === "\r" ? 3 : 2;
      line++;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r" || char === "\f") {
      i++;
      continue;
    }
    if (char === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (char === "'" || char === '"') {
      const at = line;
      push({ kind: "string", text: "", value: string(""), line: at });
      continue;
    }
    if (NAME_START.test(char)) {
      let end = i + 1;
      while (end < text.length && NAME_PART.test(text[end])) end++;
      const word = text.slice(i, end);
      if ((text[end] === "'" || text[end] === '"') && STRING_PREFIX.test(word)) {
        const at = line;
        i = end;
        push({ kind: "string", text: "", value: string(word), line: at });
        continue;
      }
      push({ kind: "name", text: word, value: null, line });
      i = end;
      continue;
    }
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      let end = i + 1;
      while (end < text.length && /[A-Za-z0-9_.]/.test(text[end])) end++;
      push({ kind: "number", text: text.slice(i, end), value: null, line });
      i = end;
      continue;
    }
    const operator = OPERATORS.find((op) => text.startsWith(op, i)) ?? char;
    if (operator === "(" || operator === "[" || operator === "{") depth++;
    else if ((operator === ")" || operator === "]" || operator === "}") && depth > 0) depth--;
    push({ kind: "op", text: operator, value: null, line });
    i += operator.length;
  }
  return lines;
}

export interface PythonImport {
  line: number;
  /** The dots a relative import opens with; 0 for an absolute one. */
  level: number;
  /** The dotted module after the dots, or "" for `from . import x`. */
  module: string;
  /** `import a.b` takes the module itself: null. `from m import *`: "*". Otherwise the names taken. */
  names: { name: string; as: string }[] | "*" | null;
  /** For `import a.b as c`, the name it is bound to; for `import a.b`, "". */
  alias: string;
  /** Inside `if TYPE_CHECKING:`. */
  typeOnly: boolean;
  /** At module level: outside every function and class, so what it binds is a name of the module. */
  moduleLevel: boolean;
}

export interface PythonScan {
  imports: PythonImport[];
  /** Calls that import a module by a value: `importlib.import_module(...)`, `__import__(...)`. */
  dynamic: { line: number; call: string }[];
  /** Names the module defines at module level: functions, classes and assigned names. */
  declared: string[];
  /** True when the names a star import takes cannot be listed: a computed `__all__`, or a module `__getattr__`. */
  opaque: boolean;
  /** Statements that begin as an import and could not be read as one. */
  problems: { line: number; message: string }[];
}

const HEADERS = new Set([
  "if",
  "elif",
  "else",
  "try",
  "except",
  "finally",
  "for",
  "while",
  "with",
  "def",
  "class",
  "async",
]);

/** Read one Python file's imports and module-level names. */
export function scanPython(text: string): PythonScan {
  const scan: PythonScan = { imports: [], dynamic: [], declared: [], opaque: false, problems: [] };
  const declared = new Set<string>();
  const stack: { indent: number; kind: "scope" | "typing" | "other" }[] = [];
  const is = (token: Token | undefined, text: string) =>
    token !== undefined && token.kind !== "string" && token.text === text;

  /** A dotted name starting at `at`: its text and the index after it, or null. */
  const dotted = (tokens: Token[], at: number): { text: string; next: number } | null => {
    if (tokens[at]?.kind !== "name") return null;
    let text = tokens[at].text;
    let next = at + 1;
    while (is(tokens[next], ".") && tokens[next + 1]?.kind === "name") {
      text += `.${tokens[next + 1].text}`;
      next += 2;
    }
    return { text, next };
  };

  const statement = (tokens: Token[], typeOnly: boolean, moduleLevel: boolean) => {
    if (tokens.length === 0) return;
    const first = tokens[0];
    for (let k = 0; k < tokens.length - 1; k++) {
      const token = tokens[k];
      if (
        token.kind === "name" &&
        (token.text === "import_module" || token.text === "__import__") &&
        is(tokens[k + 1], "(")
      ) {
        scan.dynamic.push({ line: token.line, call: token.text });
      }
    }
    if (is(first, "import") && first.kind === "name") {
      let at = 1;
      for (;;) {
        const name = dotted(tokens, at);
        if (name === null) {
          scan.problems.push({ line: first.line, message: "an import statement names no module this reader can read" });
          return;
        }
        at = name.next;
        let alias = "";
        if (is(tokens[at], "as") && tokens[at + 1]?.kind === "name") {
          alias = tokens[at + 1].text;
          at += 2;
        }
        scan.imports.push({ line: first.line, level: 0, module: name.text, names: null, alias, typeOnly, moduleLevel });
        if (!is(tokens[at], ",")) return;
        at++;
      }
    }
    if (is(first, "from") && first.kind === "name") {
      let at = 1;
      let level = 0;
      while (is(tokens[at], ".") || is(tokens[at], "...")) {
        level += tokens[at].text.length;
        at++;
      }
      const module = dotted(tokens, at);
      if (module !== null && module.text !== "import") at = module.next;
      const path = module !== null && module.text !== "import" ? module.text : "";
      if (!is(tokens[at], "import") || (level === 0 && path === "")) {
        // `yield from`, `raise ... from` and the like never start a statement with `from`; this is a broken import.
        scan.problems.push({ line: first.line, message: "a from-import statement could not be read" });
        return;
      }
      at++;
      if (is(tokens[at], "*")) {
        scan.imports.push({ line: first.line, level, module: path, names: "*", alias: "", typeOnly, moduleLevel });
        return;
      }
      if (is(tokens[at], "(")) at++;
      const names: { name: string; as: string }[] = [];
      while (tokens[at]?.kind === "name") {
        const name = tokens[at].text;
        at++;
        let as = name;
        if (is(tokens[at], "as") && tokens[at + 1]?.kind === "name") {
          as = tokens[at + 1].text;
          at += 2;
        }
        names.push({ name, as });
        if (is(tokens[at], ",")) at++;
        else break;
      }
      if (names.length === 0) {
        scan.problems.push({ line: first.line, message: "a from-import statement names nothing this reader can read" });
        return;
      }
      scan.imports.push({ line: first.line, level, module: path, names, alias: "", typeOnly, moduleLevel });
      return;
    }
    if (!moduleLevel || first.kind !== "name") return;
    // Module-level names: `a = ...`, `a: T = ...`, `a, b = ...`, and what `__all__` says.
    if (first.text === "__all__") {
      const literal =
        is(tokens[1], "=") &&
        (is(tokens[2], "[") || is(tokens[2], "(")) &&
        tokens.slice(3, -1).every((token) => (token.kind === "string" ? token.value !== null : is(token, ","))) &&
        (is(tokens.at(-1), "]") || is(tokens.at(-1), ")"));
      if (!literal) scan.opaque = true;
      return;
    }
    const targets: string[] = [];
    let at = 0;
    while (tokens[at]?.kind === "name" && !HEADERS.has(tokens[at].text)) {
      targets.push(tokens[at].text);
      if (is(tokens[at + 1], ",")) at += 2;
      else {
        at++;
        break;
      }
    }
    if (targets.length > 0 && (is(tokens[at], "=") || (targets.length === 1 && is(tokens[at], ":")))) {
      for (const name of targets) declared.add(name);
    }
  };

  for (const line of pythonLines(text)) {
    while (stack.length > 0 && (stack.at(-1) as { indent: number }).indent >= line.indent) stack.pop();
    const tokens = line.tokens;
    const first = tokens[0];
    let body = tokens;
    let inline: "scope" | "typing" | "other" | null = null;
    if (first.kind === "name" && HEADERS.has(first.text)) {
      let depth = 0;
      let colon = -1;
      for (let k = 0; k < tokens.length; k++) {
        const token = tokens[k];
        if (token.kind !== "op") continue;
        if (token.text === "(" || token.text === "[" || token.text === "{") depth++;
        else if (token.text === ")" || token.text === "]" || token.text === "}") depth--;
        else if (token.text === ":" && depth === 0) {
          colon = k;
          break;
        }
      }
      if (colon !== -1) {
        const moduleLevel = !stack.some((entry) => entry.kind === "scope");
        const defined = is(first, "async") ? tokens[2] : tokens[1];
        const definition = is(first, "def") || is(first, "class") || (is(first, "async") && is(tokens[1], "def"));
        const test = tokens.slice(1, colon);
        const typing =
          is(first, "if") &&
          is(test.at(-1), "TYPE_CHECKING") &&
          (test.length === 1 || (test.length === 3 && test[0].kind === "name" && is(test[1], ".")));
        inline = definition ? "scope" : typing ? "typing" : "other";
        if (definition && moduleLevel && defined?.kind === "name") {
          declared.add(defined.text);
          if (defined.text === "__getattr__") scan.opaque = true;
        }
        // A call in the header, such as `with import_module(name) as m:`, is read as any statement's is.
        statement(
          tokens.slice(0, colon).filter((_, k) => k > 0),
          false,
          false,
        );
        stack.push({ indent: line.indent, kind: inline });
        body = tokens.slice(colon + 1);
      }
    }
    const typeOnly = stack.some((entry) => entry.kind === "typing");
    const moduleLevel = !stack.some((entry) => entry.kind === "scope");
    let start = 0;
    let depth = 0;
    for (let k = 0; k <= body.length; k++) {
      const token = body[k];
      if (token?.kind === "op") {
        if (token.text === "(" || token.text === "[" || token.text === "{") depth++;
        else if (token.text === ")" || token.text === "]" || token.text === "}") depth--;
      }
      if (k === body.length || (depth === 0 && token.kind === "op" && token.text === ";")) {
        statement(body.slice(start, k), typeOnly, moduleLevel);
        start = k + 1;
      }
    }
  }
  scan.declared = [...declared].sort(compareStrings);
  return scan;
}

const isPython = (path: string): boolean => path.endsWith(".py");

/** Where modules are looked for, in order: the roots a `pyproject.toml` states, else the profile's, then fallbacks. */
export function pythonRoots(
  files: ReadonlyMap<string, string>,
  sourceRoots: readonly string[],
): { roots: string[]; notes: ReaderNote[] } {
  const notes: ReaderNote[] = [];
  const stated = new Set<string>();
  const projects: string[] = [];
  const statedIn = new Set<string>();
  const join = (directory: string, child: string): string => {
    const parts = [...(directory === "" ? [] : directory.split("/")), ...child.split("/")].filter(
      (p) => p !== "" && p !== ".",
    );
    return parts.includes("..") ? directory : parts.join("/");
  };
  const strings = (value: TomlValue | undefined): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const hasPythonUnder = (directory: string) =>
    [...files.keys()].some((path) => isPython(path) && path.startsWith(directory === "" ? "" : `${directory}/`));

  for (const path of [...files.keys()].sort(compareStrings)) {
    if (path !== "pyproject.toml" && !path.endsWith("/pyproject.toml")) continue;
    const project = dirname(path);
    projects.push(project);
    const read = readToml(files.get(path) as string);
    if (!read.ok) {
      notes.push({ path, message: `line ${read.line} ${read.message}, so the source roots it states are unknown` });
      continue;
    }
    const table: TomlTable = read.value;
    const before = stated.size;
    const packageDir = tomlAt(table, "tool", "setuptools", "package-dir");
    if (typeof packageDir === "object" && !Array.isArray(packageDir)) {
      const root = packageDir[""];
      if (typeof root === "string") stated.add(join(project, root));
    }
    for (const where of strings(tomlAt(table, "tool", "setuptools", "packages", "find", "where"))) {
      stated.add(join(project, where));
    }
    const poetry = tomlAt(table, "tool", "poetry", "packages");
    if (Array.isArray(poetry)) {
      for (const entry of poetry) {
        if (typeof entry !== "object" || Array.isArray(entry)) continue;
        stated.add(join(project, typeof entry.from === "string" ? entry.from : ""));
      }
    }
    // The `src` layout, which the build backends find without being told.
    if (stated.size === before && hasPythonUnder(join(project, "src"))) stated.add(join(project, "src"));
    if (stated.size > before) statedIn.add(project);
  }
  for (const path of [...files.keys()].sort(compareStrings)) {
    if (path !== "setup.py" && !path.endsWith("/setup.py")) continue;
    const project = dirname(path);
    if (statedIn.has(project)) continue;
    notes.push({
      path,
      message:
        "is code, which this reader does not run, so any source root it states is unknown; state it in pyproject.toml or in the profile's sourceRoots",
    });
  }
  const roots = [...stated].sort(compareStrings);
  if (roots.length === 0) {
    for (const pattern of sourceRoots) {
      const literal: string[] = [];
      for (const segment of pattern.split("/")) {
        if (segment.includes("*")) break;
        literal.push(segment);
      }
      const root = literal.join("/");
      const directory = root.endsWith(".py") ? dirname(root) : root;
      if (!roots.includes(directory)) roots.push(directory);
    }
  }
  // A project's own directory, and the repository's, are on the path of whatever runs from there.
  for (const fallback of [...projects, ""]) if (!roots.includes(fallback)) roots.push(fallback);
  return { roots, notes };
}

type Module = { kind: "file"; file: string } | { kind: "namespace" } | { kind: "missing" };

class PythonTree {
  readonly files: ReadonlyMap<string, string>;
  readonly roots: string[];
  readonly #directories = new Set<string>();

  constructor(files: ReadonlyMap<string, string>, roots: string[]) {
    this.files = files;
    this.roots = roots;
    for (const path of files.keys()) {
      if (!isPython(path)) continue;
      let directory = dirname(path);
      for (;;) {
        this.#directories.add(directory);
        if (directory === "") break;
        directory = dirname(directory);
      }
    }
  }

  /** The module at a path under the tree: `p.py`, the package `p/__init__.py`, a namespace package, or nothing. */
  at(path: string): Module {
    if (this.files.has(`${path}.py`)) return { kind: "file", file: `${path}.py` };
    if (this.files.has(`${path}/__init__.py`)) return { kind: "file", file: `${path}/__init__.py` };
    return this.#directories.has(path) && path !== "" ? { kind: "namespace" } : { kind: "missing" };
  }

  /** The directory an absolute module's first name is found under, or null when it is in no root: a package. */
  rootOf(first: string): string | null {
    for (const root of this.roots) {
      if (this.at(root === "" ? first : `${root}/${first}`).kind !== "missing") return root;
    }
    return null;
  }
}

function readPython(
  files: ReadonlyMap<string, string>,
  config: Partial<Pick<ArchitectureConfig, "sourceRoots">>,
): { graph: ImportGraph; notes: ReaderNote[] } {
  const { roots, notes } = pythonRoots(files, config.sourceRoots ?? []);
  const tree = new PythonTree(files, roots);
  const scans = new Map<string, PythonScan>();
  for (const path of [...files.keys()].sort(compareStrings)) {
    if (isPython(path)) scans.set(path, scanPython(files.get(path) as string));
  }
  const edges: ImportEdge[] = [];
  const unresolved: UnresolvedImport[] = [];
  const exported = new Map<string, LocalExports>();
  const names = (file: string): Set<string> => {
    const scan = scans.get(file);
    const out = new Set(scan?.declared ?? []);
    for (const item of scan?.imports ?? []) {
      if (!item.moduleLevel) continue;
      if (Array.isArray(item.names)) for (const taken of item.names) out.add(taken.as);
      else if (item.names === null && item.alias !== "") out.add(item.alias);
    }
    return out;
  };

  for (const [path, scan] of scans) {
    const bindings: TakenName[] = [];
    const cannot = (line: number, specifier: string | null, message: string) =>
      unresolved.push({ path, line, specifier, message });
    for (const problem of scan.problems) cannot(problem.line, null, problem.message);
    for (const call of scan.dynamic) {
      cannot(call.line, null, `a call to ${call.call}(...) imports a module by a value, so its target cannot be known`);
    }
    for (const item of scan.imports) {
      const written = `${".".repeat(item.level)}${item.module}`;
      const edge = (to: string | null, specifier: string, via: ImportEdge["via"], taken: TakenName[], star = false) => {
        edges.push({
          from: path,
          to,
          specifier,
          line: item.line,
          typeOnly: item.typeOnly,
          dynamic: false,
          reexport: star && item.moduleLevel,
          wildcardExport: star && item.moduleLevel,
          via,
          wildcardAlias: false,
          names: taken,
          ...(to === null ? { packagePath: specifier.replaceAll(".", "/") } : {}),
        });
      };
      const taken = (list: { name: string; as: string }[]): TakenName[] =>
        list.map(({ name, as }) => ({ name, as, typeOnly: item.typeOnly }));

      // Where the module path starts: a directory of the tree, or a package outside it.
      let base: string;
      let via: ImportEdge["via"];
      const parts = item.module === "" ? [] : item.module.split(".");
      if (item.level > 0) {
        let directory = dirname(path);
        let above = false;
        for (let up = 1; up < item.level; up++) {
          if (directory === "") above = true;
          directory = dirname(directory);
        }
        if (above) {
          cannot(item.line, written, `the relative import "${written}" climbs past the top of the tree`);
          continue;
        }
        base = directory;
        via = "relative";
      } else {
        const root = tree.rootOf(parts[0]);
        if (root === null) {
          // No file of the tree: a package installed from elsewhere, or the standard library.
          const list =
            item.names === null
              ? [{ name: "*", as: item.alias }]
              : item.names === "*"
                ? [{ name: "*", as: "*" }]
                : item.names;
          edge(null, item.module, "package", taken(list), item.names === "*");
          continue;
        }
        base = root;
        via = "absolute";
      }
      const pathOf = (more: readonly string[]) => [...(base === "" ? [] : [base]), ...more].join("/");
      const target = parts.length === 0 ? tree.at(pathOf([])) : tree.at(pathOf(parts));
      const here =
        parts.length === 0 && item.level > 0 && target.kind === "missing" ? ({ kind: "namespace" } as Module) : target;
      if (here.kind === "missing") {
        cannot(item.line, written, `the module "${written}" names no file in the tree, though its package is in it`);
        continue;
      }
      if (item.names === null) {
        // `import a.b` and `import a.b as c` take the module. A namespace package holds no code to depend on.
        if (here.kind === "file") {
          edge(here.file, written, via, taken([{ name: "*", as: item.alias }]));
          if (item.moduleLevel && item.alias !== "")
            bindings.push({ name: item.alias, as: item.alias, typeOnly: item.typeOnly });
        }
        continue;
      }
      if (item.names === "*") {
        if (here.kind !== "file") {
          cannot(
            item.line,
            written,
            `the star import of "${written}" names a package with no __init__.py, which has no names to take`,
          );
          continue;
        }
        edge(here.file, written, via, taken([{ name: "*", as: "*" }]), true);
        if (scans.get(here.file)?.opaque === true) {
          cannot(
            item.line,
            written,
            `the star import of "${written}" takes names ${here.file} computes (__all__ or __getattr__), so they cannot be listed`,
          );
        }
        continue;
      }
      // `from m import a, b`: each name is a name of m, or a module under it.
      const own = here.kind === "file" ? names(here.file) : new Set<string>();
      const fromModule: { name: string; as: string }[] = [];
      for (const each of item.names) {
        const child = tree.at(pathOf([...parts, each.name]));
        if (child.kind === "file" && !own.has(each.name)) {
          edge(
            child.file,
            `${written}${written.endsWith(".") ? "" : "."}${each.name}`,
            via,
            taken([{ name: "*", as: each.as }]),
          );
        } else if (here.kind === "file") fromModule.push(each);
        else if (child.kind !== "namespace") {
          cannot(
            item.line,
            written,
            `"${each.name}" is no module under the package "${written}", which has no __init__.py to define it`,
          );
        }
        if (item.moduleLevel) bindings.push({ name: each.as, as: each.as, typeOnly: item.typeOnly });
      }
      if (here.kind === "file" && fromModule.length > 0) edge(here.file, written, via, taken(fromModule));
    }
    exported.set(path, { declared: scan.declared, bindings, opaque: scan.opaque });
  }
  edges.sort((a, b) => compareStrings(a.from, b.from) || a.line - b.line || compareStrings(a.specifier, b.specifier));
  return { graph: { edges, unresolved, exports: exported, jsx: new Map(), directives: new Map() }, notes };
}

/** Python, read by a scanner of its own and resolved from the tree and `pyproject.toml`. */
export const pythonReader: Reader = {
  language: "python",
  unresolved: {
    code: "PY001",
    remediation:
      "Import the module by a literal `import` or `from ... import` statement that names a file of the repository or a package, so the boundary can be checked (PY001).",
  },
  manifest: "pyproject.toml",
  entrypointHint: "such as its __init__.py (VSA002)",
  rules: new Set(),
  reviewRequired: [],
  isSource: isPython,
  read(files, config): Reading {
    let result: { graph: ImportGraph; notes: ReaderNote[] } | null = null;
    const read = () => {
      result ??= readPython(files, config);
      return result;
    };
    return {
      graph: () => read().graph,
      notes: () => read().notes,
      importsOf: (path) => [
        ...new Set(
          read()
            .graph.edges.filter((edge) => edge.from === path && edge.to !== null)
            .map((edge) => edge.to as string),
        ),
      ],
      aliasFor: () => null,
    };
  },
};
