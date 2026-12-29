# Desktop runtime distribution

The desktop installer contains the same Node sidecar, static Vite output and version-pinned Chromium as before. Build-time esbuild now writes only the import closure of `server/index.ts`, plus the capture/browser/extract entry points used by acceptance probes. Only the locked `playwright`, `playwright-core`, and `fflate` distributions remain under runtime `node_modules`. The full package metadata, lockfile, notices and license text remain in the installer; `legal/desktop-runtime-inventory.json` identifies actual resolved package versions from the bundle graph.

## Validate

```sh
pnpm install --frozen-lockfile
pnpm build
node scripts/test-desktop-runtime.mjs
node scripts/test-desktop-browser-component.mjs
pnpm desktop:prepare
```

The isolated smoke test creates a staged runtime outside the checkout with no Chromium files, and exercises sidecar startup, bootstrap authentication, Markdown import and retrieval, portable ZIP export and import preview, bundled HTML extraction/static capture, and graceful shutdown. The existing native release smoke tests still exercise real bundled Chromium and process lifecycle. Browserless validation is **not** a public browserless build or proof of native packaging.

## Separate browser component (developer staging)

```sh
ZHIYE_BROWSER_COMPONENT_OUTPUT=/absolute/path/to/component pnpm desktop:prepare
```

The output is the exact same browser tree from the pinned Playwright build, separate from the app resources. `runtime/legal/browser-component.json` records platform, architecture, Playwright version, Chromium revision, every path, length, SHA-256 and executability. To test a thin staging copy, copy the prepared runtime elsewhere, remove only the synthetic copy's `browsers` directory, and hydrate it using `hydrateBrowserStage(runtime, component)` exported from `scripts/desktop-browser-component.mjs`. The expected manifest must originate from the trusted app build, not the component payload; extra, changed, missing or symlink files fail closed, and existing browser directories are never overwritten.

The default installer **still includes** Chromium and remains fully offline. This separation is preparation for future component-based releases: before enabling public thin installers, add a signed platform manifest, authenticated acquisition/install UI, revision-keyed per-user cache outside portable DATA, atomic install and rollback, and native signing/runtime tests. In particular, macOS signing can change executable bytes after staging; the manifest here validates the pre-sign staging payload, not final signed assets. Never auto-download an unverified executable or disable sandbox/SSRF protection. A first-time or offline user must retain access to local Markdown features; a missing dynamic-capture engine needs a clear availability state and recovery path. Do not infer installer size savings from uncompressed stage measurements.
