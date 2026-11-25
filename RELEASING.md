# Releasing sitelooper

sitelooper is published in five places. A new CLI version has to reach the first four, in
this order: each one points at the npm package, so npm goes first.

| Where | What it holds | Who can do it |
|---|---|---|
| npm (`sitelooper`) | the CLI and MCP server | you (npm asks for an OTP) |
| MCP registry (`io.github.restspace/sitelooper`) | `server.json`, pointing at the npm version | you or Claude, after `mcp-publisher login github` |
| Claude Code plugin: `restspace/sitelooper-plugin` | a copy of `plugin/` | Claude (git push) |
| Glama (`glama.ai/mcp/servers/restspace/sitelooper`) | a build of the `Dockerfile` | you (Glama web UI) |
| Claude plugin directory | the plugin, from this repo's `plugin/` | you (claude.ai/directory/manage) |

Curated lists (awesome-playwright, awesome-testing, awesome-mcp-servers) link to the repo, so a
release needs nothing there.

## 1. Bump the version pins

Set the new version `X.Y.Z` in:

- `package.json` (`npm version X.Y.Z --no-git-tag-version` also updates `package-lock.json`)
- `server.json`: both `version` and `packages[0].version`
- `Dockerfile`: `npm install -g sitelooper@X.Y.Z`
- every `sitelooper@X.Y.Z` in `README.md`, `docs/mcp.md`, `plugin/README.md` and the three
  `plugin/skills/*/SKILL.md`
- the skills' minimum version ("X.Y.Z or later", "below X.Y.Z"): only when the skills need a
  feature from this release
- `plugin/.claude-plugin/plugin.json` `version`: bump it whenever anything under `plugin/`
  changed. It is the plugin's own version, so it can run ahead of the CLI's.

Then check:

```
node scripts/check-release-versions.mjs
```

It fails on any pin that doesn't match `package.json`, and on a `server.json` description
longer than the registry's 100-character limit.

In `CHANGELOG.md`, rename `## Unreleased` to `## X.Y.Z (YYYY-MM-DD)` and start a new empty
`## Unreleased` above it.

## 2. Test, commit, tag

```
npm run build
npm test
git commit -am "Release X.Y.Z"
git tag vX.Y.Z
git push origin main vX.Y.Z
```

## 3. npm

npm asks for a one-time password, so you have to run this yourself (in Claude Code, type it
with a leading `!`):

```
npm publish --otp=<code>
```

The registry takes a few minutes to show the new version. Check with `npm view sitelooper version`.

## 4. MCP registry

```
mcp-publisher publish
```

Run it from the repo root once npm shows the new version, because the registry checks that the
npm package exists. If the login has expired, run `mcp-publisher login github` first and sign in
as `restspace`. Check the result:

```
curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=sitelooper"
```

The new version should have `isLatest: true`.

`mcp-publisher` lives in `C:\Users\james\.local\bin`. To update it, download the
`mcp-publisher_windows_amd64.tar.gz` asset from the latest
[modelcontextprotocol/registry release](https://github.com/modelcontextprotocol/registry/releases).

## 5. Plugin marketplace repo

Do this whenever `plugin/` changes, even without a CLI release:

```
node scripts/sync-plugin-marketplace.mjs
cd ../sitelooper-plugin
git add -A
git commit -m "Plugin <plugin.json version> (sitelooper X.Y.Z)"
git push
```

Users with the marketplace added get the update when Claude Code refreshes it, or with
`/plugin marketplace update sitelooper`.

## 6. Glama

Glama doesn't rebuild on new commits or tags, so each release is made by hand:

1. Open https://glama.ai/mcp/servers/restspace/sitelooper/admin/dockerfile while signed in
   with GitHub as `restspace`.
2. Make sure the build matches this repo's `Dockerfile`: `npm install -g sitelooper@X.Y.Z`
   as the build step, and `sitelooper mcp` as the command. No environment variables are
   needed; the server starts and lists its tools without an API key.
3. Click **Deploy** and wait for the build test to pass.
4. Click **Make Release**, enter `X.Y.Z` and the changelog's headline, then
   **Create & Publish Release**.

The score badge is at `https://glama.ai/mcp/servers/restspace/sitelooper/badges/score.svg`.

## 7. Claude plugin directory

The directory listing was submitted from this repo, path `plugin`. At
claude.ai/directory/manage, check whether it shows the new `plugin.json` version. If it
doesn't pick it up on its own, submit the update there.

## 8. Afterwards

- Record the plugin's install count with `node scripts/record-repo-traffic.mjs --report`.
  The daily task (`scripts/register-traffic-task.ps1`) saves it automatically.
- If the release changes what sitelooper is or does, update the one-line descriptions in
  `package.json`, `server.json`, `plugin/.claude-plugin/plugin.json`, the plugin repo's README,
  and the GitHub repo description.
