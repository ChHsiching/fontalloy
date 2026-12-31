# Download the pinned fonts from their upstream GitHub repositories

Accepted on 2026-12-31 by owner clarification. This supersedes the default
download origin and republication steps in ADR-0005. ADR-0010 retains the
first-run scope choice. ADR-0011 retains the cache and repair contract.

## Decision

FontAlloy does not host or redistribute the complete catalog. The service
downloads the original GitHub assets specified in `assets/fonts.manifest.json`.
A clean installation must be able to download a family without a FontAlloy
release, a local mirror, or a user-supplied archive. The installer contains
the manifest, license information, a generated file index and the name-preview
subsets. The validation workflow has read-only repository permissions.

The effective scope determines when downloads start. Full mode starts all
families automatically. On-demand mode, including a skipped first run, only
downloads families the user picks. Local fonts work without a network.
No full font is requested before the choice. The first-run size estimate
includes the original downloads and the extracted files kept for use.

The index contains the verified asset sizes and the checksums of the faces
extracted at packaging time. It is tied to the manifest and cannot supply
URLs. A family may span multiple ZIP, 7z or standalone files. Cache each
verified source independently so a failed family can retry just the missing
or damaged downloads. Verify every extracted face before publishing the
family's completion marker. Opening the app again trusts the marker ledger.

After a connection drops, full sync finishes the other families before
revisiting interrupted downloads, with at most two additional attempts.
An on-demand pick retries once. Both paths use the same pinned source.
Cancellation interrupts the wait. Certificate failures, checksum mismatches
and server-directed waits require an explicit retry.

Explicit release origins remain available to CLI users and test fixtures.
The default desktop path never consults them, including old cached origin
lists. The separate recipe build and output format decisions are unchanged.
