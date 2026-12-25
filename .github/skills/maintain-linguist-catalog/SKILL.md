---
name: maintain-linguist-catalog
description: Maintain the pinned GitHub Linguist catalog, TOML comment profiles, and bundled JSON for line-commenter-tool. Use when changing language detection, Linguist pins, comment syntax, generated language data, provenance notices, or related tests and package contents.
---

# Maintain the Linguist language catalog

Keep the language catalog deterministic and offline. Never add a runtime download, hosted model, inference service, TOML parser, or YAML parser to support normal installation or CLI use.

## Source-of-truth boundaries

- `linguist.config.toml` pins the GitHub Linguist repository, revision, version, source paths, and SHA-256 checksums.
- `scripts/data/comment-profiles/*.toml` is the only authored source for comment capabilities, delimiters, placement rules, and language-to-profile assignments.
- Every catalog language must be explicitly listed in exactly one profile TOML, including `unknown` languages. Each profile declares flat `test_category` and `test_action` expectations for all languages in that file.
- `scripts/data/language-policy.toml` is the only authored source for ambiguity and transformation policy.
- `src/data/linguist-catalog.json`, `src/data/comment-overlay.json`, and `src/data/language-policy.json` are generated artifacts. Never hand-edit them.
- `test/data/language-expectations.json` is the generated, one-record-per-language test fixture. Never hand-edit it.
- `src/language.js` consumes bundled JSON only. Keep `smol-toml` and `yaml` in `devDependencies`; they must not become runtime dependencies or be imported by runtime code.

Treat normalized Linguist catalog fields and independently authored comment profiles as separate provenance domains. Catalog fields cover names, IDs, types, aliases, groups, extensions, filenames, and interpreters. Comment profiles are project-authored conclusions: do not present them as copied Linguist data, and do not infer a profile merely because Linguist recognizes a language.

## Change a comment profile

1. Choose an existing family or add one when its delimiter and behavior are materially different.
2. Keep one flat profile per TOML file. The filename must equal the profile's `name` plus `.toml`.
3. Put the profile's complete delimiter tables and its `languages` list in that same file. Do not introduce profile subdirectories, a central family index, or repeated nesting.
4. Assign each Linguist language to exactly one profile. Review-supported profiles may be static `line`, `block`, or `line_and_block`; retain explicit `none`, `unknown`, and `contextual` outcomes. The profile's `test_category` and `test_action` must match its capability.
5. Preserve fail-closed behavior. Do not assign a guessed profile to an unreviewed or context-dependent format. Ambiguous detection must return candidates and require `--language` unless the configured policy proves the candidates safe.
6. Run `npm run compile:curated`, then review all generated JSON changes for expected profile assignments and policy provenance.
7. For rejected-language research, use the pinned Linguist source, its exact compiled TextMate grammar, and pinned sample corpus first. Prefer official language specifications or project documentation for any web corroboration. Reclassify only when a literal static delimiter is both grammar-confirmed and documentation-confirmed (or determinative from an official grammar/spec); otherwise remain `unknown`, `none`, or `contextual`. Never infer support from a substring match, editor preference, or a template/library convention.

## Update or pin Linguist

Regeneration requires an explicit local Linguist checkout and never downloads data itself.

1. Check out the intended Linguist tag or commit in maintainer tooling, outside the package runtime.
2. Confirm that revision's `lib/linguist/languages.yml` and `lib/linguist/generic.yml` are the exact intended inputs.
3. Compute their SHA-256 hashes and update `linguist.config.toml` with the version, commit, paths, repository, and both checksums.
4. Generate from the local file:

   ```bash
   npm run generate:linguist -- --source=/absolute/path/to/linguist/lib/linguist/languages.yml
   ```

5. Resolve overlay and expectation validation errors explicitly. A renamed, added, or removed language must receive a reviewed profile assignment or be listed explicitly in `unknown`; do not silently remap it.
6. Review `src/data/linguist-catalog.json` for normalized deterministic ordering and expected counts. Confirm `comment-overlay.json` and `test/data/language-expectations.json` retain the matching catalog commit and cover exactly every catalog language.
7. With the same local source still available, verify reproducibility:

   ```bash
   npm run generate:linguist -- --check --source=/absolute/path/to/linguist/lib/linguist/languages.yml
   ```

For routine TOML-only edits, do not require a Linguist checkout: run `npm run compile:curated`.

## Third-party notice boundary

Include the minimum required MIT notice in `THIRD_PARTY_NOTICES.md` for copied or adapted Linguist catalog content, especially `src/data/linguist-catalog.json`. Keep it restricted to the relevant derived artifacts.

Do not apply Linguist's notice to the independently authored comment-profile TOML, ambiguity policy, or their generated overlay/policy JSON. Do not distribute Linguist grammars or unrelated upstream files.

## Required verification

Run the smallest relevant set, expanding as needed:

```bash
npm run check:generated
npm test -- --runInBand test/language-support.test.js
npm test -- --runInBand
npm pack --dry-run --json
```

Focused tests should continue to cover:

- complete one-to-one overlay and TOML test-expectation coverage for all 869 pinned catalog languages, with no extras or implicit defaults;
- a 869-entry generated expectation matrix and one exercised case for every language;
- deterministic generated output and pinned commit/checksums;
- fail-closed no-comment, unknown, contextual, unmatched, generic-extension, and ambiguous cases;
- explicit-language overrides and safe equivalent/primary-extension resolution;
- offline behavior with fetch unavailable and no runtime network request path;
- package inclusion of bundled JSON and `THIRD_PARTY_NOTICES.md`;
- unique extension, exact-filename, and interpreter/shebang detection where the catalog provides an unambiguous hint;
- absence of install hooks and absence of `yaml`/`smol-toml` from runtime dependencies.

For package smoke checks, inspect the dry-run file list and then, when package contents changed, install the packed tarball into a temporary prefix with scripts ignored and run its CLI `--help` plus one explicit `--language` comment operation. Remove the temporary package directory afterward.
