# FontAlloy desktop

The Tauri 2 shell hosts the same TypeScript workspace as the [WebApp](../web/README.md). The shell opens native file dialogs, launches the Python sidecar and saves artifacts. Font scanning, priority resolution, metrics and synthesis live in [the core](../core/fontalloy_core/). See [the design](../docs/DESIGN.md) and [the ADRs](../docs/adr/).

## Using the desktop build

On Windows, keep `fontalloy-gui.exe` and `fontalloy.exe` in the same directory. Launch `fontalloy-gui.exe`. The desktop shell starts the service on a private loopback port. You do not need a separate CLI installation.

- Choose on-demand downloads for local use. The choice persists. You can change it in settings.
- Select the English base and the CJK donor. To combine families, select a directory or the relevant files. The desktop directory picker reads the supported files directly inside the directory. Pick the intended family and cut when several are available.
- The grid shows the effective character supplier. A mixed block has no single default assignment. A single-character override takes precedence over a range. The other side can still supply characters missing from the preferred font.
- Scene previews use the output weight selected by the core. Document headings can use a different output slot from the body. Dotted underlines identify fallback characters. Entering custom text moves its preview into view. Clearing it restores the default card order.
- Plain merging preserves each source's proportions after unit conversion. Grid, optical and auto alignment are optional. The width selector has no effect in plain mode.
- The output directory defaults to `Downloads/fontalloy`. Check the report and open the saved font independently before installing it. A TTC viewer can start with a different face from the regular preview. Compare like weights and styles.
- To inspect a single weight or use a viewer that cannot open a large TTC, open the verification report, select the output weight and style, and save that face separately. The initial selection matches the text preview. The app copies the finished face without merging again or changing the saved collection.
- When a face would exceed the glyph limit, the app keeps every selected character and its default appearance. If optional stylistic alternates have to be left out, the saved row says so and the report identifies the affected weights. If the required characters alone exceed the limit, choose a smaller font. An existing output remains intact.
- For both Save and Save As, the desktop shell retrieves the font from its bundled service in bounded chunks. It verifies the SHA-256 digest from the build report before publishing the staged file. An interrupted or mismatched download leaves any previous file intact. If the destination cannot be written, the report stays available and Save As can retry while the service retains the build.

## Build and run

Work from the repository root with Python 3.11+, uv, Node.js, npm, Rust and the platform prerequisites for Tauri 2. Windows builds require the C++ build tools and the WebView2 runtime.

```sh
uv sync --locked
npm --prefix gui ci
npm --prefix gui run build
uv run python scripts/packaged-gate.py
npm --prefix gui run tauri -- build --no-bundle
```

The gate rebuilds a missing or stale PyInstaller sidecar and exercises the frozen executable. It checks a real merge, a grid preview against its saved glyph, worker re-entry, and a family synced from a local release fixture. With the release preview pack staged, it also checks the bundled offline picker. Run the gate again after changing the core, CLI, entry point or bundled data. Rebuild the desktop app after any frontend, Tauri or sidecar change. The Windows portable pair is under `gui/src-tauri/target/release/`.

Use `npm --prefix gui run tauri -- dev` after building the sidecar for interactive desktop development. `npm --prefix gui run dev` starts just the Vite frontend. A browser tab alone has no native dialogs or desktop file saver.

## Catalog packaging and storage

The first run offers automatic download of every family or on-demand downloads. The service uses the original GitHub assets pinned in the [manifest](../assets/fonts.manifest.json). A packaged installation requires no project-hosted font release and no manually staged font files. The app-data cache retains verified sources and extracted faces. The first-run estimate covers both. Local fonts and the bundled name previews work offline.

The [index](../assets/catalog-index.json) contains source sizes and per-file checksums. Each build checks that the index belongs to the current manifest. A distribution build also needs `dist/catalog-previews.zip`. After changing catalog entries, maintainers can regenerate these artifacts with the following commands.

```sh
uv run fontalloy assets fetch
uv run python scripts/build-catalog-index.py
uv run python scripts/build-preview-pack.py
uv run python scripts/packaged-gate.py
```

The [catalog workflow](../.github/workflows/catalog-release.yml) checks the index against freshly verified sources. A checkout without a preview pack can build a development sidecar. It can download fonts, but cannot verify offline name previews. The desktop service reads completion markers at startup, checks files in the background, and verifies selected sources before use.

For isolated Windows acceptance, use an absolute `FONTALLOY_DATA_DIR` to redirect the app cache and WebView profile. Configure a separate output directory in the app as well. The override does not redirect Downloads. Keep real user caches and installed fonts out of test fixtures.

## Tests

Run `uv run pytest` for the Python tests and `cargo test --manifest-path gui/src-tauri/Cargo.toml --lib` for the native file writer. For the browser suites, install Chromium through Playwright and keep the workspace virtual environment on PATH. The UI uses a real `fontalloy serve` process. Set `FONTALLOY_SERVE_BIN` and `FONTALLOY_PYTHON` to absolute paths if needed.

The [component suite](../.github/workflows/gui-e2e.yml) uses a fixture directory named by `FONTALLOY_DEV_FONT_DIR` containing `JetBrainsMonoNerdFont-Regular.ttf` and `MapleMonoCN-Regular.ttf`. The latter is the pinned Maple Mono NF-CN Regular face under its test name. Set `PLAYWRIGHT_DEV_PORT` to an unused port. From `gui/` run the following commands.

```sh
npx playwright install chromium
npm run test:e2e -- --workers=2
npm run test:e2e -- --config playwright.journey.config.ts
```

The separate journeys use `FONTALLOY_RUN_ASSETS`, which defaults to `assets/`. Its `fonts/` directory must contain the fetched JetBrains Mono Nerd Font cut and the Maple Mono NF and NF-CN faces. `FONTALLOY_DEV_CATALOG_CACHE` can point to the local development catalog cache. Run the [WebApp](../web/README.md) suite and its separate journey for the shared workspace too. The journey verifier reopens every face of the downloaded output, checking actual source outlines, advances and line metrics.

## Desktop acceptance after browser tests

The [packaged Linux test](../.github/workflows/desktop-smoke.yml) runs the application extracted from a Debian bundle under Xvfb. WebdriverIO selects two local Regular files, saves to the default Downloads directory, clicks the window close control and reopens only the resulting TTF in another profile. The test compares the live terminal screenshots, checks glyph positions and pixels at four sizes and waits for the frozen service to clean up on both exits. A separate fontTools check compares every saved character against its source. The driver and its dependencies live in `desktop-smoke/` and stay out of the application.

Follow the workflow for the Linux prerequisites and commands. To stage the same fixtures offline, run `uv run python gui/scripts/stage-real-fonts.py <test-directory> --archives <archive-directory>` from the repository root with the pinned JetBrainsMono and MapleMono-NF-CN ZIPs. Use a new test directory. The complete desktop acceptance run also covers the following cases.

1. Start the packaged executable with an isolated profile. Choose on-demand mode and verify local selection without a successful catalog download.
2. Pick two real single-weight files. Compare mixed text in the terminal and document previews. Add a known missing character and check the fallback indicator.
3. Save the TTF and open it in a separate font viewer. Start a fresh workspace and load only the output. Verify both scripts, the baseline and character spacing with the same sample.
4. Repeat with a family containing regular, bold and italic faces. Check the report, reopen the TTC and inspect each face. Confirm that previously selected fonts cannot cover up a missing glyph in the saved result.
5. Confirm that cancellation and an existing output file leave the original file intact. Close the app and check that its sidecar exits.

## Code map

| Area | Responsibility |
| --- | --- |
| `src/ui/` and [the kit](src/kit/README.md) | Split workspace, pickers, grid, scene cards, settings and build report |
| `src/precedence/` | Typed rule editing, requests to the core, compressed run lookup |
| `src/fonts/` and `src/catalog/` | Per-face URL registration, catalog state, inline download progress |
| `src/service/` and `src/recipe/` | Service discovery, recipe serialization, submission, polling and reports |
| `src/platform/` | Desktop and web file access, configuration and saving |
| `src-tauri/src/` | Process lifetime, dialogs, per-build save destinations and atomic writes |
| `scripts/` | Fixture generation, sidecar freezing, smoke tests and output verification |
