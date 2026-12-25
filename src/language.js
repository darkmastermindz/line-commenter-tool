import path from 'node:path';
import loadBundledDataFiles from './data/load.cjs';

let bundledData;

async function loadBundledData() {
    if (!bundledData) {
        try {
            const { catalog, overlay, policy } = loadBundledDataFiles();

            if (catalog?.linguist?.commit !== overlay?.catalogCommit) {
                throw new Error(
                    `Bundled catalog and comment overlay revisions do not match. Reinstall ${catalog?.linguist?.version ?? 'the current package'} data.`
                );
            }

            if (
                catalog?.languageCount !== overlay?.languageCount
                || Object.keys(catalog?.languages ?? {}).length !== overlay?.languageCount
                || Object.keys(overlay?.languages ?? {}).length !== catalog?.languageCount
            ) {
                throw new Error('Bundled Linguist data is incomplete or inconsistent.');
            }
            const missingOverlay = Object.keys(catalog.languages).find(
                (language) => !overlay.languages[language]
            );
            if (missingOverlay) {
                throw new Error(
                    `Bundled comment overlay is missing language "${missingOverlay}".`
                );
            }
            if (policy?.sourceFormat !== 'toml') {
                throw new Error('Bundled language policy is missing TOML provenance.');
            }

            bundledData = { catalog, overlay, policy };
        } catch (error) {
            throw new Error(
                `Bundled language data could not be loaded: ${error.message}. Reinstall the package; the CLI never downloads language data.`
            );
        }
    }

    return bundledData;
}

function interpreterFromShebang(buffer) {
    const prefix = buffer.subarray(0, Math.min(buffer.length, 4096)).toString('latin1');
    if (!prefix.startsWith('#!')) {
        return null;
    }

    const firstLine = prefix.split(/\r\n|\r|\n/, 1)[0];
    const command = firstLine.slice(2).trim().split(/\s+/);
    let interpreter = path.basename(command.shift() ?? '');

    if (interpreter === 'env') {
        while (command.length > 0) {
            const token = command.shift();
            if (!token || token.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
                continue;
            }
            interpreter = path.basename(token);
            break;
        }
    }

    if (!interpreter || interpreter === 'env') {
        return null;
    }

    return interpreter.replace(/(\.\d+)$/, '').toLowerCase();
}

function profileSignature(profile) {
    return JSON.stringify(profile);
}

function selectCandidates(candidates, catalog, overlay, policy, extension = null) {
    const uniqueCandidates = [...new Set(candidates)];
    if (uniqueCandidates.length === 0) {
        return { candidates: [], language: null, reason: 'unmatched' };
    }

    if (uniqueCandidates.length === 1) {
        return { candidates: uniqueCandidates, language: uniqueCandidates[0], reason: 'unique' };
    }

    const signatures = new Map();
    for (const candidate of uniqueCandidates) {
        const signature = profileSignature(overlay.languages[candidate]);
        signatures.set(signature, [...(signatures.get(signature) ?? []), candidate]);
    }

    if (policy.resolution.allow_equivalent_comment_profiles && signatures.size === 1) {
        return {
            candidates: uniqueCandidates,
            language: uniqueCandidates[0],
            reason: 'equivalent-comment-profile',
        };
    }

    if (policy.resolution.prefer_unique_primary_extension && extension) {
        const primaryCandidates = uniqueCandidates.filter(
            (candidate) => catalog.languages[candidate]?.primaryExtension === extension
        );
        if (primaryCandidates.length === 1) {
            return {
                candidates: uniqueCandidates,
                language: primaryCandidates[0],
                reason: 'unique-primary-extension',
            };
        }
    }

    return { candidates: uniqueCandidates, language: null, reason: 'ambiguous' };
}

export async function resolveLanguage(filename, buffer, options = {}) {
    const { catalog, overlay, policy } = await loadBundledData();
    const explicitLanguage = options.language;

    if (explicitLanguage) {
        const language = catalog.indexes.byNameOrAlias[String(explicitLanguage).toLowerCase()];
        if (!language) {
            throw new Error(`Unknown language override "${explicitLanguage}".`);
        }
        return {
            language,
            candidates: [language],
            reason: 'explicit-override',
            catalogVersion: catalog.linguist.version,
        };
    }

    const basename = path.basename(filename);
    const filenameCandidates = catalog.indexes.byFilename[basename] ?? [];
    const filenameResult = selectCandidates(filenameCandidates, catalog, overlay, policy);
    if (filenameResult.language) {
        return {
            ...filenameResult,
            reason: 'filename',
            catalogVersion: catalog.linguist.version,
        };
    }
    if (filenameResult.reason === 'ambiguous') {
        return { ...filenameResult, catalogVersion: catalog.linguist.version };
    }

    const interpreter = interpreterFromShebang(buffer);
    if (interpreter) {
        const interpreterCandidates = catalog.indexes.byInterpreter[interpreter] ?? [];
        const interpreterResult = selectCandidates(
            interpreterCandidates,
            catalog,
            overlay,
            policy
        );
        if (interpreterResult.language || interpreterResult.reason === 'ambiguous') {
            return {
                ...interpreterResult,
                reason: `shebang:${interpreter}`,
                catalogVersion: catalog.linguist.version,
            };
        }
    }

    const lowerBasename = basename.toLowerCase();
    let extension = catalog.indexes.compoundExtensions.find((candidate) =>
        lowerBasename.endsWith(candidate)
    );
    extension ??= path.extname(lowerBasename);

    if (
        policy.resolution.fail_generic_extensions
        && catalog.indexes.genericExtensions?.includes(extension)
    ) {
        return {
            language: null,
            candidates: catalog.indexes.byExtension[extension] ?? [],
            reason: 'generic-extension',
            catalogVersion: catalog.linguist.version,
        };
    }

    const extensionResult = selectCandidates(
        catalog.indexes.byExtension[extension] ?? [],
        catalog,
        overlay,
        policy,
        extension
    );
    return { ...extensionResult, extension, catalogVersion: catalog.linguist.version };
}

export async function getLanguageSupport(resolution) {
    const { catalog, overlay, policy } = await loadBundledData();
    if (!resolution.language) {
        const suffix =
            resolution.candidates.length > 0
                ? ` Candidates: ${resolution.candidates.join(', ')}.`
                : '';
        throw new Error(
            `Could not determine a safe language for ${resolution.reason}.${suffix} Use --language <name> to select one explicitly.`
        );
    }

    const metadata = catalog.languages[resolution.language];
    const profile = overlay.languages[resolution.language];
    if (!metadata || !profile) {
        throw new Error(
            `Bundled data has no complete record for "${resolution.language}". Reinstall the package; no network fallback is available.`
        );
    }

    if (profile.capability === 'none') {
        throw new Error(`${resolution.language} has no supported comment syntax.`);
    }
    if (profile.capability === 'unknown') {
        throw new Error(
            `${resolution.language} is recognized from Linguist, but its comment syntax is not yet reviewed.`
        );
    }
    if (profile.capability === 'contextual') {
        throw new Error(
            `${resolution.language} has context-dependent or embedded syntax; it requires a reviewed region parser.`
        );
    }

    return {
        language: resolution.language,
        metadata,
        profile,
        policy,
        resolution,
    };
}

export async function getCatalogSummary() {
    const { catalog, overlay } = await loadBundledData();
    return {
        version: catalog.linguist.version,
        commit: catalog.linguist.commit,
        languageCount: catalog.languageCount,
        overlayLanguageCount: overlay.languageCount,
    };
}
