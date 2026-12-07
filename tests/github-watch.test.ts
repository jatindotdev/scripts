import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import {
  watchPullRequestChecks,
  watchWorkflowRun,
  type WatchDependencies,
} from "../src/github/watch";

function fake(responses: unknown[]): { dependencies: WatchDependencies; calls: string[][] } {
  let time = 0;
  let index = 0;
  const calls: string[][] = [];
  return {
    calls,
    dependencies: {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      },
      run: async (args) => {
        calls.push(args);
        const response = responses[Math.min(index++, responses.length - 1)];
        return JSON.stringify(
          response && typeof response === "object" && "statusCheckRollup" in response
            ? { headRefOid: "a".repeat(40), ...response }
            : response,
        );
      },
    },
  };
}

describe("GitHub watches", () => {
  test("waits for checks to appear and finish, including legacy statuses", async () => {
    const mock = fake([
      { statusCheckRollup: [] },
      { statusCheckRollup: [{ name: "build", status: "IN_PROGRESS" }] },
      {
        statusCheckRollup: [
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
          { context: "external", state: "SUCCESS", targetUrl: "https://example.com" },
        ],
      },
    ]);
    const result = await watchPullRequestChecks(42, {
      repo: "owner/repo",
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(result.items).toHaveLength(2);
    expect(mock.calls[0]).toEqual([
      "pr",
      "view",
      "42",
      "--repo",
      "owner/repo",
      "--json",
      "headRefOid,statusCheckRollup",
    ]);
    expect(mock.calls).toHaveLength(5);
  });

  test("requires exact names and waits for a stable successful set", async () => {
    const success = (name: string) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" });
    const mock = fake([
      { statusCheckRollup: [success("build")] },
      { statusCheckRollup: [success("build"), success("test-extra")] },
      { statusCheckRollup: [success("build"), success("test")] },
    ]);
    const result = await watchPullRequestChecks(1, {
      require: ["build", "test"],
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(result.headSha).toBe("a".repeat(40));
    expect(mock.calls).toHaveLength(5);
  });

  test("missing required check times out and conflicting filters are rejected", async () => {
    const mock = fake([
      { statusCheckRollup: [{ name: "Build", status: "COMPLETED", conclusion: "SUCCESS" }] },
    ]);
    const result = await watchPullRequestChecks(1, {
      require: ["build"],
      timeoutMs: 25,
      intervalMs: 10,
      stabilityMs: 10,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("timeout");
    expect(result.reason).toContain("build");
    expect(() => watchPullRequestChecks(1, { require: ["x"], exclude: ["x"] })).toThrow(/excluded/);
  });

  test("resets stability for newly appearing checks and pending transitions", async () => {
    const ok = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
    const extra = { name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
    const mock = fake([
      { statusCheckRollup: [ok] },
      { statusCheckRollup: [ok, extra] },
      { statusCheckRollup: [ok, { name: "test", status: "IN_PROGRESS" }] },
      { statusCheckRollup: [extra, ok] },
      { statusCheckRollup: [ok, extra] },
      { statusCheckRollup: [extra, ok] },
    ]);
    const result = await watchPullRequestChecks(1, {
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(mock.calls).toHaveLength(6);
  });

  test.each(["startedAt", "completedAt", "workflowName"] as const)(
    "resets stability when a successful check's %s changes",
    async (field) => {
      const check = {
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://example.com/check",
        startedAt: "2026-12-01T10:00:00Z",
        completedAt: "2026-12-01T10:01:00Z",
        workflowName: "CI",
      };
      const replacement = { ...check, [field]: `${check[field]}-changed` };
      const mock = fake([{ statusCheckRollup: [check] }, { statusCheckRollup: [replacement] }]);
      const result = await watchPullRequestChecks(1, {
        intervalMs: 10,
        stabilityMs: 20,
        dependencies: mock.dependencies,
      });
      expect(result.outcome).toBe("success");
      expect(mock.calls).toHaveLength(4);
      expect(result.items[0]?.[field]).toBe(replacement[field]);
    },
  );

  test("ignores metadata changes for excluded checks", async () => {
    const included = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
    const excluded = {
      name: "preview",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-12-01T10:00:00Z",
    };
    const mock = fake([
      { statusCheckRollup: [included, excluded] },
      { statusCheckRollup: [included, { ...excluded, startedAt: "2026-12-01T11:00:00Z" }] },
    ]);
    const result = await watchPullRequestChecks(1, {
      exclude: ["preview"],
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(mock.calls).toHaveLength(3);
    expect(result.excludedItems[0]?.startedAt).toBe("2026-12-01T11:00:00Z");
  });

  test("fails if head changes and rejects missing head", async () => {
    const ok = [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }];
    const mock = fake([
      { statusCheckRollup: ok },
      { headRefOid: "b".repeat(40), statusCheckRollup: ok },
    ]);
    const result = await watchPullRequestChecks(1, {
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("failure");
    expect(result.reason).toContain("head changed");
    await rejects(
      watchPullRequestChecks(1, {
        dependencies: fake([{ headRefOid: "", statusCheckRollup: ok }]).dependencies,
      }),
      /head SHA/,
    );
  });

  test("late failure and duplicate required checks do not produce success", async () => {
    const ok = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
    const failure = { name: "build", status: "COMPLETED", conclusion: "FAILURE" };
    const mock = fake([{ statusCheckRollup: [ok] }, { statusCheckRollup: [ok, failure] }]);
    expect(
      (
        await watchPullRequestChecks(1, {
          require: ["build"],
          intervalMs: 10,
          stabilityMs: 20,
          dependencies: mock.dependencies,
        })
      ).outcome,
    ).toBe("failure");
  });

  test("default PR stability requires 30 seconds and a later poll", async () => {
    const mock = fake([
      { statusCheckRollup: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }] },
    ]);
    const result = await watchPullRequestChecks(1, {
      intervalMs: 10_000,
      timeoutMs: 40_000,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(mock.calls).toHaveLength(4);
  });

  test("a disappearing required check resets the success window", async () => {
    const build = { name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
    const testCheck = { name: "test", status: "COMPLETED", conclusion: "SUCCESS" };
    const mock = fake([
      { statusCheckRollup: [build, testCheck] },
      { statusCheckRollup: [build] },
      { statusCheckRollup: [build, testCheck] },
    ]);
    const result = await watchPullRequestChecks(1, {
      require: ["test"],
      intervalMs: 10,
      stabilityMs: 20,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(mock.calls).toHaveLength(5);
  });

  test("exclusions match whole names, not prefixes", async () => {
    const mock = fake([
      {
        statusCheckRollup: [
          { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
          { name: "test-extra", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      },
    ]);
    const result = await watchPullRequestChecks(1, {
      exclude: ["test"],
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("failure");
    expect(result.items.map((item) => item.name)).toEqual(["test-extra"]);
    expect(result.excludedNames).toEqual(["test"]);
    expect(result.excludedItems.map((item) => item.name)).toEqual(["test"]);
  });

  test("all excluded checks fail, but no reported checks time out", async () => {
    const excluded = fake([{ statusCheckRollup: [{ name: "lint", status: "IN_PROGRESS" }] }]);
    const result = await watchPullRequestChecks(1, {
      exclude: ["lint"],
      dependencies: excluded.dependencies,
    });
    expect(result.outcome).toBe("failure");
    expect(result.reason).toContain("effective selection");
    expect(result.excludedItems.map((item) => item.name)).toEqual(["lint"]);
    const empty = fake([{ statusCheckRollup: [] }]);
    expect(
      (
        await watchPullRequestChecks(1, {
          timeoutMs: 20,
          intervalMs: 10,
          dependencies: empty.dependencies,
        })
      ).outcome,
    ).toBe("timeout");
  });

  test("run watches wait for run completion and allow skipped jobs", async () => {
    const jobs = [
      {
        name: "build",
        status: "completed",
        conclusion: "skipped",
        url: "https://github.com/example/job",
      },
    ];
    const mock = fake([
      { status: "in_progress", conclusion: "", jobs },
      { status: "completed", conclusion: "success", jobs },
    ]);
    expect(
      (await watchWorkflowRun(123, { intervalMs: 10, dependencies: mock.dependencies })).outcome,
    ).toBe("success");
    expect(mock.calls).toHaveLength(2);
  });

  test("job selection waits for missing exact names and ignores other failures", async () => {
    const mock = fake([
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [{ name: "other", status: "COMPLETED", conclusion: "FAILURE" }],
      },
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [
          { name: "other", status: "COMPLETED", conclusion: "FAILURE" },
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
        ],
      },
    ]);
    const result = await watchWorkflowRun(123, {
      jobs: ["build"],
      intervalMs: 10,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(result.items.map((item) => item.name)).toEqual(["build"]);
  });

  test("all excluded jobs fail even if the run is cancelled", async () => {
    const mock = fake([
      {
        status: "COMPLETED",
        conclusion: "CANCELLED",
        jobs: [{ name: "build", status: "COMPLETED", conclusion: "CANCELLED" }],
      },
    ]);
    expect(
      (await watchWorkflowRun(1, { exclude: ["build"], dependencies: mock.dependencies })).outcome,
    ).toBe("failure");
  });

  test("does not wait for excluded pending jobs once observed included jobs finish", async () => {
    const mock = fake([
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "slow", status: "IN_PROGRESS", conclusion: "" },
        ],
      },
    ]);
    const result = await watchWorkflowRun(1, {
      exclude: ["slow"],
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(result.items.map((item) => item.name)).toEqual(["build"]);
  });

  test("filtered jobs determine success even when the completed run failed", async () => {
    const mock = fake([
      {
        status: "COMPLETED",
        conclusion: "FAILURE",
        jobs: [
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "slow", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      },
    ]);
    expect(
      (await watchWorkflowRun(1, { exclude: ["slow"], dependencies: mock.dependencies })).outcome,
    ).toBe("success");
  });

  test("all excluded jobs fail after a job is observed", async () => {
    const mock = fake([
      { status: "QUEUED", conclusion: "", jobs: [] },
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [{ name: "slow", status: "IN_PROGRESS", conclusion: "" }],
      },
    ]);
    expect(
      (
        await watchWorkflowRun(1, {
          exclude: ["slow"],
          intervalMs: 10,
          dependencies: mock.dependencies,
        })
      ).outcome,
    ).toBe("failure");
    expect(mock.calls).toHaveLength(2);
  });

  test("excluded selected jobs do not need to appear", async () => {
    const mock = fake([
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [{ name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
      },
    ]);
    expect(
      (
        await watchWorkflowRun(1, {
          jobs: ["build", "slow"],
          exclude: ["slow"],
          dependencies: mock.dependencies,
        })
      ).outcome,
    ).toBe("success");
  });

  test("reports excluded jobs even when job selection omits them", async () => {
    const mock = fake([
      {
        status: "IN_PROGRESS",
        conclusion: "",
        jobs: [
          { name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "slow", status: "IN_PROGRESS" },
          { name: "other", status: "IN_PROGRESS" },
        ],
      },
    ]);
    const result = await watchWorkflowRun(1, {
      jobs: ["build"],
      exclude: ["slow", "absent"],
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("success");
    expect(result.items.map((item) => item.name)).toEqual(["build"]);
    expect(result.excludedNames).toEqual(["slow", "absent"]);
    expect(result.excludedItems.map((item) => item.name)).toEqual(["slow"]);
  });

  test("timeout reports the latest excluded items and requested names", async () => {
    const mock = fake([
      {
        statusCheckRollup: [
          { name: "build", status: "IN_PROGRESS" },
          { name: "slow", status: "IN_PROGRESS", detailsUrl: "https://example.com/slow" },
        ],
      },
    ]);
    const result = await watchPullRequestChecks(1, {
      exclude: ["slow", "absent"],
      timeoutMs: 10,
      intervalMs: 5,
      dependencies: mock.dependencies,
    });
    expect(result.outcome).toBe("timeout");
    expect(result.items.map((item) => item.name)).toEqual(["build"]);
    expect(result.excludedNames).toEqual(["slow", "absent"]);
    expect(result.excludedItems).toEqual([
      {
        name: "slow",
        state: "pending",
        status: "IN_PROGRESS",
        url: "https://example.com/slow",
      },
    ]);
  });

  test("selected job failure is not masked by a successful run", async () => {
    const mock = fake([
      {
        status: "completed",
        conclusion: "success",
        jobs: [{ name: "build", status: "completed", conclusion: "failure" }],
      },
    ]);
    expect(
      (await watchWorkflowRun(1, { jobs: ["build"], dependencies: mock.dependencies })).outcome,
    ).toBe("failure");
  });

  test("selected successful jobs ignore a failed run", async () => {
    const mock = fake([
      {
        status: "completed",
        conclusion: "failure",
        jobs: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "other", status: "completed", conclusion: "failure" },
        ],
      },
    ]);
    expect(
      (await watchWorkflowRun(1, { jobs: ["build"], dependencies: mock.dependencies })).outcome,
    ).toBe("success");
  });

  test("a completed empty filtered run and all-excluded selection fail", async () => {
    const empty = fake([{ status: "completed", conclusion: "success", jobs: [] }]);
    expect(
      (await watchWorkflowRun(1, { exclude: ["slow"], dependencies: empty.dependencies })).outcome,
    ).toBe("failure");
    const allExcluded = fake([
      {
        status: "in_progress",
        conclusion: "",
        jobs: [{ name: "slow", status: "in_progress", conclusion: "" }],
      },
    ]);
    expect(
      (
        await watchWorkflowRun(1, {
          jobs: ["slow"],
          exclude: ["slow"],
          dependencies: allExcluded.dependencies,
        })
      ).outcome,
    ).toBe("failure");
  });

  test("missing selected jobs fail after run completion and otherwise time out", async () => {
    const done = fake([{ status: "COMPLETED", conclusion: "SUCCESS", jobs: [] }]);
    const result = await watchWorkflowRun(1, {
      jobs: ["missing"],
      dependencies: done.dependencies,
    });
    expect(result.outcome).toBe("failure");
    expect(result.reason).toContain("missing");
    const running = fake([{ status: "IN_PROGRESS", conclusion: "", jobs: [] }]);
    expect(
      (
        await watchWorkflowRun(1, {
          jobs: ["missing"],
          timeoutMs: 10,
          intervalMs: 5,
          dependencies: running.dependencies,
        })
      ).outcome,
    ).toBe("timeout");
  });

  test("a completed successful workflow with no jobs succeeds", async () => {
    const mock = fake([{ status: "COMPLETED", conclusion: "SUCCESS", jobs: [] }]);
    expect((await watchWorkflowRun(1, { dependencies: mock.dependencies })).outcome).toBe(
      "success",
    );
  });

  test("propagates gh and malformed response errors", async () => {
    await rejects(
      watchPullRequestChecks(1, {
        dependencies: {
          run: async () => {
            throw new Error("auth failed");
          },
        },
      }),
      /auth failed/,
    );
    const mock = fake([{ statusCheckRollup: null }]);
    await rejects(watchPullRequestChecks(1, { dependencies: mock.dependencies }), /rollup/);
  });

  test("limits command and sleep to the deadline", async () => {
    let time = 0;
    const limits: number[] = [];
    const result = await watchPullRequestChecks(1, {
      timeoutMs: 25,
      intervalMs: 10,
      dependencies: {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
        run: async (_args, limit) => {
          limits.push(limit);
          return JSON.stringify({ headRefOid: "a".repeat(40), statusCheckRollup: [] });
        },
      },
    });
    expect(result.outcome).toBe("timeout");
    expect(limits).toEqual([25, 15, 5]);
  });
});
