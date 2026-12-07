import { lstat, mkdir, realpath, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--bin-dir" || !args[1])) {
    throw new Error("Usage: ./install.sh [--bin-dir DIR]");
  }

  const configuredDir = args[1] ?? process.env.SCRIPTS_BIN_DIR ?? join(homedir(), ".local", "bin");
  if (!configuredDir) throw new Error("The bin directory cannot be empty.");
  const binDir = resolve(configuredDir);
  const entry = await realpath(join(dirname(fileURLToPath(import.meta.url)), "cli.ts"));
  const destination = join(binDir, "scripts");

  await mkdir(binDir, { recursive: true });
  try {
    await symlink(entry, destination);
    console.log(`Installed: ${destination} -> ${entry}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Only a symlink to this entry is an existing installation.
    const existing = await lstat(destination);
    let existingTarget: string | undefined;
    if (existing.isSymbolicLink()) {
      existingTarget = await realpath(destination).catch(() => undefined);
    }
    if (existingTarget !== entry) {
      throw new Error(
        `Cannot install: ${destination} already exists and is not this installation.`,
      );
    }
    console.log(`Already installed: ${destination} -> ${entry}`);
  }

  const pathEntries = (process.env.PATH ?? "").split(":").map((part) => {
    if (!part) return process.cwd();
    return isAbsolute(part) ? resolve(part) : resolve(process.cwd(), part);
  });
  if (!pathEntries.includes(binDir)) {
    console.log(`Add this directory to your PATH: ${binDir}`);
    console.log(`For this shell, run: export PATH='${binDir.replaceAll("'", "'\\''")}':"$PATH"`);
    console.log("Add it to your shell configuration yourself for future shells.");
  }
  console.log(
    "Keep this repository in place. The command links to its source and needs Bun on PATH.",
  );
}

main().catch((error: unknown) => {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
