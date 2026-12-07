import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const scratch = join(root, ".claude", "install-tests");
let directory: string;
let home: string;

beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
  directory = await mkdtemp(join(scratch, "run-"));
  home = join(directory, "home with spaces");
  await mkdir(home);
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function install(args: string[] = [], env: Record<string, string | undefined> = {}) {
  const proc = Bun.spawn(["/bin/sh", join(root, "install.sh"), ...args], {
    cwd: root,
    env: { ...process.env, HOME: home, SCRIPTS_BIN_DIR: undefined, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("installer", () => {
  test("shows help without Bun", async () => {
    const result = await install(["--help"], { PATH: "" });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("--bin-dir");
  });

  test("reports missing Bun without creating a directory", async () => {
    const bin = join(directory, "missing-bun");
    const result = await install(["--bin-dir", bin], { PATH: "" });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Bun is required");
    expect(await lstat(bin).catch(() => null)).toBeNull();
  });

  test("installs and runs from a path with spaces, then is idempotent", async () => {
    const bin = join(directory, "bin with spaces");
    const first = await install(["--bin-dir", bin], {
      SCRIPTS_BIN_DIR: join(directory, "ignored"),
    });
    expect(first.exitCode).toBe(0);
    expect(await readlink(join(bin, "scripts"))).toBe(join(root, "src", "cli.ts"));
    expect(first.stdout).toContain("Add this directory to your PATH");
    const proc = Bun.spawn([join(bin, "scripts"), "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(await new Response(proc.stdout).text()).toContain("Usage: scripts");
    expect(await proc.exited).toBe(0);
    const second = await install(["--bin-dir", bin]);
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("Already installed");
  });

  test("uses the environment and default home directories", async () => {
    const bin = join(directory, "env-bin");
    expect((await install([], { SCRIPTS_BIN_DIR: bin })).exitCode).toBe(0);
    expect((await lstat(join(bin, "scripts"))).isSymbolicLink()).toBe(true);
    const result = await install();
    expect(result.exitCode).toBe(0);
    expect((await lstat(join(home, ".local", "bin", "scripts"))).isSymbolicLink()).toBe(true);
  });

  test("preserves existing files, directories and unrelated symlinks", async () => {
    for (const kind of ["file", "directory", "symlink", "dangling"] as const) {
      const bin = join(directory, `collision-${kind}`);
      await mkdir(bin);
      const target = join(bin, "scripts");
      if (kind === "file") await writeFile(target, "keep");
      if (kind === "directory") await mkdir(target);
      if (kind === "symlink") await symlink(root, target);
      if (kind === "dangling") await symlink(join(bin, "missing"), target);
      const result = await install(["--bin-dir", bin]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("already exists");
      if (kind === "file") expect(await readFile(target, "utf8")).toBe("keep");
      if (kind === "directory") expect((await lstat(target)).isDirectory()).toBe(true);
      if (kind === "symlink") expect(await readlink(target)).toBe(root);
      if (kind === "dangling") expect(await readlink(target)).toBe(join(bin, "missing"));
    }
  });

  test("rejects invalid arguments", async () => {
    expect((await install(["--bin-dir"])).exitCode).not.toBe(0);
    expect((await install(["--unknown"])).exitCode).not.toBe(0);
  });
});
