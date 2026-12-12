import fs from 'fs-extra';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { processFile } from '../src/index.js';
import { getCatalogSummary, getLanguageSupport, resolveLanguage } from '../src/language.js';

const temporaryDirectories = [];
const execFileAsync = promisify(execFile);
const catalog = fs.readJsonSync('src/data/linguist-catalog.json');
const overlay = fs.readJsonSync('src/data/comment-overlay.json');
const expectations = fs.readJsonSync('test/data/language-expectations.json');
const languageExpectationCases = Object.entries(expectations.languages)
    .map(([language, expectation]) => [language, expectation.category, expectation]);
const genericExtensions = new Set(catalog.indexes.genericExtensions);
const uniqueExtensionCases = Object.entries(catalog.indexes.byExtension)
    .filter(([extension, languages]) =>
        !genericExtensions.has(extension) && languages.length === 1
    )
    .map(([extension, [language]]) => [extension, language]);
const uniqueFilenameCases = Object.entries(catalog.indexes.byFilename)
    .filter(([, languages]) => languages.length === 1)
    .map(([filename, [language]]) => [filename, language]);
const uniqueInterpreterCases = Object.entries(catalog.indexes.byInterpreter)
    .filter(([, languages]) => languages.length === 1)
    .map(([interpreter, [language]]) => [interpreter, language]);

async function temporaryFile(filename, content, encoding = undefined) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'line-commenter-'));
    temporaryDirectories.push(directory);
    const file = path.join(directory, filename);
    await fs.writeFile(file, content, encoding ? { encoding } : undefined);
    return file;
}

afterEach(async () => {
    await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.remove(directory)));
});

describe('generated Linguist catalog', () => {
    test('pins the complete catalog and an effective overlay for every language', async () => {
        expect(catalog.languageCount).toBe(869);
        expect(Object.keys(catalog.languages)).toHaveLength(869);
        expect(overlay.languageCount).toBe(869);
        expect(Object.keys(overlay.languages)).toHaveLength(869);
        expect(catalog.indexes.genericExtensions).toHaveLength(25);

        const types = Object.values(catalog.languages).reduce((counts, language) => {
            counts[language.type] = (counts[language.type] ?? 0) + 1;
            return counts;
        }, {});
        expect(types).toEqual({
            data: 190,
            markup: 72,
            programming: 589,
            prose: 18,
        });
        await expect(getCatalogSummary()).resolves.toEqual({
            version: '9.8.2',
            commit: 'ebda35ed17a8c60935e25f0a9845507b1417e479',
            languageCount: 869,
            overlayLanguageCount: 869,
        });
    });

    test('has TOML test expectations for all 869 languages and no extras', () => {
        expect(expectations.catalogCommit).toBe(catalog.linguist.commit);
        expect(expectations.languageCount).toBe(869);
        expect(Object.keys(expectations.languages).sort()).toEqual(
            Object.keys(catalog.languages).sort()
        );

        const categories = Object.values(expectations.languages).reduce(
            (counts, expectation) => {
                counts[expectation.category] = (counts[expectation.category] ?? 0) + 1;
                return counts;
            },
            {}
        );
        expect(categories).toEqual({
            contextual: 28,
            'no-comment': 10,
            static: 322,
            unknown: 509,
        });
    });

    test('indexes filenames, shebangs, compound extensions, and aliases', async () => {
        await expect(
            resolveLanguage('/tmp/project/Dockerfile', Buffer.from('FROM node\n'))
        ).resolves.toMatchObject({
            language: 'Dockerfile',
            reason: 'filename',
        });

        await expect(
            resolveLanguage('/tmp/project/script', Buffer.from('#!/usr/bin/env -S node\nconsole.log(1);\n'))
        ).resolves.toMatchObject({
            language: 'JavaScript',
            candidates: expect.arrayContaining(['JavaScript', 'TypeScript']),
        });

        await expect(
            resolveLanguage('/tmp/project/example.blade.php', Buffer.from('{{-- template --}}\n'))
        ).resolves.toMatchObject({
            language: 'Blade',
            extension: '.blade.php',
        });

        await expect(
            resolveLanguage('/tmp/project/unknown.inc', Buffer.from('TODO\n'), { language: 'c++' })
        ).resolves.toMatchObject({
            language: 'C++',
            reason: 'explicit-override',
        });
    });

    test('retains ambiguous candidates rather than guessing', async () => {
        const resolution = await resolveLanguage(
            '/tmp/project/.eslintrc',
            Buffer.from('rules: {}\n')
        );
        expect(resolution.language).toBeNull();
        expect(resolution.candidates).toEqual(
            expect.arrayContaining(['JSON with Comments', 'YAML'])
        );
        await expect(getLanguageSupport(resolution)).rejects.toThrow('Candidates:');
    });

    test('resolves common shared extensions when their syntax is equal or primary', async () => {
        await expect(
            resolveLanguage('/tmp/project/example.ts', Buffer.from('const value: number = 1;\n'))
        ).resolves.toMatchObject({
            language: 'TypeScript',
            reason: 'unique-primary-extension',
        });

        await expect(
            resolveLanguage('/tmp/project/example.h', Buffer.from('int main(void) {};\n'))
        ).resolves.toMatchObject({
            language: 'C',
            reason: 'equivalent-comment-profile',
        });
    });
});

describe('TOML expectations for every Linguist language', () => {
    test.each(languageExpectationCases)(
        '%s follows its generated %s expectation',
        async (language, category, expectation) => {
            expect(expectation.category).toBe(category);
            const original = 'TODO\n';
            const file = await temporaryFile('language-expectation', original);
            const operation = processFile('comment', file, 'TODO', [], {
                silent: true,
                language,
            });

            expect(expectation.profile).toBeDefined();
            if (expectation.action === 'comment') {
                await operation;
                expect(await fs.readFile(file, 'utf8')).toBe(expectation.output);
            } else {
                await expect(operation).rejects.toThrow(expectation.error);
                expect(await fs.readFile(file, 'utf8')).toBe(original);
            }
        }
    );
});

describe('unique catalog detection hints', () => {
    test.each(uniqueExtensionCases)(
        'detects %s as %s from a unique extension',
        async (extension, language) => {
            await expect(
                resolveLanguage(`/tmp/project/example${extension}`, Buffer.from('TODO\n'))
            ).resolves.toMatchObject({ language });
        }
    );

    test.each(uniqueFilenameCases)(
        'detects %s as %s from an exact filename',
        async (filename, language) => {
            await expect(
                resolveLanguage(`/tmp/project/${filename}`, Buffer.from('TODO\n'))
            ).resolves.toMatchObject({ language, reason: 'filename' });
        }
    );

    test.each(uniqueInterpreterCases)(
        'detects interpreter %s as %s from a shebang',
        async (interpreter, language) => {
            await expect(
                resolveLanguage(
                    '/tmp/project/script',
                    Buffer.from(`#!/usr/bin/env ${interpreter}\nTODO\n`)
                )
            ).resolves.toMatchObject({
                language,
                reason: `shebang:${interpreter.toLowerCase()}`,
            });
        }
    );
});

describe('comment profiles', () => {
    test.each([
        ['Aiken', 'sample.ak', 'TODO\n', '// TODO\n'],
        ['Protocol Buffer', 'schema.proto', 'TODO\n', '// TODO\n'],
        ['SMT', 'proof.smt', 'TODO\n', '; TODO\n'],
        ['Bluespec BH', 'module.bh', 'TODO\n', '-- TODO\n'],
        ['BibTeX Style', 'style.bst', 'TODO\n', '% TODO\n'],
        ['BlitzMax', 'sample.bmx', 'TODO\n', "' TODO\n"],
        ['Grammatical Framework', 'grammar.gf', 'TODO\n', '-- TODO\n'],
        ['XML Property List', 'settings.plist', 'TODO\n', '<!-- TODO -->\n'],
    ])('comments newly researched static syntax for %s', async (language, filename, input, expected) => {
        const file = await temporaryFile(filename, input);
        await processFile('comment', file, 'TODO', [], {
            silent: true,
            language,
        });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(expected);
    });

    test.each([
        ['sample.go', 'package main\nfmt.Println("TODO")\n', 'package main\n// fmt.Println("TODO")\n'],
        ['sample.sql', 'select TODO;\n', '-- select TODO;\n'],
        ['sample.yml', 'enabled: true # TODO\n', '# enabled: true # TODO\n'],
        ['sample.css', '.TODO { color: red; }\n', '/* .TODO { color: red; } */\n'],
        ['sample.py', 'print("TODO")\n', '# print("TODO")\n'],
    ])('comments reviewed line/block syntax for %s', async (filename, input, expected) => {
        const file = await temporaryFile(filename, input);
        await processFile('comment', file, '.*TODO.*', [], { silent: true });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(expected);
    });

    test('uncomments only one supported wrapper level', async () => {
        const file = await temporaryFile('nested.js', '//// TODO\n');
        await processFile('uncomment', file, 'TODO', [], { silent: true });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe('// TODO\n');
    });

    test('refuses non-nestable block markers without writing', async () => {
        const original = 'a { color: red; } /* TODO */\n';
        const file = await temporaryFile('nested.css', original);
        await expect(
            processFile('comment', file, 'TODO', [], { silent: true })
        ).rejects.toThrow('non-nestable block marker');
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(original);
    });

    test('refuses to replace a symlink', async () => {
        const target = await temporaryFile('target.js', 'const TODO = true;\n');
        const directory = path.dirname(target);
        const link = path.join(directory, 'link.js');
        await fs.symlink(path.basename(target), link);

        await expect(
            processFile('comment', link, 'TODO', [], { silent: true })
        ).rejects.toThrow('symbolic link');
        await expect(fs.readFile(target, 'utf8')).resolves.toBe('const TODO = true;\n');
        expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    });

    test('applies a single multiline block wrapper to a contiguous range', async () => {
        const file = await temporaryFile('styles.css', '.one {\n  color: red;\n}\n');
        await processFile('comment', file, '.', [], { silent: true, multiline: true });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(
            '/* .one {\n  color: red;\n} */\n'
        );
        await processFile('uncomment', file, 'one', [], { silent: true, multiline: true });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe('.one {\n  color: red;\n}\n');
    });

    test('fails closed for no-comment, unknown, contextual, and ambiguous formats', async () => {
        const cases = [
            ['strict.json', '{"TODO": true}\n', 'no supported comment syntax', undefined],
            ['component.vue', '<template>TODO</template>\n', 'context-dependent', undefined],
            ['source.unknown', 'TODO\n', 'not yet reviewed', 'Adobe Font Metrics'],
        ];

        for (const [filename, content, error, language] of cases) {
            const file = await temporaryFile(filename, content);
            await expect(
                processFile('comment', file, 'TODO', [], { silent: true, language })
            ).rejects.toThrow(error);
            await expect(fs.readFile(file, 'utf8')).resolves.toBe(content);
        }

        const ambiguous = await temporaryFile('shared.inc', 'TODO\n');
        await expect(
            processFile('comment', ambiguous, 'TODO', [], { silent: true })
        ).rejects.toThrow('Could not determine a safe language');
        await processFile('comment', ambiguous, 'TODO', [], {
            silent: true,
            language: 'C++',
        });
        await expect(fs.readFile(ambiguous, 'utf8')).resolves.toBe('// TODO\n');
    });

    test('preserves a shebang and original newline sequence', async () => {
        const file = await temporaryFile(
            'script',
            '#!/usr/bin/env python3\r\nprint("TODO")'
        );
        await processFile('comment', file, '.*', [], { silent: true });
        await expect(fs.readFile(file, 'utf8')).resolves.toBe(
            '#!/usr/bin/env python3\r\n# print("TODO")'
        );
    });

    test.each(['utf-16le', 'utf-16be'])('preserves %s BOM and bytes', async (encoding) => {
        const text = 'print("TODO")\r\n';
        const payload = Buffer.from(text, 'utf16le');
        const encoded = encoding === 'utf-16le'
            ? payload
            : Buffer.from(payload).swap16();
        const bom = encoding === 'utf-16le'
            ? Buffer.from([0xff, 0xfe])
            : Buffer.from([0xfe, 0xff]);
        const file = await temporaryFile('script.py', Buffer.concat([bom, encoded]));

        await processFile('comment', file, 'TODO', [], { silent: true });
        const output = await fs.readFile(file);
        expect(output.subarray(0, 2)).toEqual(bom);

        const body = output.subarray(2);
        const littleEndian = encoding === 'utf-16le' ? body : Buffer.from(body).swap16();
        expect(littleEndian.toString('utf16le')).toBe('# print("TODO")\r\n');
    });

    test('refuses BOM-less NUL-heavy or invalid UTF-8 data without writing', async () => {
        const binary = Buffer.from([0x70, 0x00, 0x79, 0x00]);
        const file = await temporaryFile('binary.py', binary);
        await expect(
            processFile('comment', file, 'py', [], { silent: true })
        ).rejects.toThrow('NUL bytes');
        expect(await fs.readFile(file)).toEqual(binary);
    });
});

describe('offline package guarantee', () => {
    test.each([
        ['node', 'bin/line-commenter-tool.js'],
        ['bash', 'bin/line-commenter-tool.sh'],
    ])('keeps the %s entry point on the shared offline resolver', async (entryPoint, executable) => {
        const file = await temporaryFile('shared.inc', 'TODO\n');
        await execFileAsync(entryPoint === 'node' ? 'node' : executable, entryPoint === 'node'
            ? [executable, 'comment', file, 'TODO', '--language', 'C++', '--silent']
            : ['comment', file, 'TODO', '--language', 'C++', '--silent']);
        await expect(fs.readFile(file, 'utf8')).resolves.toBe('// TODO\n');
    });

    test('core processing succeeds while fetch is unavailable', async () => {
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => {
            throw new Error('network access is unavailable');
        };

        try {
            const file = await temporaryFile('offline.js', 'const TODO = true;\n');
            await processFile('comment', file, 'TODO', [], { silent: true });
            await expect(fs.readFile(file, 'utf8')).resolves.toBe(
                '// const TODO = true;\n'
            );
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    test('runtime sources contain no remote request path and package files include data', async () => {
        const packageJson = JSON.parse(await fs.readFile('package.json', 'utf8'));
        expect(packageJson.files).toEqual(
            expect.arrayContaining(['src/', 'src/data/', 'THIRD_PARTY_NOTICES.md'])
        );
        expect(packageJson.scripts).not.toHaveProperty('preinstall');
        expect(packageJson.scripts).not.toHaveProperty('install');
        expect(packageJson.scripts).not.toHaveProperty('postinstall');
        expect(packageJson.dependencies).not.toHaveProperty('yaml');
        expect(packageJson.dependencies).not.toHaveProperty('smol-toml');
        expect(packageJson.devDependencies).toHaveProperty('smol-toml');

        const runtimeFiles = ['src/index.js', 'src/language.js', 'bin/line-commenter-tool.js'];
        for (const runtimeFile of runtimeFiles) {
            const source = await fs.readFile(runtimeFile, 'utf8');
            expect(source).not.toMatch(/\bfetch\s*\(|https?:\/\/|XMLHttpRequest|axios\b/);
        }
    });

    test('packages the notice for Linguist-derived catalog data only', async () => {
        const notice = await fs.readFile('THIRD_PARTY_NOTICES.md', 'utf8');
        expect(notice).toContain('MIT notice for `src/data/linguist-catalog.json`');
        expect(notice).toContain('Copyright (c) 2017 GitHub, Inc.');
        expect(notice).toContain(
            'The comment-profile TOML, ambiguity policy, and their generated JSON artifacts'
        );
        expect(catalog.linguist).toMatchObject({
            repository: 'github-linguist/linguist',
            source: 'lib/linguist/languages.yml',
            commit: 'ebda35ed17a8c60935e25f0a9845507b1417e479',
        });
        expect(overlay.sourceFormat).toBe('toml');
        expect(overlay.sourcePath).toBe('scripts/data/comment-profiles');
        expect(expectations.sourceFormat).toBe('toml');
        expect(expectations.sourcePath).toBe('scripts/data/comment-profiles');
    });

    test('TOML source reproduces bundled JSON exactly', async () => {
        const { stdout } = await execFileAsync(
            process.execPath,
            ['scripts/compile-curated-data.mjs', '--check']
        );
        expect(stdout).toContain('reproducible and current');
    });
});
