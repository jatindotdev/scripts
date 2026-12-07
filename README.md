# Scripts

A local-first catalog of reusable scripts for people and coding agents. Scripts
are trusted local code, not sandboxed plugins.

## Requirements

- [Bun](https://bun.com/) on `PATH`.
- [GitHub CLI](https://cli.github.com/) for GitHub commands. Authenticate `gh`
  with access to the repository before watching checks.

## Install the CLI

Clone this repository, then run:

```sh
./install.sh
scripts --help
```

The installer links `scripts` in `~/.local/bin` to this clone. It creates the
directory if needed and reports how to add it to `PATH` if it is not already
there. It never changes shell configuration or overwrites an existing command.
Re-running it for the same clone is safe.

Use `./install.sh --bin-dir "/path/to/bin"` or set `SCRIPTS_BIN_DIR` to choose
another directory. The flag takes precedence. Bun must remain on `PATH`, and
the clone must remain in place: moving or deleting it breaks the link. To
uninstall, remove the `scripts` symlink from the chosen bin directory.

## Run from the source tree

```sh
bun install --frozen-lockfile
bun src/cli.ts --help
bun src/cli.ts list --json
```

## Watch GitHub

```sh
bun src/cli.ts github pr watch 123 --repo owner/repo --require "Build" --require "Test" --exclude "Preview"
bun src/cli.ts github run watch 123456 --repo owner/repo --job "Test"
bun src/cli.ts --json github pr watch 123 --timeout 600 --interval 10
```

`--require`, `--exclude` and `--job` are repeatable and use exact, case-sensitive names.
For PR watches, each required name must appear before success. All non-excluded
checks, including duplicates, must succeed. A name cannot be both required and
excluded. A missing required name waits until the watch times out.

PR watches pin the head SHA on the first poll and fail if it changes. They wait
for the same successful included check set across polls for 30 seconds before
returning success. Use `--stability SECONDS` to change this positive window.
Changes to the included checks or a pending check reset the window. The timeout
includes this period; set it long enough to cover the stability window.
The watcher polls GitHub. A filtered success is not a statement that branch
protection is satisfied. Checks and jobs can appear after a snapshot is read;
even with required names and a stability window, no polling client can know
whether more checks will appear in the future. A head change between the final
poll and the result also cannot be detected.
Filtered workflow watches use the selected jobs' outcomes, not the overall run
conclusion, and may finish before the run does. If all reported checks or all
selected jobs are excluded, the watch fails rather than reporting success.
An exclusion matches every check or job with that exact name, including
duplicates.

Use `list --json` and `describe github pr watch --json` to discover built-in
commands and their options. Exit codes are `0` for success, `1` for failure,
`2` for invalid usage, and `3` for watch timeout. Scripts return their own exit
codes. JSON errors are written to standard error.

For GitHub downloads and reads, use the existing `gh` commands rather than a
wrapper: `gh release download` for release assets, `gh run download` for
workflow artifacts, and `gh api` for GitHub API data.

## Add a local script

Place a JSON manifest and its Bun script in
`~/.config/scripts/`:

```json
{
  "name": "hello",
  "description": "Greet a person",
  "entry": "hello.ts",
  "arguments": [{ "name": "person", "description": "Person to greet", "required": true }]
}
```

```ts
// hello.ts
console.log(`Hello, ${process.argv[2] ?? "world"}!`);
```

```sh
bun src/cli.ts describe hello --json
bun src/cli.ts run hello -- Ada
```

Manifests are discovered without executing scripts. Arguments in the manifest
are documentation: each script is responsible for parsing and validating its
own arguments. `run` forwards arguments directly, without a shell; it inherits
the current working directory, environment and standard streams.

Use `--project-dir DIR` before the command to include another directory of
manifests. Names must be unique across both directories; duplicates fail rather
than silently overriding a script. Manifest and entry paths must resolve inside
their catalog directory. A missing catalog directory is treated as empty.

Discovery does not make a script safe. Running one gives it the same access as
the caller, including environment variables and credentials. Review code before
adding or running it. There is no remote installer or automatic update mechanism.

## Development

```sh
bun test
bun run typecheck
```
