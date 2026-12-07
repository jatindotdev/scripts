import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const scratch = join(root, ".claude", "cli-tests");
let directory: string;
let project: string;
let home: string;
let bin: string;

beforeAll(async () => {
  await mkdir(scratch, { recursive: true });
  directory = await mkdtemp(join(scratch, "run-"));
  project = join(directory, "scripts");
  home = join(directory, "home");
  bin = join(directory, "bin");
  await Promise.all([mkdir(project), mkdir(home), mkdir(bin)]);
  await writeFile(
    join(project, "hello.json"),
    JSON.stringify({
      name: "hello",
      description: "A test script",
      entry: "hello.ts",
      arguments: [{ name: "value", description: "A value", required: true }],
    }),
  );
  await writeFile(join(project, "hello.ts"), "console.log(JSON.stringify(process.argv.slice(2)));");
  await writeFile(
    join(bin, "gh"),
    '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$GH_ARGS_FILE"\nprintf \'%s\\n\' "$GH_RESPONSE"\n',
  );
  await chmod(join(bin, "gh"), 0o755);
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, join(root, "src", "cli.ts"), ...args], {
    cwd: root,
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env },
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

describe("CLI", () => {
  test("shows help without discovering scripts", async () => {
    const result = await cli(["--help"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Usage: scripts");
    expect(result.stdout).toContain("github pr watch");
  });

  test("discovers scripts in the default config directory", async () => {
    const global = join(home, ".config", "scripts");
    await mkdir(global, { recursive: true });
    await writeFile(join(global, "global.ts"), "");
    await writeFile(
      join(global, "global.json"),
      JSON.stringify({ name: "global-test", description: "Global script", entry: "global.ts" }),
    );
    const result = await cli(["describe", "global-test", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ name: "global-test", source: "global" });
    await rm(global, { recursive: true, force: true });
  });

  test("lists and describes project scripts as JSON", async () => {
    const list = await cli(["--project-dir", project, "list", "--json"]);
    expect(list.exitCode).toBe(0);
    expect(JSON.parse(list.stdout)[0].name).toBe("hello");
    expect(JSON.parse(list.stdout).map((entry: { name: string }) => entry.name)).toContain(
      "github pr watch",
    );
    expect(JSON.parse(list.stdout).map((entry: { name: string }) => entry.name)).toContain(
      "github run watch",
    );
    const description = await cli(["--json", "--project-dir", project, "describe", "hello"]);
    expect(description.exitCode).toBe(0);
    expect(JSON.parse(description.stdout).arguments[0].name).toBe("value");
  });

  test("describes built-ins by command path with structured metadata", async () => {
    const result = await cli(["describe", "github", "run", "watch", "--json"]);
    expect(result.exitCode).toBe(0);
    const item = JSON.parse(result.stdout);
    expect(item.source).toBe("builtin");
    expect(item.arguments[0].name).toBe("run-id");
    expect(item.options.map((option: { name: string }) => option.name)).toContain("--job");
    const text = await cli(["describe", "github pr watch"]);
    expect(text.stdout).toContain("Usage: github pr watch");
    expect(text.stdout).toContain("--require");
    expect(text.stdout).toContain("--stability");
  });

  test("validates PR-only options and conflicting check names", async () => {
    for (const args of [
      ["github", "run", "watch", "1", "--require", "build"],
      ["github", "run", "watch", "1", "--stability", "1"],
      ["github", "pr", "watch", "1", "--require", "build", "--exclude", "build"],
      ["github", "pr", "watch", "1", "--stability", "0"],
    ]) {
      expect((await cli(args)).exitCode).toBe(2);
    }
  });

  test("passes arguments literally without a shell", async () => {
    const literal = "$(touch should-not-exist); *";
    const result = await cli(["--project-dir", project, "run", "hello", "--", literal, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([literal, "--json"]);
    expect(await Bun.file(join(root, "should-not-exist")).exists()).toBe(false);
  });

  test("reports usage and missing scripts without a stack trace", async () => {
    for (const args of [["unknown"], ["describe"], ["describe", "missing"]]) {
      const result = await cli(args);
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toStartWith("Error: ");
      expect(result.stderr).not.toContain("\n    at ");
    }
  });

  test("returns structured usage and operational errors with --json", async () => {
    const invalid = await cli(["github", "run", "watch", "bad", "--json"]);
    expect(invalid.exitCode).toBe(2);
    expect(JSON.parse(invalid.stderr).error.type).toBe("usage");
    const missingValue = await cli(["--project-dir", "--json"]);
    expect(missingValue.exitCode).toBe(2);
    expect(JSON.parse(missingValue.stderr).error.type).toBe("usage");
    const operational = await cli(["github", "pr", "watch", "1", "--json"], {
      GH_ARGS_FILE: join(directory, "gh-invalid-args"),
      GH_RESPONSE: "not-json",
    });
    expect(operational.exitCode).toBe(1);
    expect(JSON.parse(operational.stderr).error.type).toBe("failure");
  });

  test("uses a distinct exit code for watch timeout", async () => {
    const result = await cli(
      ["github", "pr", "watch", "42", "--timeout", "0.05", "--interval", "0.01", "--json"],
      {
        GH_ARGS_FILE: join(directory, "gh-timeout-args"),
        GH_RESPONSE: JSON.stringify({
          headRefOid: "a".repeat(40),
          statusCheckRollup: [{ name: "build", status: "IN_PROGRESS" }],
        }),
      },
    );
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout).outcome).toBe("timeout");
  });

  test("watches PR checks as JSON using literal gh arguments", async () => {
    const file = join(directory, "gh-pr-args");
    const result = await cli(
      [
        "github",
        "pr",
        "watch",
        "42",
        "--repo",
        "owner/repo",
        "--require",
        "build",
        "--stability",
        "0.01",
        "--interval",
        "0.01",
        "--json",
      ],
      {
        GH_ARGS_FILE: file,
        GH_RESPONSE: JSON.stringify({
          headRefOid: "a".repeat(40),
          statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
      },
    );
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).outcome).toBe("success");
    expect((await Bun.file(file).text()).trim().split("\n")).toContain("owner/repo");
  });

  test("returns failure for failed workflow jobs", async () => {
    const result = await cli(["github", "run", "watch", "12", "--job", "build", "--json"], {
      GH_ARGS_FILE: join(directory, "gh-run-args"),
      GH_RESPONSE: JSON.stringify({
        status: "completed",
        conclusion: "failure",
        jobs: [{ name: "build", status: "completed", conclusion: "failure" }],
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout).outcome).toBe("failure");
  });

  test("reports requested and matched exclusions and the failure reason", async () => {
    const result = await cli(
      ["github", "pr", "watch", "42", "--exclude", "build", "--exclude", "not reported"],
      {
        GH_ARGS_FILE: join(directory, "gh-excluded-args"),
        GH_RESPONSE: JSON.stringify({
          headRefOid: "a".repeat(40),
          statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "FAILURE" }],
        }),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("Excluded names: build, not reported");
    expect(result.stdout).toContain("Excluded item: build (failure)");
    expect(result.stdout).toContain("Reason: No checks or jobs remain in the effective selection");
  });

  test("reports when requested exclusions match no items", async () => {
    const result = await cli(["github", "run", "watch", "12", "--exclude", "missing"], {
      GH_ARGS_FILE: join(directory, "gh-unmatched-args"),
      GH_RESPONSE: JSON.stringify({
        status: "completed",
        conclusion: "success",
        jobs: [{ name: "build", status: "completed", conclusion: "success" }],
      }),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Excluded names: missing");
    expect(result.stdout).toContain("Excluded items: none matched");
    expect(result.stdout).not.toContain("Reason:");
  });
});
