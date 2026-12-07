import { afterEach, describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogError, describeScript, discoverScripts, runScript } from "../src/catalog";

const directories: string[] = [];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "agent-catalog-"));
  directories.push(root);
  const globalDirectory = join(root, "global");
  const projectDirectory = join(root, "project");
  await mkdir(globalDirectory);
  await mkdir(projectDirectory);
  return { root, globalDirectory, projectDirectory };
}

async function manifest(directory: string, filename: string, value: unknown) {
  await writeFile(join(directory, filename), JSON.stringify(value));
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("script catalog", () => {
  test("discovers structured metadata without executing scripts", async () => {
    const options = await fixture();
    const marker = join(options.root, "ran");
    await writeFile(
      join(options.globalDirectory, "hello.ts"),
      `await Bun.write(${JSON.stringify(marker)}, "ran");`,
    );
    await manifest(options.globalDirectory, "hello.json", {
      name: "hello",
      description: "Greet someone",
      entry: "hello.ts",
      arguments: [{ name: "person", description: "Who to greet", required: true }],
    });
    const scripts = await discoverScripts(options);
    expect(scripts).toHaveLength(1);
    expect(describeScript(scripts, "hello")).toMatchObject({
      name: "hello",
      description: "Greet someone",
      source: "global",
      arguments: [{ name: "person", description: "Who to greet", required: true }],
    });
    expect(describeScript(scripts, "missing")).toBeUndefined();
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("combines explicit project and global catalogs and sorts names", async () => {
    const options = await fixture();
    for (const [directory, name] of [
      [options.projectDirectory, "alpha"],
      [options.globalDirectory, "zeta"],
    ]) {
      await writeFile(join(directory, `${name}.ts`), "");
      await manifest(directory, `${name}.json`, { name, description: name, entry: `${name}.ts` });
    }
    expect((await discoverScripts(options)).map(({ name, source }) => [name, source])).toEqual([
      ["alpha", "project"],
      ["zeta", "global"],
    ]);
    expect(await discoverScripts({ globalDirectory: join(options.root, "missing") })).toEqual([]);
  });

  test("rejects duplicate names across catalogs", async () => {
    const options = await fixture();
    for (const directory of [options.globalDirectory, options.projectDirectory]) {
      await writeFile(join(directory, "script.ts"), "");
      await manifest(directory, "script.json", {
        name: "same",
        description: "x",
        entry: "script.ts",
      });
    }
    await rejects(discoverScripts(options), /Duplicate script "same"/);
  });

  test("rejects malformed metadata, JSON and traversal", async () => {
    const options = await fixture();
    const file = join(options.globalDirectory, "bad.json");
    for (const value of [
      { name: "../bad", description: "x", entry: "x.ts" },
      { name: "bad", description: "", entry: "x.ts" },
      { name: "bad", description: "x", entry: "../outside.ts" },
      {
        name: "bad",
        description: "x",
        entry: "x.ts",
        arguments: [{ name: "x", description: "x" }],
      },
    ]) {
      await writeFile(file, JSON.stringify(value));
      await rejects(discoverScripts(options), CatalogError);
    }
    await writeFile(file, "{");
    await rejects(discoverScripts(options), CatalogError);
  });

  test("rejects entry and manifest symlinks escaping the catalog", async () => {
    const options = await fixture();
    await writeFile(join(options.root, "outside.ts"), "");
    await symlink(join(options.root, "outside.ts"), join(options.globalDirectory, "link.ts"));
    await manifest(options.globalDirectory, "bad.json", {
      name: "bad",
      description: "x",
      entry: "link.ts",
    });
    await rejects(discoverScripts(options), /outside catalog/);
    await rm(join(options.globalDirectory, "bad.json"));
    await manifest(options.root, "outside.json", {
      name: "bad",
      description: "x",
      entry: "link.ts",
    });
    await symlink(join(options.root, "outside.json"), join(options.globalDirectory, "bad.json"));
    await rejects(discoverScripts(options), /outside catalog/);
  });

  test("runs Bun with literal arguments and returns its exit status", async () => {
    const options = await fixture();
    const output = join(options.root, "output");
    await writeFile(
      join(options.globalDirectory, "run.ts"),
      "await Bun.write(process.argv[2], process.argv[3]); process.exit(7);",
    );
    await manifest(options.globalDirectory, "run.json", {
      name: "run",
      description: "Run",
      entry: "run.ts",
    });
    const [script] = await discoverScripts(options);
    expect(await runScript(script, [output, "a; $(echo unsafe)"])).toBe(7);
    expect(await readFile(output, "utf8")).toBe("a; $(echo unsafe)");
  });
});
