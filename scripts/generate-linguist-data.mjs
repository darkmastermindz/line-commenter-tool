#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { parse } from 'yaml';
import { parse as parseToml } from 'smol-toml';
import { compileCuratedData } from './compile-curated-data.mjs';

const root = resolve(import.meta.dirname, '..');
const config = parseToml(await readFile(resolve(root, 'linguist.config.toml'), 'utf8'));
const sourceArgument = process.argv.find((argument) => argument.startsWith('--source='));
const sourcePath = sourceArgument?.slice('--source='.length);
const check = process.argv.includes('--check');

if (!sourcePath) {
    console.error('Pass --source=/absolute/path/to/languages.yml. Regeneration never downloads data automatically.');
    process.exit(1);
}

const source = await readFile(sourcePath, 'utf8');
const languages = parse(source);
const genericSource = await readFile(resolve(dirname(sourcePath), 'generic.yml'), 'utf8');
const generic = parse(genericSource);
const sourceSha256 = createHash('sha256').update(source).digest('hex');
const genericSha256 = createHash('sha256').update(genericSource).digest('hex');

if (sourceSha256 !== config.sourceSha256 || genericSha256 !== config.genericSha256) {
    throw new Error(
        `The supplied Linguist source does not match pinned commit ${config.commit}. ` +
        'Use --source only with the configured checkout revision.'
    );
}
if (!languages || typeof languages !== 'object') {
    throw new Error('Linguist languages.yml did not contain a language map.');
}

const languageEntries = Object.entries(languages).sort(([left], [right]) =>
    left.localeCompare(right, 'en', { sensitivity: 'variant' })
);

const generatedCatalogLanguages = {};
const indexes = {
    byExtension: {},
    byFilename: {},
    byInterpreter: {},
    byNameOrAlias: {},
    compoundExtensions: [],
    genericExtensions: (generic.extensions ?? []).map((extension) => extension.toLowerCase()),
};

for (const [name, value] of languageEntries) {
    const aliases = Array.from(new Set([name, ...(value.aliases ?? [])]));
    const extensions = [...new Set((value.extensions ?? []).map((extension) => extension.toLowerCase()))];
    const filenames = [...new Set(value.filenames ?? [])];
    const interpreters = [...new Set(value.interpreters ?? [])];

    generatedCatalogLanguages[name] = {
        id: value.language_id,
        type: value.type,
        aliases,
        group: value.group ?? null,
        extensions,
        filenames,
        interpreters,
        primaryExtension: extensions[0] ?? null,
    };

    for (const alias of aliases) {
        indexes.byNameOrAlias[alias.toLowerCase()] = name;
    }
    for (const extension of extensions) {
        (indexes.byExtension[extension] ??= []).push(name);
        if (extension.slice(1).includes('.')) {
            indexes.compoundExtensions.push(extension);
        }
    }
    for (const filename of filenames) {
        (indexes.byFilename[filename] ??= []).push(name);
    }
    for (const interpreter of interpreters) {
        (indexes.byInterpreter[interpreter.toLowerCase()] ??= []).push(name);
    }
}

indexes.compoundExtensions = [...new Set(indexes.compoundExtensions)].sort(
    (left, right) => right.length - left.length || left.localeCompare(right)
);

const catalog = {
    schemaVersion: 1,
    linguist: {
        version: config.version,
        commit: config.commit,
        repository: config.repository,
        source: config.source,
        sourceSha256,
        genericSha256,
    },
    languageCount: languageEntries.length,
    languages: generatedCatalogLanguages,
    indexes,
};

const outputDirectory = resolve(root, 'src/data');
await mkdir(outputDirectory, { recursive: true });
const catalogContent = `${JSON.stringify(catalog, null, 2)}\n`;
const catalogPath = resolve(outputDirectory, 'linguist-catalog.json');
if (check) {
    let existing;
    try {
        existing = await readFile(catalogPath, 'utf8');
    } catch {
        throw new Error('Generated Linguist catalog is missing. Run npm run generate:linguist.');
    }
    if (existing !== catalogContent) {
        throw new Error('Generated Linguist catalog is stale. Run npm run generate:linguist.');
    }
} else {
    await writeFile(catalogPath, catalogContent);
}

await compileCuratedData({ root, catalog, check });

console.log(
    check
        ? `Pinned Linguist data and TOML-curated JSON are current for ${languageEntries.length} languages.`
        : `Generated offline data for ${languageEntries.length} languages from Linguist ${config.version}.`
);
