// A small TOML reader for the project detectors (task 5.4): Cargo.toml and pyproject.toml.
// Requirement 46 keeps a TOML dependency out, so this reads the TOML 1.0 the detectors meet and
// refuses anything it doesn't understand instead of guessing:
//
// - Tables (`[a.b]`), arrays of tables (`[[a]]`), and key/value pairs with bare, quoted, and
//   dotted keys. A key defined twice, or a table header repeated, is an error.
// - Values: basic and literal strings (single- and multi-line, with the escapes), integers
//   (decimal, hex, octal, binary, with `_`), floats (with `inf` and `nan`), booleans, arrays
//   (multi-line, with comments and a trailing comma), and inline tables. Dates and times are kept
//   as their text: no detector needs them.
//
// Safety: tables are null-prototype objects, so a key like `__proto__` is just a key; nesting is
// capped at 64 levels; the input is capped at 1 MiB. Nothing is evaluated.
export type TomlValue = string | number | boolean | readonly TomlValue[] | TomlTable;
export interface TomlTable {
  readonly [key: string]: TomlValue;
}

/** The first problem in a TOML file, with its 1-based line. */
export class TomlError extends Error {
  readonly line: number;
  constructor(message: string, line: number) {
    super(`line ${line}: ${message}`);
    this.name = "TomlError";
    this.line = line;
  }
}

export const TOML_MAX_BYTES = 1024 * 1024;
const MAX_DEPTH = 64;

type MutableTable = { [key: string]: MutableValue };
type MutableValue = string | number | boolean | MutableValue[] | MutableTable;

const newTable = (): MutableTable => Object.create(null) as MutableTable;
const isTable = (value: MutableValue | undefined): value is MutableTable => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (table: MutableTable, key: string): MutableValue | undefined => (Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined);

const BARE_KEY = /[A-Za-z0-9_-]/;
const DECIMAL = /^[+-]?(0|[1-9](_?\d)*)$/;
const HEX = /^0x[0-9A-Fa-f](_?[0-9A-Fa-f])*$/;
const OCTAL = /^0o[0-7](_?[0-7])*$/;
const BINARY = /^0b[01](_?[01])*$/;
const FLOAT = /^[+-]?(0|[1-9](_?\d)*)(\.\d(_?\d)*)?([eE][+-]?\d(_?\d)*)?$/;
const SPECIAL_FLOAT = /^[+-]?(inf|nan)$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2}([Tt ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?([Zz]|[+-]\d{2}:\d{2})?|\d{2}:\d{2}(:\d{2}(\.\d+)?)?)$/;

class Parser {
  readonly #text: string;
  #at = 0;
  #line = 1;
  readonly #root = newTable();
  /** Tables opened by a `[header]`: opening one again is an error. */
  readonly #defined = new WeakSet<MutableTable>();
  /** Inline tables and arrays written as values: nothing may add to them. */
  readonly #sealed = new WeakSet<object>();
  /** Arrays made by `[[header]]`. */
  readonly #tableArrays = new WeakSet<MutableValue[]>();

  constructor(text: string) {
    this.#text = text.startsWith("\uFEFF") ? text.slice(1) : text;
  }

  #fail(message: string): never {
    throw new TomlError(message, this.#line);
  }

  #peek(offset = 0): string {
    return this.#text[this.#at + offset] ?? "";
  }

  #next(): string {
    const char = this.#text[this.#at++] ?? "";
    if (char === "\n") this.#line += 1;
    return char;
  }

  #skipSpaces(): void {
    while (this.#peek() === " " || this.#peek() === "\t") this.#at += 1;
  }

  #skipComment(): void {
    if (this.#peek() !== "#") return;
    while (this.#at < this.#text.length && this.#peek() !== "\n") {
      const char = this.#next();
      if (char < " " && char !== "\t" && char !== "\r") this.#fail("control character in a comment");
    }
  }

  /** The rest of the line must be blank or a comment. */
  #endOfLine(): void {
    this.#skipSpaces();
    this.#skipComment();
    if (this.#peek() === "\r" && this.#peek(1) === "\n") this.#at += 1;
    if (this.#at >= this.#text.length) return;
    if (this.#peek() !== "\n") this.#fail(`unexpected "${this.#peek()}" after a value`);
    this.#next();
  }

  /** Whitespace, newlines, and comments (inside arrays). */
  #skipBlank(): void {
    for (;;) {
      this.#skipSpaces();
      this.#skipComment();
      if (this.#peek() === "\n") this.#next();
      else if (this.#peek() === "\r" && this.#peek(1) === "\n") {
        this.#at += 1;
        this.#next();
      } else return;
    }
  }

  parse(): TomlTable {
    let current = this.#root;
    while (this.#at < this.#text.length) {
      this.#skipBlank();
      if (this.#at >= this.#text.length) break;
      if (this.#peek() === "[") {
        current = this.#peek(1) === "[" ? this.#tableArrayHeader() : this.#tableHeader();
        this.#endOfLine();
        continue;
      }
      this.#keyValue(current, 0);
      this.#endOfLine();
    }
    return this.#root;
  }

  #key(): string[] {
    const parts: string[] = [];
    for (;;) {
      this.#skipSpaces();
      const char = this.#peek();
      if (char === '"') parts.push(this.#peek(1) === '"' && this.#peek(2) === '"' ? this.#fail("a key can't be a multi-line string") : this.#basicString());
      else if (char === "'") parts.push(this.#peek(1) === "'" && this.#peek(2) === "'" ? this.#fail("a key can't be a multi-line string") : this.#literalString());
      else {
        const start = this.#at;
        while (BARE_KEY.test(this.#peek())) this.#at += 1;
        if (this.#at === start) this.#fail(char === "" ? "a key is missing" : `unexpected "${char}" in a key`);
        parts.push(this.#text.slice(start, this.#at));
      }
      this.#skipSpaces();
      if (this.#peek() !== ".") return parts;
      this.#at += 1;
    }
  }

  /** Walk (and create) the tables of a dotted key's leading parts. */
  #walk(table: MutableTable, parts: readonly string[], forHeader: boolean): MutableTable {
    let current = table;
    for (const part of parts) {
      const found = own(current, part);
      if (found === undefined) {
        const created = newTable();
        current[part] = created;
        current = created;
      } else if (isTable(found)) {
        if (this.#sealed.has(found)) this.#fail(`"${part}" is an inline table; it can't be extended`);
        current = found;
      } else if (Array.isArray(found) && forHeader && this.#tableArrays.has(found)) {
        const last = found[found.length - 1];
        if (!isTable(last)) this.#fail(`"${part}" isn't a table`);
        current = last;
      } else this.#fail(`"${part}" is already a value, not a table`);
    }
    return current;
  }

  #tableHeader(): MutableTable {
    this.#at += 1;
    const parts = this.#key();
    if (this.#peek() !== "]") this.#fail('a table header must end with "]"');
    this.#at += 1;
    const last = parts[parts.length - 1] ?? "";
    const parent = this.#walk(this.#root, parts.slice(0, -1), true);
    const found = own(parent, last);
    if (found === undefined) {
      const created = newTable();
      parent[last] = created;
      this.#defined.add(created);
      return created;
    }
    if (!isTable(found) || this.#sealed.has(found)) this.#fail(`[${parts.join(".")}] is already a value, not a table`);
    if (this.#defined.has(found)) this.#fail(`[${parts.join(".")}] is defined twice`);
    this.#defined.add(found);
    return found;
  }

  #tableArrayHeader(): MutableTable {
    this.#at += 2;
    const parts = this.#key();
    if (this.#peek() !== "]" || this.#peek(1) !== "]") this.#fail('an array of tables header must end with "]]"');
    this.#at += 2;
    const last = parts[parts.length - 1] ?? "";
    const parent = this.#walk(this.#root, parts.slice(0, -1), true);
    const found = own(parent, last);
    const created = newTable();
    if (found === undefined) {
      const array: MutableValue[] = [created];
      this.#tableArrays.add(array);
      parent[last] = array;
    } else if (Array.isArray(found) && this.#tableArrays.has(found)) found.push(created);
    else this.#fail(`[[${parts.join(".")}]] is already a value, not an array of tables`);
    return created;
  }

  #keyValue(table: MutableTable, depth: number): void {
    const parts = this.#key();
    if (this.#peek() !== "=") this.#fail(`expected "=" after the key "${parts.join(".")}"`);
    this.#at += 1;
    this.#skipSpaces();
    const last = parts[parts.length - 1] ?? "";
    const parent = this.#walk(table, parts.slice(0, -1), false);
    if (own(parent, last) !== undefined) this.#fail(`"${parts.join(".")}" is defined twice`);
    parent[last] = this.#value(depth);
  }

  #value(depth: number): MutableValue {
    if (depth > MAX_DEPTH) this.#fail("values are nested too deeply");
    const char = this.#peek();
    if (char === '"') return this.#peek(1) === '"' && this.#peek(2) === '"' ? this.#multiLineBasic() : this.#basicString();
    if (char === "'") return this.#peek(1) === "'" && this.#peek(2) === "'" ? this.#multiLineLiteral() : this.#literalString();
    if (char === "[") return this.#array(depth);
    if (char === "{") return this.#inlineTable(depth);
    const start = this.#at;
    // A date-time may hold one space ("1979-05-27 07:32:00"); other values end at a space.
    while (this.#at < this.#text.length && !/[\s,\]}#]/.test(this.#peek())) this.#at += 1;
    if (this.#peek() === " " && /^\d{4}-\d{2}-\d{2}$/.test(this.#text.slice(start, this.#at)) && /\d/.test(this.#peek(1))) {
      this.#at += 1;
      while (this.#at < this.#text.length && !/[\s,\]}#]/.test(this.#peek())) this.#at += 1;
    }
    const word = this.#text.slice(start, this.#at);
    if (word === "true") return true;
    if (word === "false") return false;
    if (DECIMAL.test(word)) return Number(word.replaceAll("_", ""));
    if (HEX.test(word) || OCTAL.test(word) || BINARY.test(word)) return Number(word.replaceAll("_", ""));
    if (FLOAT.test(word)) return Number(word.replaceAll("_", ""));
    if (SPECIAL_FLOAT.test(word)) return word.endsWith("nan") ? Number.NaN : word.startsWith("-") ? -Infinity : Infinity;
    if (DATE_TIME.test(word)) return word;
    return this.#fail(word === "" ? "a value is missing" : `"${word}" isn't a TOML value`);
  }

  #escape(): string {
    const char = this.#next();
    switch (char) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
      case "U": {
        const length = char === "u" ? 4 : 8;
        const hex = this.#text.slice(this.#at, this.#at + length);
        if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hex)) this.#fail(`"\\${char}" needs ${length} hex digits`);
        this.#at += length;
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.#fail(`"\\${char}${hex}" isn't a Unicode scalar value`);
        return String.fromCodePoint(code);
      }
      default:
        return this.#fail(`"\\${char}" isn't an escape`);
    }
  }

  #basicString(): string {
    this.#at += 1;
    let out = "";
    for (;;) {
      const char = this.#next();
      if (char === "" || char === "\n") this.#fail("a string isn't closed");
      if (char === '"') return out;
      if (char === "\\") out += this.#escape();
      else if (char < " " && char !== "\t") this.#fail("control character in a string");
      else out += char;
    }
  }

  #literalString(): string {
    this.#at += 1;
    const start = this.#at;
    for (;;) {
      const char = this.#next();
      if (char === "" || char === "\n") this.#fail("a string isn't closed");
      if (char === "'") return this.#text.slice(start, this.#at - 1);
      if (char < " " && char !== "\t") this.#fail("control character in a string");
    }
  }

  /** Up to two quotes may end a multi-line string's content before the closing three. */
  #closingQuotes(quote: string): number {
    let count = 0;
    while (this.#peek(count) === quote) count += 1;
    return count;
  }

  #multiLineBasic(): string {
    this.#at += 3;
    if (this.#peek() === "\n") this.#next();
    else if (this.#peek() === "\r" && this.#peek(1) === "\n") {
      this.#at += 1;
      this.#next();
    }
    let out = "";
    for (;;) {
      if (this.#at >= this.#text.length) this.#fail('a """ string isn\'t closed');
      const quotes = this.#closingQuotes('"');
      if (quotes >= 3) {
        if (quotes > 5) this.#fail('too many quotes at the end of a """ string');
        out += '"'.repeat(quotes - 3);
        this.#at += quotes;
        return out;
      }
      const char = this.#next();
      if (char === "\\") {
        // A backslash at the end of a line trims the newline and the whitespace after it.
        let look = 0;
        while (this.#peek(look) === " " || this.#peek(look) === "\t") look += 1;
        if (this.#peek(look) === "\n" || (this.#peek(look) === "\r" && this.#peek(look + 1) === "\n")) {
          while (/[ \t\r\n]/.test(this.#peek())) this.#next();
        } else out += this.#escape();
      } else if (char < " " && char !== "\t" && char !== "\n" && !(char === "\r" && this.#peek() === "\n")) this.#fail("control character in a string");
      else out += char;
    }
  }

  #multiLineLiteral(): string {
    this.#at += 3;
    if (this.#peek() === "\n") this.#next();
    else if (this.#peek() === "\r" && this.#peek(1) === "\n") {
      this.#at += 1;
      this.#next();
    }
    let out = "";
    for (;;) {
      if (this.#at >= this.#text.length) this.#fail("a ''' string isn't closed");
      const quotes = this.#closingQuotes("'");
      if (quotes >= 3) {
        if (quotes > 5) this.#fail("too many quotes at the end of a ''' string");
        out += "'".repeat(quotes - 3);
        this.#at += quotes;
        return out;
      }
      const char = this.#next();
      if (char < " " && char !== "\t" && char !== "\n" && !(char === "\r" && this.#peek() === "\n")) this.#fail("control character in a string");
      out += char;
    }
  }

  #array(depth: number): MutableValue[] {
    this.#at += 1;
    const items: MutableValue[] = [];
    for (;;) {
      this.#skipBlank();
      if (this.#peek() === "]") {
        this.#at += 1;
        break;
      }
      items.push(this.#value(depth + 1));
      this.#skipBlank();
      if (this.#peek() === ",") {
        this.#at += 1;
        continue;
      }
      if (this.#peek() === "]") {
        this.#at += 1;
        break;
      }
      this.#fail(this.#at >= this.#text.length ? "an array isn't closed" : `expected "," or "]" in an array, not "${this.#peek()}"`);
    }
    this.#sealed.add(items);
    return items;
  }

  #inlineTable(depth: number): MutableTable {
    this.#at += 1;
    const table = newTable();
    this.#skipSpaces();
    if (this.#peek() === "}") {
      this.#at += 1;
      this.#sealed.add(table);
      return table;
    }
    for (;;) {
      this.#keyValue(table, depth + 1);
      this.#skipSpaces();
      if (this.#peek() === ",") {
        this.#at += 1;
        this.#skipSpaces();
        if (this.#peek() === "}") this.#fail("an inline table can't end with a comma");
        continue;
      }
      if (this.#peek() === "}") {
        this.#at += 1;
        break;
      }
      this.#fail(`expected "," or "}" in an inline table, not "${this.#peek() === "\n" ? "a new line" : this.#peek()}"`);
    }
    this.#sealed.add(table);
    return table;
  }
}

/** Parse a TOML document. Throws a `TomlError` with the line of the first problem. */
export function parseToml(text: string): TomlTable {
  if (Buffer.byteLength(text, "utf8") > TOML_MAX_BYTES) throw new TomlError(`the file is over ${TOML_MAX_BYTES} bytes`, 1);
  return new Parser(text).parse();
}

export const isTomlTable = (value: TomlValue | undefined): value is TomlTable => typeof value === "object" && value !== null && !Array.isArray(value);

/** The value at a path of keys, or undefined. */
export function tomlGet(table: TomlTable, ...keys: readonly string[]): TomlValue | undefined {
  let current: TomlValue | undefined = table;
  for (const key of keys) {
    if (!isTomlTable(current)) return undefined;
    current = Object.hasOwn(current, key) ? current[key] : undefined;
  }
  return current;
}
