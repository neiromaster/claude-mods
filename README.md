# Claude Mods

A marketplace for Claude Code mods. [Quick Buttons](quick-buttons/README.md) adds configurable prompt buttons, a settings pane and a completion sound.

See the [Quick Buttons changelog](quick-buttons/CHANGELOG.md) for breaking changes and [update instructions](quick-buttons/README.md#update).

## Check a working copy

Use Git and Node.js 24 LTS with npm on macOS or Linux. From the repository root:

```sh
npm ci
npm run check
```

`npm ci` installs the development tools, including a pinned Claude Code CLI. Keep optional dependencies and the CLI install script enabled. You don't need a global CLI, an API key or a model session. The mods themselves don't depend on these npm packages.

GitHub Actions runs the same commands for pull requests targeting `main` and pushes to `main`. The `quality` job runs the checker tests, parses tracked and new non-ignored JSON files, validates local Draft 7 schemas and their data, validates the marketplace, then validates and tests each mod. Run it in a trusted checkout: mod tests execute code.

The check fails on TypeScript errors reported as warnings by `claude plugin validate`, even when the CLI exits successfully. It does not run a separate `tsc` check. Metadata warnings such as a missing author or icon remain visible but don't block the job.

## Verify the Quick Buttons upgrade

After `npm ci`, run `node scripts/check-upgrade.mjs` in a trusted checkout
with full Git history (including `9f0ffd3`, `b1d4583`, `7cbf7cd` and `60e2d5f`).
This separate release check requires `sandbox-exec` on macOS or `unshare` with user and network
namespaces enabled on Linux. Use an unmanaged test machine. Temporary profiles
do not isolate machine policy. The check stops if it detects local managed
settings files or cannot start the sandbox. It never disables policy.

The check builds a temporary Git marketplace from historical snapshots and
an explicit list of current files, including uncommitted changes. It uses
throwaway profiles and a local Git remote, without fetching missing history.
It checks that an unchanged version leaves the old installation in place,
then verifies the upgrade, a repeat update and a fresh install against the
candidate bytes and confirms that the plugin is enabled. It does not open a model session or test the transfer of a
real user's settings. Plugin tests cover older settings with synthetic data.

## Add a mod

1. Create a directory with `.claude-plugin/plugin.json` and at least one `*.test.ts` or `*.test.tsx` file using `claude-code/testing`.
2. Add the mod to `plugins` in [.claude-plugin/marketplace.json](.claude-plugin/marketplace.json). Use a repository-relative `source` such as `./my-mod`. External sources and symlinks are not supported.
3. For JSON data with a schema, use a relative `$schema` pointing to a local `*.schema.json` file. The checker does not download schemas. Quick Buttons requires both its buttons and locales data/schema pairs.
4. Run `npm run check` before opening a pull request.
