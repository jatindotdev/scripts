#!/usr/bin/env bun
import { describeScript, discoverScripts, runScript } from "./catalog";
import {
  watchPullRequestChecks,
  watchWorkflowRun,
  type PullRequestWatchOptions,
} from "./github/watch";

const HELP = `Usage: scripts [--json] [--project-dir DIR] <command>

Commands:
  list                         List available scripts
  describe <name>              Describe a script or built-in command
  run <name> [--] [args...]    Run a script with arguments
  github pr watch [options]    Watch a GitHub pull request
  github run watch [options]   Watch a GitHub Actions run

Options:
  --json                       Output JSON where supported
  --project-dir DIR            Include manifests from this directory
  --help                       Show help

Arguments after "run <name>" are passed directly to the script.
Exit codes: 0 success, 1 failure, 2 usage error, 3 watch timeout.
Scripts run with their own exit codes.

GitHub watch options:
  --repo OWNER/REPO            Select a repository
  --exclude NAME               Exclude a check or job (repeatable)
  --job NAME                   Watch a specific run job (repeatable)
  --require NAME               Require an exact PR check name (repeatable)
  --stability SECONDS          PR success stability window (default: 30)
  --timeout SECONDS            Stop after this many seconds
  --interval SECONDS           Poll at this interval
`;

class UsageError extends Error {}

const watchOptions = [
  { name: "--repo", description: "Repository in OWNER/REPO form", required: false },
  {
    name: "--exclude",
    description: "Exclude an exact check or job name. Repeatable.",
    required: false,
  },
  { name: "--timeout", description: "Timeout in seconds", required: false },
  { name: "--interval", description: "Polling interval in seconds", required: false },
  { name: "--json", description: "Output the result as JSON", required: false },
];
const builtins = [
  {
    name: "github pr watch",
    description: "Watch pull request checks",
    source: "builtin",
    usage: "github pr watch <pull-request> [options]",
    arguments: [
      { name: "pull-request", description: "Pull request number, URL, or branch", required: true },
    ],
    options: [
      ...watchOptions,
      {
        name: "--require",
        description: "Require an exact PR check name. Repeatable.",
        required: false,
      },
      {
        name: "--stability",
        description: "PR success stability window in seconds (default: 30)",
        required: false,
      },
    ],
  },
  {
    name: "github run watch",
    description: "Watch a workflow run or selected jobs",
    source: "builtin",
    usage: "github run watch <run-id> [options]",
    arguments: [{ name: "run-id", description: "Numeric workflow run ID", required: true }],
    options: [
      ...watchOptions,
      { name: "--job", description: "Watch an exact job name. Repeatable.", required: false },
    ],
  },
];

function jsonRequested(argv: string[]): boolean {
  let index = 0;
  while (argv[index]?.startsWith("--")) {
    if (argv[index] === "--json") return true;
    if (argv[index] === "--project-dir" && argv[index + 1] && !argv[index + 1].startsWith("--"))
      index++;
    index++;
  }
  if (argv[index] === "run") return false;
  return argv.slice(index + 1).includes("--json");
}

function valueAfter(args: string[], flag: string): string {
  const value = args.shift();
  if (!value || value.startsWith("--")) throw new UsageError(`${flag} requires a value`);
  return value;
}

function output(value: unknown, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
  } else if (typeof value === "string") {
    console.log(value);
  } else {
    console.log(JSON.stringify(value, null, 2));
  }
}

async function github(args: string[], json: boolean): Promise<number> {
  if (args.includes("--help")) {
    output(HELP.trimEnd(), false);
    return 0;
  }
  const kind = args.shift();
  if ((kind !== "pr" && kind !== "run") || args.shift() !== "watch") {
    throw new UsageError("Expected github pr watch or github run watch");
  }
  const options: PullRequestWatchOptions = {};
  const jobs: string[] = [];
  let target: string | undefined;
  while (args.length) {
    const arg = args.shift()!;
    switch (arg) {
      case "--json":
        json = true;
        break;
      case "--repo":
        options.repo = valueAfter(args, arg);
        break;
      case "--exclude":
        (options.exclude ??= []).push(valueAfter(args, arg));
        break;
      case "--job":
        if (kind !== "run") throw new UsageError("--job is only supported for github run watch");
        jobs.push(valueAfter(args, arg));
        break;
      case "--require":
        if (kind !== "pr") throw new UsageError("--require is only supported for github pr watch");
        (options.require ??= []).push(valueAfter(args, arg));
        break;
      case "--timeout":
      case "--interval":
      case "--stability": {
        if (arg === "--stability" && kind !== "pr")
          throw new UsageError("--stability is only supported for github pr watch");
        const value = Number(valueAfter(args, arg));
        if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(value * 1000)) {
          throw new UsageError(`${arg} must be a positive number of seconds`);
        }
        if (arg === "--timeout") options.timeoutMs = value * 1000;
        else if (arg === "--interval") options.intervalMs = value * 1000;
        else options.stabilityMs = value * 1000;
        break;
      }
      default:
        if (arg.startsWith("-")) throw new UsageError(`Unknown option: ${arg}`);
        if (target) throw new UsageError("Only one GitHub target can be watched");
        target = arg;
    }
  }
  if (!target)
    throw new UsageError(
      `github ${kind} watch requires ${kind === "pr" ? "a pull request" : "a run ID"}`,
    );
  if (kind === "run" && (!/^\d+$/.test(target) || /^0+$/.test(target))) {
    throw new UsageError("A numeric workflow run ID is required");
  }
  if (options.require?.some((name) => !name.trim()))
    throw new UsageError("Required check names cannot be empty");
  if (options.require?.some((name) => options.exclude?.includes(name)))
    throw new UsageError("A required check cannot also be excluded");
  if (!json) {
    options.onUpdate = (items) => {
      for (const item of items) console.log(`${item.state}\t${item.name}`);
    };
  }
  const result =
    kind === "pr"
      ? await watchPullRequestChecks(target, options)
      : await watchWorkflowRun(target, { ...options, jobs });
  output(
    json
      ? result
      : [
          `Watch ${result.outcome}`,
          ...(result.excludedNames.length
            ? [
                `Excluded names: ${result.excludedNames.join(", ")}`,
                ...(result.excludedItems.length
                  ? result.excludedItems.map(
                      (item) => `Excluded item: ${item.name} (${item.state})`,
                    )
                  : ["Excluded items: none matched"]),
              ]
            : []),
          ...(result.reason ? [`Reason: ${result.reason}`] : []),
        ].join("\n"),
    json,
  );
  return result.outcome === "success" ? 0 : result.outcome === "timeout" ? 3 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const wantsJson = jsonRequested(argv);
  try {
    const args = [...argv];
    let json = false;
    let projectDirectory: string | undefined;
    while (args[0]?.startsWith("--")) {
      const flag = args.shift();
      if (flag === "--help") {
        output(HELP.trimEnd(), false);
        return 0;
      }
      if (flag === "--json") json = true;
      else if (flag === "--project-dir") projectDirectory = valueAfter(args, flag);
      else throw new UsageError(`Unknown option: ${flag}`);
    }

    const command = args.shift();
    if (!command) throw new UsageError("Missing command");
    if (command === "help") {
      if (args.length) throw new UsageError("help takes no arguments");
      output(HELP.trimEnd(), false);
      return 0;
    }

    if (command === "github") {
      return await github(args, json);
    }
    if (!["list", "describe", "run"].includes(command)) {
      throw new UsageError(`Unknown command: ${command}`);
    }
    if (args[0] === "--help") {
      output(HELP.trimEnd(), false);
      return 0;
    }
    if (command !== "run") {
      const jsonIndex = args.indexOf("--json");
      if (jsonIndex !== -1) {
        json = true;
        args.splice(jsonIndex, 1);
      }
    }
    if (command === "list" && args.length) throw new UsageError("list takes no arguments");
    if (command === "describe" && !args.length)
      throw new UsageError("describe requires one script or command name");
    if (command === "run" && !args.length) throw new UsageError("run requires a script name");
    if (command === "run" && json)
      throw new UsageError("--json is not supported for run; scripts control their own output");

    const scripts = await discoverScripts({ projectDirectory });
    if (command === "list") {
      const entries = [...scripts, ...builtins];
      output(
        json
          ? entries
          : entries.map((script) => `${script.name}\t${script.description}`).join("\n"),
        json,
      );
      return 0;
    }
    const name = command === "describe" ? args.join(" ") : args.shift()!;
    const builtin =
      command === "describe" ? builtins.find((item) => item.name === name) : undefined;
    if (builtin) {
      output(
        json
          ? builtin
          : [
              `${builtin.name}: ${builtin.description}`,
              `Usage: ${builtin.usage}`,
              "Source: builtin",
              ...builtin.arguments.map((arg) => `${arg.name} (required): ${arg.description}`),
              ...builtin.options.map((option) => `${option.name}: ${option.description}`),
            ].join("\n"),
        json,
      );
      return 0;
    }
    const script = describeScript(scripts, name);
    if (!script) throw new UsageError(`Script not found: ${name}`);
    if (command === "describe") {
      output(
        json
          ? script
          : [
              `${script.name}: ${script.description}`,
              `Entry: ${script.entryPath}`,
              `Source: ${script.source}`,
              ...script.arguments.map(
                (arg) =>
                  `${arg.name}${arg.required ? " (required)" : " (optional)"}: ${arg.description}`,
              ),
            ].join("\n"),
        json,
      );
      return 0;
    }
    if (args[0] === "--") args.shift();
    return await runScript(script, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof UsageError ? 2 : 1;
    console.error(
      wantsJson
        ? JSON.stringify({ error: { type: code === 2 ? "usage" : "failure", message } })
        : `Error: ${message}`,
    );
    return code;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
