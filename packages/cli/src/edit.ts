import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname } from "node:path";
import { applyEdits, modify, parse, type ParseError } from "jsonc-parser";

const FORMAT = { formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" } };

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Deep-copy any JSON-serializable value into a JsonValue. */
export const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

/** Read a JSON/JSONC file (comments and trailing commas allowed). */
export function readJsonc(file: string): { [key: string]: JsonValue } {
  if (!existsSync(file)) return {};
  const errors: ParseError[] = [];
  const data = parse(readFileSync(file, "utf8"), errors, { allowTrailingComma: true }) as JsonValue;
  return data && typeof data === "object" && !Array.isArray(data) ? data : {};
}

function backupOnce(file: string): void {
  const backup = `${file}.memcontext-backup`;
  if (existsSync(file) && !existsSync(backup)) {
    copyFileSync(file, backup);
    chmodSync(backup, statSync(file).mode & 0o777);
  }
}

/** Set a value in a JSON/JSONC file, preserving comments and formatting. `undefined` removes the key. */
export function setJsonc(file: string, path: Array<string | number>, value: JsonValue | undefined): void {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "{}\n";
  const edits = modify(text, path, value, FORMAT);
  if (!edits.length) return;
  const next = applyEdits(text, edits);
  // Never write a config the app can't read (guards against edge cases in the JSONC editor).
  const errors: ParseError[] = [];
  parse(next, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`refusing to write ${file}: the edit would leave it invalid`);
  backupOnce(file);
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, next);
}

/** Write via temp file + rename so a crash never leaves a half-written config. */
export function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.memcontext-tmp-${process.pid}`;
  // Keep the original file's permissions (a 0600 config must not become world-readable).
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o644;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

/** Add `item` to the array at `path` unless an entry matching `same` already exists. */
export function addToJsoncArray(file: string, path: string[], item: string, same: (existing: string) => boolean): boolean {
  const data = readJsonc(file);
  let node: JsonValue | undefined = data;
  for (const key of path) node = node && typeof node === "object" && !Array.isArray(node) ? node[key] : undefined;
  const arr = Array.isArray(node) ? node : [];
  if (arr.some((v) => typeof v === "string" && same(v))) return false;
  setJsonc(file, [...path, arr.length], item);
  return true;
}

export function removeFromJsoncArray(file: string, path: string[], match: (existing: string) => boolean): boolean {
  const data = readJsonc(file);
  let node: JsonValue | undefined = data;
  for (const key of path) node = node && typeof node === "object" && !Array.isArray(node) ? node[key] : undefined;
  if (!Array.isArray(node)) return false;
  if (!node.some((v) => typeof v === "string" && match(v))) return false;
  // Rewrite the filtered array (removing by index can corrupt a one-line array in jsonc-parser).
  setJsonc(file, path, node.filter((v) => !(typeof v === "string" && match(v))));
  return true;
}

/** Append a TOML block when its header is missing; returns true when the file changed. */
export function ensureTomlBlock(file: string, header: string, body: string): boolean {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split("\n").some((l) => l.trim() === header)) return false;
  backupOnce(file);
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}\n${header}\n${body.trim()}\n`);
  return true;
}

/** Remove a TOML table (header line through the next header). */
export function removeTomlBlock(file: string, header: string): boolean {
  if (!existsSync(file)) return false;
  const lines = readFileSync(file, "utf8").split("\n");
  const scan = tomlStringLines(lines);
  // Unbalanced strings: the file can't be edited safely line by line.
  if (!scan) return false;
  const start = lines.findIndex((l, i) => !scan[i] && l.trim() === header);
  if (start < 0) return false;
  let end = start + 1;
  while (end < lines.length && (scan[end] || !/^\s*\[/.test(lines[end] ?? ""))) end++;
  if (end === lines.length && lines[end - 1] === "" && end - 1 > start) end--; // keep the final newline
  const next = [...lines.slice(0, start), ...lines.slice(end)];
  if (!tomlStringLines(next)) return false;
  atomicWrite(file, next.join("\n").replace(/\n{3,}/g, "\n\n"));
  return true;
}

/**
 * For each line, whether it starts inside a value (a multi-line string, or an array/inline table spanning
 * lines), skipping single-line strings and comments. Returns null when a string or bracket never closes.
 */
function tomlStringLines(lines: string[]): boolean[] | null {
  const out: boolean[] = [];
  let open: '"""' | "'''" | null = null;
  let depth = 0;
  for (const line of lines) {
    out.push(open !== null || depth > 0);
    let i = 0;
    while (i < line.length) {
      if (open) {
        if (open === '"""' && line[i] === "\\") i += 2;
        else if (line.startsWith(open, i)) {
          i += 3;
          while (line[i] === open[0]) i++; // up to two quotes may end the content
          open = null;
        } else i++;
        continue;
      }
      const c = line[i];
      if (c === "#") break;
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth = Math.max(0, depth - 1);
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        open = line.startsWith('"""', i) ? '"""' : "'''";
        i += 3;
      } else if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < line.length && line[j] !== c) j += c === '"' && line[j] === "\\" ? 2 : 1;
        if (j >= line.length) return null;
        i = j + 1;
      } else i++;
    }
  }
  return open || depth ? null : out;
}

/** Indentation used by the existing children of a top-level key (defaults to two spaces). */
function childIndent(lines: string[], top: number): string {
  for (let i = top + 1; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (l.trim() === "" || l.trim().startsWith("#")) continue;
    const m = l.match(/^( +)\S/);
    return m ? (m[1] ?? "  ") : "  ";
  }
  return "  ";
}

/** Insert an indented YAML block under a top-level key (minimal, comment-preserving). */
/** Top-level key line, plain or quoted ("key": / 'key':). */
const isTopKey = (line: string, key: string) => new RegExp(`^(["']?)${key}\\1\\s*:\\s*(#.*)?$`).test(line.replace(/\s+$/, ""));
/** Any top-level line for `key` (plain/quoted, optional space before the colon, any value). */
const anyTopKey = (line: string, key: string) => new RegExp(`^(["']?)${key}\\1\\s*:`).test(line);

/** Read YAML lines, setting aside a UTF-8 byte-order mark so key matching works; `bom` restores it on write. */
function readYamlLines(file: string): { lines: string[]; bom: string } {
  const raw = existsSync(file) ? readFileSync(file, "utf8") : "";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  return { lines: raw.slice(bom.length).split("\n"), bom };
}

/** A child key line, plain or quoted ("memcontext": / 'memcontext':), with optional space before the colon. */
const childKeyRe = (key: string) => new RegExp(`^(["']?)${key}\\1\\s*:`);

/**
 * True when a YAML node's own URL field is exactly `url`. Only the node's direct fields count:
 * lines nested deeper (e.g. inside a block scalar or a sub-map) and comments never prove ownership.
 */
function nodeHasUrl(nodeLines: string[], url: string): boolean {
  const esc = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^\\s*(uri|url|serverUrl|httpUrl)\\s*:\\s*(["']?)${esc}\\2\\s*(#.*)?$`);
  const fields = nodeLines.slice(1).filter((l) => l.trim() && !l.trimStart().startsWith("#"));
  const indent = Math.min(...fields.map((l) => l.match(/^ */)?.[0].length ?? 0));
  return fields.some((l) => (l.match(/^ */)?.[0].length ?? 0) === indent && re.test(l));
}

/** Only plain block-style documents are edited; anything else is refused before writing. */
function assertEditableYaml(file: string, lines: string[]): void {
  const content = lines.filter((l) => l.trim() && !l.trimStart().startsWith("#"));
  const unsupported =
    content.some((l) => /^(---|\.\.\.)(\s|$)/.test(l)) || // multi-document markers
    /^\s/.test(content[0] ?? "") || // indented root mapping
    /^[[{]/.test((content[0] ?? "").trim()); // flow-style root
  if (unsupported) throw new Error(`${file}: unsupported YAML layout; add the MemContext entry manually`);
}

export function ensureYamlChild(file: string, topKey: string, childKey: string, block: string): boolean {
  const { lines, bom } = readYamlLines(file);
  assertEditableYaml(file, lines);
  const text = lines.join("\n");
  // Normalize a quoted top-level key so it is found (never append a duplicate key).
  for (let i = 0; i < lines.length; i++) if (isTopKey(lines[i] ?? "", topKey)) lines[i] = `${topKey}:`;
  if (lines.filter((l) => anyTopKey(l, topKey)).length > 1) {
    throw new Error(`${file}: "${topKey}" appears more than once; fix the file and retry`);
  }
  // An empty inline map ("extensions: {}", quoted or not) becomes a block map we can add to.
  const inlineEmpty = lines.findIndex((l) => new RegExp(`^(["']?)${topKey}\\1\\s*:\\s*(\\{\\s*\\}|null|~)?\\s*(#.*)?$`).test(l));
  if (inlineEmpty >= 0) lines[inlineEmpty] = `${topKey}:`;
  if (lines.some((l) => new RegExp(`^(["']?)${topKey}\\1\\s*:\\s*[^\\s#]`).test(l))) {
    throw new Error(`${file}: "${topKey}" uses an inline value; add MemContext manually`);
  }
  const top = lines.findIndex((l) => l.replace(/\s+$/, "") === `${topKey}:`);
  const unit = top >= 0 ? childIndent(lines, top) : "  ";
  // Our block's own nesting uses the file's indent unit too.
  const indented = block
    .trim()
    .split("\n")
    .map((l) => {
      const lead = (l.match(/^ */)?.[0].length ?? 0) / 2;
      return `${unit}${unit.repeat(lead)}${l.trimStart()}`;
    })
    .join("\n");
  if (top >= 0) {
    for (let i = top + 1; i < lines.length && (/^\s/.test(lines[i] ?? "") || (lines[i] ?? "").trim() === "" || (lines[i] ?? "").startsWith("#")); i++) {
      if (childKeyRe(childKey).test((lines[i] ?? "").trim())) return false;
    }
    lines.splice(top + 1, 0, indented);
    backupOnce(file);
    atomicWrite(file, bom + lines.join("\n"));
    return true;
  }
  backupOnce(file);
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, `${bom}${text}${text && !text.endsWith("\n") ? "\n" : ""}${topKey}:\n${indented}\n`);
  return true;
}

export function removeYamlChild(file: string, topKey: string, childKey: string, owned?: string): boolean {
  if (!existsSync(file)) return false;
  const { lines, bom } = readYamlLines(file);
  const top = lines.findIndex((l) => isTopKey(l, topKey));
  if (top < 0) return false;
  // Search only inside this top-level block (stop at the next unindented key), at the children's indent.
  // Blank lines and comments (even at column 0) stay inside the block; the next real top-level key ends it.
  const inBlock = (l: string) => /^\s/.test(l) || l.trim() === "" || l.startsWith("#");
  let blockEnd = top + 1;
  while (blockEnd < lines.length && inBlock(lines[blockEnd] ?? "")) blockEnd++;
  const unit = childIndent(lines, top);
  const start = lines.findIndex((l, i) => i > top && i < blockEnd && l.startsWith(unit) && !l.startsWith(`${unit} `) && childKeyRe(childKey).test(l.trim()));
  if (start < 0) return false;
  // Our node continues through deeper-indented lines; blank lines and comments (even at column 0)
  // belong to it when the next real line is still deeper-indented.
  const nextReal = (i: number) => {
    let j = i;
    while (j < blockEnd && ((lines[j] ?? "").trim() === "" || (lines[j] ?? "").trimStart().startsWith("#"))) j++;
    return lines[j] ?? "";
  };
  let end = start + 1;
  while (end < blockEnd) {
    const l = lines[end] ?? "";
    if (l.startsWith(`${unit} `) && !l.trimStart().startsWith("#")) end++;
    else if ((l.trim() === "" || l.trimStart().startsWith("#")) && nextReal(end).startsWith(`${unit} `)) end++;
    else break;
  }
  // Only remove a node we wrote: its actual URL field (not a comment) must be the MemContext URL.
  if (owned && !nodeHasUrl(lines.slice(start, end), owned)) return false;
  // Never delete an anchor another entry still references (the config would stop loading).
  // YAML anchor/alias names run until whitespace or a flow indicator.
  const anchors = [...lines.slice(start, end).join("\n").matchAll(/&([^\s,[\]{}]+)/g)].map((m) => m[1] ?? "");
  const outside = [...lines.slice(0, start), ...lines.slice(end)].join("\n");
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (anchors.some((a) => new RegExp(`\\*${esc(a)}(?=[\\s,\\]}:]|$)`, "m").test(outside))) return false;
  lines.splice(start, end - start);
  // Drop a top-level key we left empty (a bare "extensions:" parses as null). Blank lines don't count.
  let n = top + 1;
  while (n < lines.length && ((lines[n] ?? "").trim() === "" || (lines[n] ?? "").startsWith("#"))) n++;
  if (!(lines[n] ?? "").startsWith(" ")) lines.splice(top, 1);
  atomicWrite(file, bom + lines.join("\n"));
  return true;
}
