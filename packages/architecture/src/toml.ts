/**
 * A reader of the part of TOML a `pyproject.toml` uses to say where its packages are: tables and arrays of tables,
 * dotted and quoted keys, strings, arrays and inline tables. Any other value (a number, a date, a boolean) is kept
 * as the text it was written with, since nothing here reads one. It is not a TOML parser: what it cannot read it
 * refuses whole, with the line, so a caller notes the file as unread and guesses nothing from it (invariant 6).
 */

export type TomlValue = string | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

export type TomlResult = { ok: true; value: TomlTable } | { ok: false; line: number; message: string };

class TomlFailure extends Error {
  readonly line: number;
  constructor(line: number, message: string) {
    super(message);
    this.line = line;
  }
}

const BARE_KEY = /[A-Za-z0-9_-]/;

class Cursor {
  readonly text: string;
  at = 0;
  line = 1;
  constructor(text: string) {
    this.text = text;
  }
  get done(): boolean {
    return this.at >= this.text.length;
  }
  peek(offset = 0): string {
    return this.text[this.at + offset] ?? "";
  }
  next(): string {
    const char = this.text[this.at++] ?? "";
    if (char === "\n") this.line++;
    return char;
  }
  fail(message: string): never {
    throw new TomlFailure(this.line, message);
  }
  /** Spaces and tabs; with `lines`, newlines and comments too. */
  skip(lines: boolean): void {
    for (;;) {
      const char = this.peek();
      if (char === " " || char === "\t" || char === "\r") this.at++;
      else if (lines && char === "\n") this.next();
      else if (char === "#" && lines) this.comment();
      else return;
    }
  }
  comment(): void {
    while (!this.done && this.peek() !== "\n") this.at++;
  }
  /** The rest of a line must hold nothing but a comment. */
  endOfLine(): void {
    this.skip(false);
    if (this.peek() === "#") this.comment();
    if (!this.done && this.peek() !== "\n") this.fail("has text after a value");
  }
}

function readString(cursor: Cursor): string {
  const quote = cursor.next();
  const triple = cursor.peek() === quote && cursor.peek(1) === quote;
  if (triple) {
    cursor.next();
    cursor.next();
    if (cursor.peek() === "\n") cursor.next();
  }
  let out = "";
  for (;;) {
    if (cursor.done) cursor.fail("has a string that does not end");
    if (triple && cursor.peek() === quote && cursor.peek(1) === quote && cursor.peek(2) === quote) {
      cursor.next();
      cursor.next();
      cursor.next();
      return out;
    }
    if (!triple && cursor.peek() === "\n") cursor.fail("has a string that does not end on its line");
    const char = cursor.next();
    if (!triple && char === quote) return out;
    if (char === "\\" && quote === '"') {
      const escaped = cursor.next();
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", b: "\b", f: "\f" };
      if (escaped in simple) out += simple[escaped];
      else if (escaped === "u" || escaped === "U") {
        const length = escaped === "u" ? 4 : 8;
        const hex = cursor.text.slice(cursor.at, cursor.at + length);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== length) cursor.fail("has an escape that is not one");
        cursor.at += length;
        out += String.fromCodePoint(Number.parseInt(hex, 16));
      } else if (escaped === "\n" && triple) cursor.skip(true);
      else cursor.fail("has an escape that is not one");
    } else out += char;
  }
}

function readKey(cursor: Cursor): string[] {
  const parts: string[] = [];
  for (;;) {
    cursor.skip(false);
    const char = cursor.peek();
    if (char === '"' || char === "'") parts.push(readString(cursor));
    else {
      let bare = "";
      while (BARE_KEY.test(cursor.peek())) bare += cursor.next();
      if (bare === "") cursor.fail("has a key that is not one");
      parts.push(bare);
    }
    cursor.skip(false);
    if (cursor.peek() !== ".") return parts;
    cursor.next();
  }
}

function readValue(cursor: Cursor): TomlValue {
  cursor.skip(false);
  const char = cursor.peek();
  if (char === '"' || char === "'") return readString(cursor);
  if (char === "[") {
    cursor.next();
    const items: TomlValue[] = [];
    for (;;) {
      cursor.skip(true);
      if (cursor.peek() === "]") {
        cursor.next();
        return items;
      }
      items.push(readValue(cursor));
      cursor.skip(true);
      if (cursor.peek() === ",") cursor.next();
      else if (cursor.peek() !== "]") cursor.fail("has an array that is not closed");
    }
  }
  if (char === "{") {
    cursor.next();
    const table: TomlTable = {};
    for (;;) {
      cursor.skip(true);
      if (cursor.peek() === "}") {
        cursor.next();
        return table;
      }
      const key = readKey(cursor);
      if (cursor.next() !== "=") cursor.fail("has an inline table entry with no value");
      assign(cursor, table, key, readValue(cursor));
      cursor.skip(true);
      if (cursor.peek() === ",") cursor.next();
      else if (cursor.peek() !== "}") cursor.fail("has an inline table that is not closed");
    }
  }
  // Anything else is a scalar nothing here reads: kept as written, up to what ends it.
  let raw = "";
  while (!cursor.done && !/[\n,\]}#]/.test(cursor.peek())) raw += cursor.next();
  if (raw.trim() === "") cursor.fail("has a key with no value");
  return raw.trim();
}

function isTable(value: TomlValue | undefined): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The table a dotted path names under `root`, made where it is missing; the last table of an array of tables. */
function tableAt(cursor: Cursor, root: TomlTable, path: readonly string[]): TomlTable {
  let table = root;
  for (const part of path) {
    if (part === "__proto__") cursor.fail("has a key the reader refuses");
    const found = table[part];
    if (found === undefined) {
      const made: TomlTable = {};
      table[part] = made;
      table = made;
    } else if (isTable(found)) table = found;
    else if (Array.isArray(found) && isTable(found.at(-1))) table = found.at(-1) as TomlTable;
    else cursor.fail(`uses ${path.join(".")} as a table and as a value`);
  }
  return table;
}

function assign(cursor: Cursor, table: TomlTable, key: readonly string[], value: TomlValue): void {
  const owner = tableAt(cursor, table, key.slice(0, -1));
  const name = key.at(-1) as string;
  if (name === "__proto__") cursor.fail("has a key the reader refuses");
  if (Object.hasOwn(owner, name)) cursor.fail(`states ${key.join(".")} twice`);
  owner[name] = value;
}

/** Read a TOML document's tables, or say where it could not be read. */
export function readToml(text: string): TomlResult {
  const cursor = new Cursor(text.startsWith("﻿") ? text.slice(1) : text);
  const root: TomlTable = Object.create(null) as TomlTable;
  let current = root;
  try {
    for (;;) {
      cursor.skip(true);
      if (cursor.done) return { ok: true, value: root };
      if (cursor.peek() === "[") {
        cursor.next();
        const array = cursor.peek() === "[";
        if (array) cursor.next();
        const path = readKey(cursor);
        if (cursor.peek() !== "]" || (array && cursor.peek(1) !== "]"))
          cursor.fail("has a table header that is not closed");
        cursor.next();
        if (array) cursor.next();
        cursor.endOfLine();
        if (array) {
          const owner = tableAt(cursor, root, path.slice(0, -1));
          const name = path.at(-1) as string;
          const list = owner[name];
          const made: TomlTable = {};
          if (list === undefined) owner[name] = [made];
          else if (Array.isArray(list)) list.push(made);
          else cursor.fail(`uses ${path.join(".")} as an array of tables and as a value`);
          current = made;
        } else current = tableAt(cursor, root, path);
        continue;
      }
      const key = readKey(cursor);
      if (cursor.next() !== "=") cursor.fail("has a key with no value");
      assign(cursor, current, key, readValue(cursor));
      cursor.endOfLine();
    }
  } catch (error) {
    if (error instanceof TomlFailure) return { ok: false, line: error.line, message: error.message };
    throw error;
  }
}

/** The value at a dotted path of table names, or undefined. */
export function tomlAt(table: TomlTable, ...path: string[]): TomlValue | undefined {
  let value: TomlValue | undefined = table;
  for (const part of path) {
    if (!isTable(value) || !Object.hasOwn(value, part)) return undefined;
    value = value[part];
  }
  return value;
}
