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

/**
 * The standard library's top-level modules. An import of one is never taken for a package of the tree that nothing
 * roots, whatever directories the tree has by the same name.
 */
const STANDARD_LIBRARY = new Set(
  (
    "__future__ _thread abc argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2 calendar cmath cmd " +
    "code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg " +
    "cProfile csv ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno " +
    "faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp " +
    "gzip hashlib heapq hmac html http idlelib imaplib importlib inspect io ipaddress itertools json keyword linecache " +
    "locale logging lzma mailbox marshal math mimetypes mmap modulefinder msvcrt multiprocessing netrc numbers operator " +
    "optparse os pathlib pdb pickle pickletools pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty " +
    "pwd py_compile pyclbr pydoc queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select " +
    "selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat statistics string stringprep " +
    "struct subprocess symtable sys sysconfig syslog tabnanny tarfile tempfile termios test textwrap threading time timeit " +
    "tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib uuid " +
    "venv warnings wave weakref webbrowser winreg winsound wsgiref xml xmlrpc zipapp zipfile zipimport zlib zoneinfo"
  ).split(" "),
);

/** Where modules are looked for, in order: the roots a `pyproject.toml` states, else the profile's, then fallbacks. */
export function pythonRoots(
  files: ReadonlyMap<string, string>,
  sourceRoots: readonly string[],
): { roots: string[]; guessed: string[]; notes: ReaderNote[] } {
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
    const find = tomlAt(table, "tool", "setuptools", "packages", "find");
    const wheres = strings(tomlAt(table, "tool", "setuptools", "packages", "find", "where"));
    for (const where of wheres) stated.add(join(project, where));
    // setuptools looks in the project's own directory when it is told to find packages and not where, or is given
    // their names: unless package-dir has already said otherwise.
    const listed = Array.isArray(tomlAt(table, "tool", "setuptools", "packages"));
    if (stated.size === before && ((find !== undefined && wheres.length === 0) || listed)) stated.add(project);
    const poetry = tomlAt(table, "tool", "poetry", "packages");
    if (Array.isArray(poetry)) {
      for (const entry of poetry) {
        if (typeof entry !== "object" || Array.isArray(entry)) continue;
        stated.add(join(project, typeof entry.from === "string" ? entry.from : ""));
      }
    }
    // Hatch: the packages a wheel holds, each under its parent directory, and the directories it calls sources.
    for (const target of ["wheel", "sdist"]) {
      for (const pkg of strings(tomlAt(table, "tool", "hatch", "build", "targets", target, "packages"))) {
        stated.add(join(project, dirname(pkg.replace(/\/+$/, ""))));
      }
      for (const source of strings(tomlAt(table, "tool", "hatch", "build", "targets", target, "sources"))) {
        stated.add(join(project, source));
      }
    }
    for (const pkg of strings(tomlAt(table, "tool", "hatch", "build", "packages"))) {
      stated.add(join(project, dirname(pkg.replace(/\/+$/, ""))));
    }
    // PDM: the directory its packages are under, in either table it has been written in.
    for (const at of [
      ["tool", "pdm", "build", "package-dir"],
      ["tool", "pdm", "package-dir"],
    ]) {
      const directory = tomlAt(table, ...at);
      if (typeof directory === "string") stated.add(join(project, directory));
    }
    // The `src` layout, which the build backends find without being told.
    if (stated.size === before && hasPythonUnder(join(project, "src"))) stated.add(join(project, "src"));
    if (stated.size > before) statedIn.add(project);
  }
  for (const path of [...files.keys()].sort(compareStrings)) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (name !== "setup.py" && name !== "setup.cfg") continue;
    const project = dirname(path);
    if (statedIn.has(project)) continue;
    notes.push({
      path,
      message: `${name === "setup.py" ? "is code, which this reader does not run" : "is not read"}, so any source root it states is unknown; state it in pyproject.toml or in the profile's sourceRoots`,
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
      // A pattern that opens with a wildcard names no directory, and so states no root.
      if (literal.length === 0) continue;
      const root = literal.join("/");
      // A pattern that names a package, such as `shop/**`, gives the directory the package is under.
      let directory = root.endsWith(".py") ? dirname(root) : root;
      while (directory !== "" && files.has(`${directory}/__init__.py`)) directory = dirname(directory);
      if (!roots.includes(directory)) roots.push(directory);
    }
  }
  // A project's own directory, and the repository's, are on the path of whatever runs from there. Nothing states
  // them, so they are guesses, tried last, and a reference found under one is said to be (PY002).
  const guessed: string[] = [];
  for (const fallback of [...projects, ""]) {
    if (roots.includes(fallback)) continue;
    roots.push(fallback);
    guessed.push(fallback);
  }
  return { roots, guessed, notes };
}

type Module = { kind: "file"; file: string } | { kind: "namespace" } | { kind: "missing" };

class PythonTree {
  readonly files: ReadonlyMap<string, string>;
  readonly roots: string[];
  readonly guessed: string[];
  readonly #directories = new Set<string>();

  constructor(files: ReadonlyMap<string, string>, roots: string[], guessed: string[]) {
    this.files = files;
    this.roots = roots;
    this.guessed = guessed;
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

  /**
   * The root an absolute module path is found under: the first that holds a file for the whole path, else the first
   * that holds it as a namespace package. Null when no root holds the whole path: a package outside the tree, which
   * may share its first name with one inside it, as two distributions of one namespace do.
   */
  rootOf(parts: readonly string[], from: string): string | null {
    let namespace: string | null = null;
    for (const root of this.roots) {
      // A project's own directory, where it is only a guess, is on the path of that project's code and no other's.
      if (root !== "" && this.guessed.includes(root) && !from.startsWith(`${root}/`)) continue;
      const found = this.at([...(root === "" ? [] : [root]), ...parts].join("/"));
      if (found.kind === "file") return root;
      if (found.kind === "namespace") namespace ??= root;
    }
    return namespace;
  }
}

function readPython(
  files: ReadonlyMap<string, string>,
  config: Partial<Pick<ArchitectureConfig, "sourceRoots">>,
): { graph: ImportGraph; notes: ReaderNote[] } {
  const { roots, guessed, notes } = pythonRoots(files, config.sourceRoots ?? []);
  const underGuess = new Map<string, { count: number; path: string; line: number; specifier: string }>();
  // Packages and modules at the top of a directory that is no source root and no package: where an import that
  // found nothing may have been meant to lead.
  const unrooted = new Map<string, string[]>();
  for (const path of [...files.keys()].sort(compareStrings)) {
    if (!isPython(path)) continue;
    const init = path.endsWith("/__init__.py");
    const at = init ? dirname(path) : path.slice(0, -3);
    const parent = dirname(at);
    if (at === "" || roots.includes(parent) || files.has(parent === "" ? "__init__.py" : `${parent}/__init__.py`))
      continue;
    const name = at.slice(at.lastIndexOf("/") + 1);
    if (!init && name === "__init__") continue;
    unrooted.set(name, [...(unrooted.get(name) ?? []), parent]);
  }
  const missed = new Map<
    string,
    { count: number; names: Set<string>; path: string; line: number; specifier: string }
  >();
  const tree = new PythonTree(files, roots, guessed);
  const scans = new Map<string, PythonScan>();
  for (const path of [...files.keys()].sort(compareStrings)) {
    if (isPython(path)) scans.set(path, scanPython(files.get(path) as string));
  }
  const edges: ImportEdge[] = [];
  const unresolved: UnresolvedImport[] = [];
  const exported = new Map<string, LocalExports>();
  /** The dotted names a package's `__init__.py` answers to, one for each root it is under. */
  const dottedNames = (file: string): Set<string> => {
    const out = new Set<string>();
    if (!file.endsWith("/__init__.py")) return out;
    const directory = dirname(file);
    for (const root of roots) {
      if (root === "") out.add(directory.replaceAll("/", "."));
      else if (directory.startsWith(`${root}/`)) out.add(directory.slice(root.length + 1).replaceAll("/", "."));
    }
    return out;
  };
  /**
   * The names a module has of its own: what it defines, and what it imports from other modules. A name a package's
   * `__init__.py` imports from the package itself (`from . import json`) is a module under it, not a name of its own.
   */
  const ownNames = new Map<string, Set<string>>();
  const names = (file: string): Set<string> => {
    const cached = ownNames.get(file);
    if (cached !== undefined) return cached;
    const scan = scans.get(file);
    const out = new Set(scan?.declared ?? []);
    const self = dottedNames(file);
    for (const item of scan?.imports ?? []) {
      if (!item.moduleLevel) continue;
      const fromSelf =
        file.endsWith("/__init__.py") &&
        ((item.level === 1 && item.module === "") || (item.level === 0 && self.has(item.module)));
      if (Array.isArray(item.names) && !fromSelf) for (const taken of item.names) out.add(taken.as);
      else if (item.names === null && item.alias !== "") out.add(item.alias);
    }
    ownNames.set(file, out);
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
        const root = tree.rootOf(parts, path);
        if (root === null) {
          // Not a standard-library module, and not a name some root already holds (a namespace two distributions
          // share): then a package of that name under a directory nothing roots is probably what was meant.
          const shared = tree.roots.some((r) => tree.at(r === "" ? parts[0] : `${r}/${parts[0]}`).kind !== "missing");
          const under = STANDARD_LIBRARY.has(parts[0]) || shared ? undefined : unrooted.get(parts[0]);
          if (under !== undefined) {
            const seen = missed.get(under[0]);
            if (seen === undefined) {
              missed.set(under[0], { count: 1, names: new Set([parts[0]]), path, line: item.line, specifier: written });
            } else {
              seen.count++;
              seen.names.add(parts[0]);
            }
          }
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
        if (guessed.includes(root)) {
          const seen = underGuess.get(root);
          if (seen === undefined) underGuess.set(root, { count: 1, path, line: item.line, specifier: written });
          else seen.count++;
        }
      }
      const pathOf = (more: readonly string[]) => [...(base === "" ? [] : [base]), ...more].join("/");
      const target = parts.length === 0 ? tree.at(pathOf([])) : tree.at(pathOf(parts));
      const here =
        parts.length === 0 && item.level > 0 && target.kind === "missing" ? ({ kind: "namespace" } as Module) : target;
      if (here.kind === "missing") {
        cannot(item.line, written, `the relative import "${written}" names no file in the tree`);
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
  // A root nothing states is a guess, and a guess is said (design invariant 6): once for each such directory.
  for (const root of [...underGuess.keys()].sort(compareStrings)) {
    const seen = underGuess.get(root) as { count: number; path: string; line: number; specifier: string };
    const where = root === "" ? "the repository's root" : `the directory ${root}`;
    unresolved.push({
      path: seen.path,
      line: seen.line,
      specifier: seen.specifier,
      code: "PY002",
      message: `${seen.count === 1 ? "1 import was" : `${seen.count} imports were`} found under ${where}, which nothing states is a source root, the first being "${seen.specifier}" here`,
      remediation:
        "State where the packages are: in pyproject.toml (setuptools' package-dir or packages.find.where, Poetry's packages, Hatch's or PDM's package settings), or in sourceRoots in the profile or .intentset/architecture.yaml (PY002).",
    });
  }
  for (const directory of [...missed.keys()].sort(compareStrings)) {
    const seen = missed.get(directory) as {
      count: number;
      names: Set<string>;
      path: string;
      line: number;
      specifier: string;
    };
    const names = [...seen.names].sort(compareStrings);
    const where = directory === "" ? "the repository's root" : `the directory ${directory}`;
    unresolved.push({
      path: seen.path,
      line: seen.line,
      specifier: seen.specifier,
      code: "PY002",
      message: `${seen.count === 1 ? "1 import was" : `${seen.count} imports were`} read as a package outside the tree, the first being "${seen.specifier}" here, and ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} ${names.length === 1 ? "is" : "are"} in the tree under ${where}, which nothing states is a source root`,
      remediation:
        "State where the packages are: in pyproject.toml (setuptools' package-dir or packages.find.where, Poetry's packages, Hatch's or PDM's package settings), or in sourceRoots in the profile or .intentset/architecture.yaml (PY002).",
    });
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
