export type WatchItem = {
  name: string;
  state: "pending" | "success" | "failure";
  status: string;
  conclusion?: string;
  url?: string;
  startedAt?: string;
  completedAt?: string;
  workflowName?: string;
};

export type WatchResult = {
  outcome: "success" | "failure" | "timeout";
  items: WatchItem[];
  excludedItems: WatchItem[];
  excludedNames: string[];
  headSha?: string;
  reason?: string;
};

export type WatchDependencies = {
  run?: (args: string[], timeoutMs: number) => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type WatchOptions = {
  repo?: string;
  exclude?: string[];
  timeoutMs?: number;
  intervalMs?: number;
  onUpdate?: (items: WatchItem[]) => void;
  dependencies?: WatchDependencies;
};

export type PullRequestWatchOptions = WatchOptions & {
  require?: string[];
  stabilityMs?: number;
};

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 10 * 1000;
const DEFAULT_STABILITY_MS = 30 * 1000;
const MAX_COMMAND_MS = 30 * 1000;
const SUCCESS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PENDING = new Set([
  "EXPECTED",
  "PENDING",
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "REQUESTED",
  "ACTION_REQUIRED_PENDING",
  "STARTUP_FAILURE_PENDING",
]);

async function runGh(args: string[], timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const process = Bun.spawn(["gh", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      signal: controller.signal,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
      process.exited,
    ]);
    if (controller.signal.aborted) throw new Error("gh command timed out");
    if (exitCode !== 0)
      throw new Error(`gh ${args[0]} failed: ${stderr.trim() || `exit ${exitCode}`}`);
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Unexpected gh JSON response");
  return value as Record<string, unknown>;
}

function parseItem(value: unknown): WatchItem {
  const item = object(value);
  const name = string(item.name) || string(item.context);
  if (!name) throw new Error("GitHub check or job has no name");
  const status = (string(item.status) || string(item.state)).toUpperCase();
  const conclusion = string(item.conclusion).toUpperCase();
  // Legacy commit statuses use state; check runs and jobs use status/conclusion.
  let state: WatchItem["state"];
  if (status === "COMPLETED") {
    state = conclusion ? (SUCCESS.has(conclusion) ? "success" : "failure") : "pending";
  } else if (PENDING.has(status) || !status) {
    state = "pending";
  } else if (SUCCESS.has(status)) {
    state = "success";
  } else {
    state = "failure";
  }
  return {
    name,
    state,
    status,
    ...(conclusion ? { conclusion } : {}),
    ...(string(item.detailsUrl) || string(item.targetUrl) || string(item.url)
      ? { url: string(item.detailsUrl) || string(item.targetUrl) || string(item.url) }
      : {}),
    ...(string(item.startedAt) ? { startedAt: string(item.startedAt) } : {}),
    ...(string(item.completedAt) ? { completedAt: string(item.completedAt) } : {}),
    ...(string(item.workflowName) ? { workflowName: string(item.workflowName) } : {}),
  };
}

type Snapshot = {
  items: WatchItem[];
  excludedCandidates?: WatchItem[];
  complete: boolean;
  failed?: boolean;
  requireItems?: boolean;
  missingJobs?: string[];
  missingChecks?: string[];
  headSha?: string;
};

async function watch(
  args: string[],
  read: (response: Record<string, unknown>) => Snapshot,
  options: WatchOptions,
  stabilityMs = 0,
): Promise<WatchResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    !Number.isFinite(intervalMs) ||
    intervalMs <= 0
  ) {
    throw new Error("timeoutMs and intervalMs must be positive finite numbers");
  }
  const run = options.dependencies?.run ?? runGh;
  const now = options.dependencies?.now ?? Date.now;
  const sleep =
    options.dependencies?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + timeoutMs;
  const excludedNames = [...(options.exclude ?? [])];
  const excluded = new Set(excludedNames);
  let items: WatchItem[] = [];
  let excludedItems: WatchItem[] = [];
  let headSha: string | undefined;
  let stableSince: number | undefined;
  let stableSignature: string | undefined;
  let missingChecks: string[] = [];
  const result = (outcome: WatchResult["outcome"], reason?: string): WatchResult => ({
    outcome,
    items,
    excludedItems,
    excludedNames,
    ...(headSha ? { headSha } : {}),
    ...(reason ? { reason } : {}),
  });
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0)
      return result(
        "timeout",
        missingChecks.length
          ? `Required checks not reported: ${missingChecks.join(", ")}`
          : undefined,
      );
    let text: string;
    try {
      text = await run(args, Math.min(remaining, MAX_COMMAND_MS));
    } catch (error) {
      if (now() >= deadline) return result("timeout");
      throw error;
    }
    if (now() >= deadline) return result("timeout");
    let data: Record<string, unknown>;
    try {
      data = object(JSON.parse(text));
    } catch {
      throw new Error("Invalid JSON response from gh");
    }
    const snapshot = read(data);
    if (snapshot.headSha) {
      if (headSha && headSha !== snapshot.headSha)
        return result(
          "failure",
          `Pull request head changed from ${headSha} to ${snapshot.headSha}`,
        );
      headSha = snapshot.headSha;
    }
    missingChecks = snapshot.missingChecks ?? [];
    items = snapshot.items.filter((item) => !excluded.has(item.name));
    excludedItems = (snapshot.excludedCandidates ?? snapshot.items).filter((item) =>
      excluded.has(item.name),
    );
    options.onUpdate?.(items);
    if (
      items.some((item) => item.state === "failure") ||
      snapshot.failed ||
      (snapshot.complete && snapshot.requireItems && items.length === 0 && !missingChecks.length)
    ) {
      const reason = snapshot.missingJobs?.length
        ? `Requested jobs not reported: ${snapshot.missingJobs.join(", ")}`
        : snapshot.complete && snapshot.requireItems && items.length === 0
          ? "No checks or jobs remain in the effective selection"
          : undefined;
      return result("failure", reason);
    }
    if (
      snapshot.complete &&
      !missingChecks.length &&
      items.every((item) => item.state === "success")
    ) {
      if (!stabilityMs) return result("success");
      const signature = JSON.stringify(items.map((item) => JSON.stringify(item)).sort());
      if (signature !== stableSignature) {
        stableSignature = signature;
        stableSince = now();
      } else if (stableSince !== undefined && now() - stableSince >= stabilityMs) {
        return result("success");
      }
    } else {
      stableSignature = undefined;
      stableSince = undefined;
    }
    const delay = Math.min(intervalMs, deadline - now());
    if (delay > 0) await sleep(delay);
  }
}

function repoArgs(repo?: string): string[] {
  return repo ? ["--repo", repo] : [];
}

/** Watch PR checks. An empty rollup waits; excluding every reported check fails. */
export function watchPullRequestChecks(
  pr: string | number,
  options: PullRequestWatchOptions = {},
): Promise<WatchResult> {
  if (!String(pr).trim()) throw new Error("A pull request number, URL, or branch is required");
  const required = [...new Set(options.require ?? [])];
  if (required.some((name) => !name.trim()))
    throw new Error("Required check names cannot be empty");
  if (required.some((name) => options.exclude?.includes(name)))
    throw new Error("A required check cannot also be excluded");
  const stabilityMs = options.stabilityMs ?? DEFAULT_STABILITY_MS;
  if (!Number.isFinite(stabilityMs) || stabilityMs <= 0)
    throw new Error("stabilityMs must be a positive finite number");
  return watch(
    ["pr", "view", String(pr), ...repoArgs(options.repo), "--json", "headRefOid,statusCheckRollup"],
    (data) => {
      if (!Array.isArray(data.statusCheckRollup))
        throw new Error("GitHub did not return a check rollup");
      const headSha = string(data.headRefOid);
      if (!/^[a-f\d]{40}$/i.test(headSha))
        throw new Error("GitHub did not return a valid pull request head SHA");
      const items = data.statusCheckRollup.map(parseItem);
      return {
        items,
        headSha,
        missingChecks: required.filter((name) => !items.some((item) => item.name === name)),
        complete: data.statusCheckRollup.length > 0,
        requireItems: true,
      };
    },
    options,
    stabilityMs,
  );
}

/**
 * Watch a workflow run, or only the exact job names supplied in jobs.
 * With jobs or exclusions, success can be returned before the run finishes.
 * Jobs GitHub has not reported yet cannot be included in that result.
 * Filtered watches use job outcomes, not the overall run conclusion.
 * A missing requested job fails once the run completes. With filters and
 * no jobs reported, wait for a job or run completion; an empty effective
 * selection fails. An unfiltered completed successful empty run succeeds.
 */
export function watchWorkflowRun(
  runId: string | number,
  options: WatchOptions & { jobs?: string[] } = {},
): Promise<WatchResult> {
  if (!/^\d+$/.test(String(runId)) || String(runId) === "0")
    throw new Error("A numeric workflow run ID is required");
  const selectingJobs = (options.jobs?.length ?? 0) > 0;
  const wanted = new Set((options.jobs ?? []).filter((name) => !options.exclude?.includes(name)));
  return watch(
    ["run", "view", String(runId), ...repoArgs(options.repo), "--json", "status,conclusion,jobs"],
    (data) => {
      if (!Array.isArray(data.jobs)) throw new Error("GitHub did not return workflow jobs");
      const all = data.jobs.map(parseItem);
      const items = selectingJobs ? all.filter((item) => wanted.has(item.name)) : all;
      const missingJobs = [...wanted].filter((name) => !all.some((item) => item.name === name));
      const found = missingJobs.length === 0;
      const status = string(data.status).toUpperCase();
      const conclusion = string(data.conclusion).toUpperCase();
      const runComplete = status === "COMPLETED" && !!conclusion;
      const failed =
        runComplete &&
        (!found || (!selectingJobs && !options.exclude?.length && !SUCCESS.has(conclusion)));
      if (selectingJobs) {
        return {
          items,
          excludedCandidates: all,
          complete: found && (wanted.size > 0 || all.length > 0 || runComplete),
          failed,
          requireItems: true,
          missingJobs: runComplete ? missingJobs : [],
        };
      }
      if (options.exclude?.length)
        return { items, complete: all.length > 0 || runComplete, failed, requireItems: true };
      return { items, complete: runComplete, failed };
    },
    options,
  );
}
