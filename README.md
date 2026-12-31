# FontAlloy

FontAlloy combines an English coding font and a CJK font into one installable font. Use it to keep a Latin typeface's punctuation, spacing and programming symbols while adding glyphs it lacks. The desktop app and the [WebApp](web/README.md) use the same preview workspace and the same Python engine as the CLI.

## Try a pair locally

1. Start the [desktop app](gui/README.md). The on-demand option skips the initial catalog download. Local files work offline.
2. Pick the English base and a CJK donor. Choose individual files for a single weight, or select matching families to include multiple weights. A collection can contain more than one family.
3. Inspect characters in the grid and try your own text in the scene preview. A dotted underline marks a character displayed by system fallback. The output cannot supply that character at the displayed weight.
4. Keep plain merging for the fonts' original proportions. Change an individual character or range only if you want a different supplier. Give the output a new family name and run the build.
5. Open the saved file independently. For a collection, compare the same weight and style. A font viewer can start on the lightest face while the workspace initially shows the face closest to regular.

The desktop app saves to `Downloads/fontalloy` by default. You can change the directory in settings or choose Save As for a finished build. For a collection, the verification report also lets you save an individual weight and style from the finished file. Installing the result is a separate action.

## Build with the CLI

Use Python 3.11 or later and [uv](https://docs.astral.sh/uv/). Run these commands at the repository root.

```sh
uv sync --locked
uv run fontalloy build --help
```

Save the following as `pair.yaml` next to your two font files, replacing the example filenames.

```yaml
base: English-Regular.ttf
donors:
  - Chinese-Regular.ttf
output:
  family: MyPair
  format: ttf
```

```sh
uv run fontalloy build pair.yaml
```

The command writes `pair.ttf`, `pair.report.json` and `pair.report.html`. The reports include coverage, rule provenance, borrowed weights and metrics. For multi-face inputs use `output.format: ttc` or select one slot with `weights: [{weight: 400}]`. The GUI selects TTF for one face and TTC for a collection automatically. The CLI defaults to TTF. WOFF2 also requires a single slot.

## How the merge works

- A character rule takes priority over a custom range, which takes priority over a language preset. Within one layer the last applicable rule wins. A font missing the character cannot replace a font that has it. The default order is base first, then donors in declaration order.
- Plain mode converts units per em and preserves source advances. The optional grid, optical and auto modes scale around the shared baseline. The width setting applies only in these modes. The [flagship recipe](recipes/chhsich-zh-cn.yaml) explicitly requests grid alignment.
- The default matrix includes weights from both inputs within the styles available in the base. A missing face borrows the nearest weight in the matching style when possible. A tie picks the lighter face. No outlines are interpolated.
- TTF, OTF, TTC and WOFF2 sources pass through the [core](core/). CFF outlines are converted to TrueType as needed. Variable inputs produce static instances. The default output family is `ChHsich`.

See the [design](docs/DESIGN.md), [glossary](GLOSSARY.md), [architecture decisions](docs/adr/) and [official recipes](recipes/README.md) for details.

## Catalog and development

The [manifest](assets/fonts.manifest.json) pins source artifacts, checksums and license files. Complete fonts stay out of git. To fetch only the families used in a local experiment, pass `--family` once per family.

```sh
uv run fontalloy assets fetch --family JetBrainsMono --family MapleMono
uv run fontalloy build recipes/chhsich-zh-cn.yaml --output dist/ChHsich.ttf
```

The desktop service automatically downloads original files from the authors' GitHub repositories. The first run offers full or on-demand downloads. No catalog release or mirror is required. The [catalog workflow](.github/workflows/catalog-release.yml) verifies the [index](assets/catalog-index.json) against the pinned files without publishing fonts. See [ADR-0012](docs/adr/0012-upstream-catalog-downloads.md) for the source and repair rules.

Run `uv run pytest` for the core and CLI suite. See the [desktop guide](gui/README.md) for Playwright, native packaging and manual verification, and the [web guide](web/README.md) for static builds and service discovery.

## License

The tool uses the [AGPL-3.0 license](LICENSE). Each output font follows its source fonts' licenses. Check the [third-party notices](THIRD-PARTY-NOTICES.md) and the individual licenses before distribution.

The [storefront](https://github.com/ChHsiching/chhsich-nerd-font) hosts the presentation site and released font binaries.
