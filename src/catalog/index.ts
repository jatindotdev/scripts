import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** A documented command-line argument accepted by a script. */
export interface ScriptArgument {
  name: string;
  description: string;
  required: boolean;
}

/**
 * A manifest is a JSON file immediately inside a catalog directory.
 * Example: {"name":"hello","description":"Say hello","entry":"hello.ts",
 * "arguments":[{"name":"person","description":"Who to greet","required":true}]}
 * The entry must be a relative path to a file inside the same directory.
 */
export interface ScriptManifest {
  name: string;
  description: string;
  entry: string;
  arguments?: ScriptArgument[];
}

/** Validated metadata and the resolved entry point of a script. */
export interface CatalogScript extends ScriptManifest {
  arguments: ScriptArgument[];
  manifestPath: string;
  entryPath: string;
  source: "global" | "project";
}

export interface CatalogOptions {
  /** Overrides ~/.config/scripts, useful for testing. */
  globalDirectory?: string;
  /** An explicit directory containing project manifests; no upward search is performed. */
  projectDirectory?: string;
}

/** An invalid manifest, unsafe path, unreadable catalog, or duplicate name. */
export class CatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

const NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function inside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function parseManifest(value: unknown, path: string): ScriptManifest {
  const fail = (message: string): never => {
    throw new CatalogError(`${path}: ${message}`);
  };
  if (!record(value)) return fail("manifest must be an object");
  const { name, description, entry, arguments: args } = value;
  if (!text(name) || !NAME.test(name))
    return fail("name must use lowercase letters, numbers, hyphens or underscores");
  if (!text(description)) return fail("description must be a non-empty string");
  if (!text(entry) || isAbsolute(entry) || entry.includes("\0"))
    return fail("entry must be a relative file path");
  if (args !== undefined && !Array.isArray(args)) return fail("arguments must be an array");
  const parsed: ScriptArgument[] = [];
  const names = new Set<string>();
  for (const arg of args ?? []) {
    if (
      !record(arg) ||
      !text(arg.name) ||
      !NAME.test(arg.name) ||
      !text(arg.description) ||
      typeof arg.required !== "boolean"
    ) {
      return fail("each argument needs a valid name, description and boolean required");
    }
    if (names.has(arg.name)) return fail(`duplicate argument: ${arg.name}`);
    names.add(arg.name);
    parsed.push({ name: arg.name, description: arg.description, required: arg.required });
  }
  return { name, description, entry, arguments: parsed };
}

async function readDirectory(
  directory: string,
  source: CatalogScript["source"],
): Promise<CatalogScript[]> {
  let root: string;
  try {
    root = await realpath(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new CatalogError(`Cannot access catalog ${directory}: ${String(error)}`);
  }
  let entries: string[];
  try {
    entries = (await readdir(root)).filter((entry) => entry.endsWith(".json")).sort();
  } catch (error) {
    throw new CatalogError(`Cannot read catalog ${directory}: ${String(error)}`);
  }
  const scripts: CatalogScript[] = [];
  for (const filename of entries) {
    const manifestPath = join(root, filename);
    try {
      const actualManifest = await realpath(manifestPath);
      if (!inside(root, actualManifest))
        throw new CatalogError(`${manifestPath}: manifest is outside catalog`);
      const manifest = parseManifest(
        JSON.parse(await readFile(actualManifest, "utf8")),
        manifestPath,
      );
      const candidate = resolve(root, manifest.entry);
      if (!inside(root, candidate))
        throw new CatalogError(`${manifestPath}: entry is outside catalog`);
      const entryPath = await realpath(candidate);
      if (!inside(root, entryPath))
        throw new CatalogError(`${manifestPath}: entry is outside catalog`);
      if (!(await stat(entryPath)).isFile())
        throw new CatalogError(`${manifestPath}: entry must be a file`);
      scripts.push({
        ...manifest,
        arguments: manifest.arguments ?? [],
        manifestPath,
        entryPath,
        source,
      });
    } catch (error) {
      if (error instanceof CatalogError) throw error;
      throw new CatalogError(`${manifestPath}: ${String(error)}`);
    }
  }
  return scripts;
}

/**
 * Discover and validate manifests without importing or executing script code.
 * Missing directories are empty. Invalid manifests and duplicate names throw.
 */
export async function discoverScripts(options: CatalogOptions = {}): Promise<CatalogScript[]> {
  const globalDirectory = options.globalDirectory ?? join(homedir(), ".config", "scripts");
  const groups = await Promise.all([
    readDirectory(globalDirectory, "global"),
    options.projectDirectory
      ? readDirectory(options.projectDirectory, "project")
      : Promise.resolve([]),
  ]);
  const scripts = groups.flat();
  const seen = new Map<string, CatalogScript>();
  for (const script of scripts) {
    const previous = seen.get(script.name);
    if (previous)
      throw new CatalogError(
        `Duplicate script "${script.name}": ${previous.manifestPath} and ${script.manifestPath}`,
      );
    seen.set(script.name, script);
  }
  return scripts.sort((a, b) => a.name.localeCompare(b.name));
}

/** Return structured metadata for a named script, or undefined if it is absent. */
export function describeScript(
  scripts: readonly CatalogScript[],
  name: string,
): CatalogScript | undefined {
  return scripts.find((script) => script.name === name);
}

export interface RunScriptOptions {
  /** Working directory for the child process; defaults to the current directory. */
  cwd?: string;
  /** Child environment; defaults to the current environment. */
  env?: Record<string, string | undefined>;
}

/**
 * Execute an already discovered script with Bun, inheriting standard streams.
 * Arguments are passed directly, never through a shell. Returns the exit code.
 * Scripts are trusted local code and are not sandboxed.
 */
export async function runScript(
  script: CatalogScript,
  args: readonly string[] = [],
  options: RunScriptOptions = {},
): Promise<number> {
  const child = Bun.spawn([process.execPath, script.entryPath, ...args], {
    cwd: options.cwd,
    env: options.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return child.exited;
}
