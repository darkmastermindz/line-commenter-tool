#!/usr/bin/env node

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { parse } from 'smol-toml';

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);

function requireObject(value, description) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`${description} must be a TOML table.`);
    }
    return value;
}

export async function compileCuratedData({ root, catalog, check = false }) {
    const profileDirectory = resolve(root, 'scripts/data/comment-profiles');
    const profileFiles = (await readdir(profileDirectory))
        .filter((filename) => filename.endsWith('.toml'))
        .sort();
    const policy = parse(
        await readFile(resolve(root, 'scripts/data/language-policy.toml'), 'utf8')
    );
    const profiles = {};
    const families = {};
    const profileExpectations = {};
    const expectedCategoryByCapability = {
        line: 'static',
        block: 'static',
        line_and_block: 'static',
        none: 'no-comment',
        contextual: 'contextual',
        unknown: 'unknown',
    };

    for (const filename of profileFiles) {
        const profileSource = requireObject(
            parse(await readFile(resolve(profileDirectory, filename), 'utf8')),
            filename
        );
        const {
            name,
            languages = [],
            test_category: testCategory,
            test_action: testAction,
            ...profile
        } = profileSource;
        if (!name || typeof name !== 'string') {
            throw new Error(`${filename} must declare a profile name.`);
        }
        if (filename !== `${name}.toml`) {
            throw new Error(`${filename} must be named ${name}.toml to match its profile name.`);
        }
        if (profiles[name]) {
            throw new Error(`Duplicate comment profile "${name}".`);
        }
        if (!Array.isArray(languages)) {
            throw new Error(`${filename} languages must be an array.`);
        }
        if (testCategory !== expectedCategoryByCapability[profile.capability]) {
            throw new Error(
                `${filename} test_category must match capability "${profile.capability}".`
            );
        }
        const expectedAction = testCategory === 'static' ? 'comment' : 'reject';
        if (testAction !== expectedAction) {
            throw new Error(`${filename} test_action must be "${expectedAction}".`);
        }
        profiles[name] = profile;
        families[name] = languages;
        profileExpectations[name] = {
            category: testCategory,
            action: testAction,
        };
    }

    const unknownProfile = profiles.unknown;

    if (!unknownProfile) {
        throw new Error('The comment overlay must define profiles.unknown.');
    }

    const profileAssignments = new Map();
    for (const [profileName, languageNames] of Object.entries(families)) {
        if (!profiles[profileName]) {
            throw new Error(`Unknown comment profile "${profileName}" in comment families.`);
        }
        for (const languageName of languageNames) {
            if (profileAssignments.has(languageName)) {
                throw new Error(`Duplicate comment profile assignment for "${languageName}".`);
            }
            profileAssignments.set(languageName, profileName);
        }
    }

    for (const languageName of profileAssignments.keys()) {
        if (!catalog.languages[languageName]) {
            throw new Error(`Comment overlay references an unknown Linguist language: "${languageName}".`);
        }
    }
    const missingAssignments = Object.keys(catalog.languages).filter(
        (languageName) => !profileAssignments.has(languageName)
    );
    if (missingAssignments.length > 0) {
        throw new Error(
            `Comment overlay is missing TOML assignments for ${missingAssignments.length} ` +
            `Linguist languages, including "${missingAssignments[0]}".`
        );
    }

    const generatedOverlay = {
        schemaVersion: 1,
        sourceFormat: 'toml',
        sourcePath: 'scripts/data/comment-profiles',
        catalogCommit: catalog.linguist.commit,
        languageCount: catalog.languageCount,
        languages: Object.fromEntries(
            Object.keys(catalog.languages).map((languageName) => [
                languageName,
                structuredClone(profiles[profileAssignments.get(languageName)]),
            ])
        ),
    };
    const generatedPolicy = {
        schemaVersion: 1,
        sourceFormat: 'toml',
        sourcePath: 'scripts/data/language-policy.toml',
        ...policy,
    };
    const rejectionMessages = {
        'no-comment': 'has no supported comment syntax',
        contextual: 'context-dependent or embedded syntax',
        unknown: 'comment syntax is not yet reviewed',
    };
    const generatedExpectations = {
        schemaVersion: 1,
        sourceFormat: 'toml',
        sourcePath: 'scripts/data/comment-profiles',
        catalogCommit: catalog.linguist.commit,
        languageCount: catalog.languageCount,
        languages: Object.fromEntries(
            Object.keys(catalog.languages).map((languageName) => {
                const profileName = profileAssignments.get(languageName);
                const profile = profiles[profileName];
                const expectation = {
                    ...profileExpectations[profileName],
                    profile: profileName,
                };
                if (expectation.action === 'reject') {
                    expectation.error = rejectionMessages[expectation.category];
                } else if (profile.line[0]) {
                    const delimiter = profile.line[0];
                    expectation.output =
                        `${delimiter.open}${delimiter.separator ?? ' '}TODO\n`;
                } else if (profile.block[0]) {
                    const delimiter = profile.block[0];
                    expectation.output = `${delimiter.open} TODO ${delimiter.close}\n`;
                } else {
                    throw new Error(`${profileName} has no usable test comment delimiter.`);
                }
                return [languageName, expectation];
            })
        ),
    };

    const outputs = [
        ['src/data', 'comment-overlay.json', `${JSON.stringify(generatedOverlay, null, 2)}\n`],
        ['src/data', 'language-policy.json', `${JSON.stringify(generatedPolicy, null, 2)}\n`],
        ['test/data', 'language-expectations.json', `${JSON.stringify(generatedExpectations, null, 2)}\n`],
    ];

    for (const [directory, filename, content] of outputs) {
        const outputDirectory = resolve(root, directory);
        await mkdir(outputDirectory, { recursive: true });
        const outputPath = resolve(outputDirectory, filename);
        if (check) {
            let existing;
            try {
                existing = await readFile(outputPath, 'utf8');
            } catch {
                throw new Error(`Generated artifact ${filename} is missing. Run npm run compile:curated.`);
            }
            if (existing !== content) {
                throw new Error(
                    `Generated artifact ${filename} is stale. Run npm run compile:curated and review the diff.`
                );
            }
        } else {
            await writeFile(outputPath, content);
        }
    }

    return { generatedOverlay, generatedPolicy, generatedExpectations };
}

if (isDirectRun) {
    const root = resolve(import.meta.dirname, '..');
    const catalog = JSON.parse(
        await readFile(resolve(root, 'src/data/linguist-catalog.json'), 'utf8')
    );
    const check = process.argv.includes('--check');
    await compileCuratedData({ root, catalog, check });
    console.log(
        check
            ? 'TOML-curated JSON is reproducible and current.'
            : `Compiled curated TOML for ${catalog.languageCount} languages and test cases.`
    );
}
