# Plastic Memories

> A context-management plugin for DeepSeek Harness (DSH): the model-visible context is a re-shapable projection of an immutable session log.

**English** · [中文](README.zh.md)

---

## What it does

Plastic Memories lets a model edit how its own past appears in the current context — without deleting anything.

- **Plasticize** — replace or hide a range of units (an assistant message plus its tool results). The session log keeps every original message; only the visible projection changes.
- **Generations** — every successful write freezes the current context and starts a new logical generation. Any past generation can be read back by number.
- **Safety zone** — users can lock units so the model cannot reshape them; touching one fails loudly.
- **Auto-hide** — after a successful write, earlier noise units (failed calls, successful `letter` / `retrospect`) are collapsed automatically.

## Status

- Version **0.50.86**, experimental; no stable release yet.
- Works with any preset (the tools are registered globally).
- Written in plain JavaScript, no runtime dependencies.

## Install

```bash
# from a built tarball
dsh plugin --profile <profile> add file:/path/to/dist/dsh-plugin-plastic-memories-h0-0.50.86.tgz

# or from a staged checkout
./install-pm.sh stage
dsh plugin --profile <profile> add link:/path/to/staged/dsh-plugin-plastic-memories-h0
```

The plugin is locally developed software, so it is not declared in `dependence.json`. The shared links directory (`$LINKS`) is maintained by the user; agents never create entries there. If you want a stable entry point, create it yourself:

```bash
ln -sfn /path/to/staged/dsh-plugin-plastic-memories-h0 /var/data/dsh-workspace-Flatpak/additionalWritableRoots/links/dsh-plugin-plastic-memories-h0
```

`cordis.patch.yml` is intentionally empty: installing the package never injects a plugin row into any profile. Add `dsh-plugin-plastic-memories-h0` to your profile's plugin assembly and restart. This version ships no Web client half.

## The three tools

| Tool | Purpose | Shape |
|---|---|---|
| `plasticize` | reshape the current context | `{ ops: [{ positions, new_text, lock_this? }] }` |
| `retrospect` | read a generation (read-only) | `{ generation, messages_position?, letters_position?, head?, tail? }` |
| `letter` | leave a note for future generations | `{ text }` |

```js
// replace unit 6, hide units 7–9, in one write
plasticize({
  ops: [
    { positions: "unit 6", new_text: "condensed summary" },
    { positions: "unit 7 to 9" }
  ]
})
```

A write lands at the next submission boundary, not at call time; a rejected write leaves a notice instead of failing silently.

## Repository layout

```text
pm-h0/            runtime source (index, engine, units, unitops, retrospect, …)
dist/             built tarballs
THEORY.md         design theory (English)
THEORY.zh.md      design theory (Chinese)
```

## Documentation

**Theory**

- [Design theory (English)](THEORY.md)
- [设计理论（中文）](THEORY.zh.md)

**Engineering**

- [Plugin README](pm-h0/README.md) — install, tools, write protocol, limits
- [CONTRACT.md](pm-h0/CONTRACT.md) — selector grammar, tool/command contracts, invariants
- [Changelog](pm-h0/CHANGELOG.md)

## Tests

```bash
cd pm-h0
pnpm install    # install test-host packages from pnpm-lock.yaml (link: to shared npm-base)
pnpm test       # 6 suites, 290 assertions
```

Test dependencies are declared by the project's own `package.json` + `pnpm-lock.yaml` and installed in `pm-h0/node_modules`; `DSH_CHECKOUT` and npx caches are no longer used.

## License

MIT — see [LICENSE](LICENSE).
