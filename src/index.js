import fs from 'fs-extra';
import path from 'node:path';
import { getLanguageSupport, resolveLanguage } from './language.js';

export function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeText(buffer) {
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
        return {
            text: new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(3)),
            bom: buffer.subarray(0, 3),
            encoding: 'utf-8',
        };
    }

    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
        return {
            text: new TextDecoder('utf-16le', { fatal: true }).decode(buffer.subarray(2)),
            bom: buffer.subarray(0, 2),
            encoding: 'utf-16le',
        };
    }

    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
        return {
            text: new TextDecoder('utf-16be', { fatal: true }).decode(buffer.subarray(2)),
            bom: buffer.subarray(0, 2),
            encoding: 'utf-16be',
        };
    }

    if (buffer.includes(0)) {
        throw new Error(
            'The file contains NUL bytes and has no recognized BOM; refusing to guess its character encoding.'
        );
    }

    try {
        return {
            text: new TextDecoder('utf-8', { fatal: true }).decode(buffer),
            bom: Buffer.alloc(0),
            encoding: 'utf-8',
        };
    } catch {
        throw new Error('The file is not valid UTF-8 and has no recognized Unicode BOM.');
    }
}

function encodeText(text, decoded) {
    let encoded;
    if (decoded.encoding === 'utf-16le' || decoded.encoding === 'utf-16be') {
        const raw = Buffer.from(text, 'utf16le');
        encoded = decoded.encoding === 'utf-16le'
            ? raw
            : swapUtf16Bytes(raw);
    } else {
        encoded = Buffer.from(text, 'utf8');
    }

    return decoded.bom.length > 0 ? Buffer.concat([decoded.bom, encoded]) : encoded;
}

function swapUtf16Bytes(buffer) {
    const swapped = Buffer.allocUnsafe(buffer.length);
    for (let index = 0; index < buffer.length; index += 2) {
        swapped[index] = buffer[index + 1];
        swapped[index + 1] = buffer[index];
    }
    return swapped;
}

function splitLines(content) {
    if (content.length === 0) {
        return [];
    }

    const lines = [];
    let lineStart = 0;
    for (let index = 0; index < content.length; index += 1) {
        if (content[index] === '\r' || content[index] === '\n') {
            let ending = content[index];
            if (content[index] === '\r' && content[index + 1] === '\n') {
                ending = '\r\n';
                index += 1;
            }
            lines.push({ body: content.slice(lineStart, index + 1 - ending.length), ending });
            lineStart = index + 1;
        }
    }
    if (lineStart < content.length) {
        lines.push({ body: content.slice(lineStart), ending: '' });
    }
    return lines;
}

function joinLines(lines) {
    return lines.map(({ body, ending }) => `${body}${ending}`).join('');
}

function createMatcher(regexPattern, strings) {
    const expression = regexPattern ? new RegExp(regexPattern, 'm') : null;
    return (line) => (expression?.test(line) ?? false) || strings.some((string) => line.includes(string));
}

function leadingWhitespace(line) {
    return line.match(/^\s*/)?.[0] ?? '';
}

function isLineCommented(line, lineComments) {
    const trimmed = line.trimStart();
    return lineComments.some(({ open }) => trimmed.startsWith(open));
}

function commentLine(line, profile, policy) {
    if (profile.line.length > 0) {
        if (isLineCommented(line, profile.line)) {
            return line;
        }
        const indentation = leadingWhitespace(line);
        const delimiter = profile.line[0];
        return `${indentation}${delimiter.open}${delimiter.separator ?? ' '}${line.slice(indentation.length)}`;
    }

    if (profile.block.length > 0) {
        const delimiter = profile.block[0];
        if (unwrapBlockLine(line, delimiter) !== line) {
            return line;
        }
        if (
            policy.transform.reject_non_nestable_block_markers
            && !delimiter.nested
            && (line.includes(delimiter.open) || line.includes(delimiter.close))
        ) {
            throw new Error(
                `Cannot add ${delimiter.open}...${delimiter.close} because the line already contains a non-nestable block marker.`
            );
        }
        const indentation = leadingWhitespace(line);
        return `${indentation}${delimiter.open} ${line.slice(indentation.length)} ${delimiter.close}`;
    }

    throw new Error('The selected language has no usable comment delimiter.');
}

function unwrapBlockLine(line, delimiter) {
    const indentation = leadingWhitespace(line);
    const remainder = line.slice(indentation.length);
    if (!remainder.startsWith(delimiter.open) || !remainder.endsWith(delimiter.close)) {
        return line;
    }

    const content = remainder
        .slice(delimiter.open.length, remainder.length - delimiter.close.length)
        .replace(/^ /, '')
        .replace(/ $/, '');
    return `${indentation}${content}`;
}

function uncommentLine(line, profile) {
    const indentation = leadingWhitespace(line);
    const remainder = line.slice(indentation.length);

    for (const delimiter of profile.line) {
        if (remainder.startsWith(delimiter.open)) {
            const uncommented = remainder
                .slice(delimiter.open.length)
                .replace(new RegExp(`^${escapeRegExp(delimiter.separator ?? ' ')}`), '');
            return `${indentation}${uncommented}`;
        }
    }

    for (const delimiter of profile.block) {
        const uncommented = unwrapBlockLine(line, delimiter);
        if (uncommented !== line) {
            return uncommented;
        }
    }

    return line;
}

function transformSingleLine(lines, action, profile, policy, matches) {
    return lines.map((line, index) => {
        if (!matches(line.body, index)) {
            return line;
        }
        return {
            ...line,
            body: action === 'comment'
                ? commentLine(line.body, profile, policy)
                : uncommentLine(line.body, profile),
        };
    });
}

function transformMultiline(lines, action, profile, policy, matches) {
    const delimiter = profile.block[0];
    if (!delimiter) {
        throw new Error('The selected language does not support block comments for --multiline.');
    }

    if (action === 'comment') {
        const transformed = lines.map((line) => ({ ...line }));
        let index = 0;
        while (index < transformed.length) {
            if (!matches(transformed[index].body, index)) {
                index += 1;
                continue;
            }

            let end = index;
            while (
                end + 1 < transformed.length
                && matches(transformed[end + 1].body, end + 1)
            ) {
                end += 1;
            }

            const firstTrimmed = transformed[index].body.trimStart();
            if (
                firstTrimmed.startsWith(delimiter.open)
                && transformed[end].body.trimEnd().endsWith(delimiter.close)
            ) {
                index = end + 1;
                continue;
            }
            if (
                policy.transform.reject_non_nestable_block_markers
                && !delimiter.nested
            ) {
                const selectedText = transformed
                    .slice(index, end + 1)
                    .map((line) => line.body)
                    .join('\n');
                if (
                    selectedText.includes(delimiter.open)
                    || selectedText.includes(delimiter.close)
                ) {
                    throw new Error(
                        `Cannot wrap the selected range because it contains a non-nestable ${delimiter.open}...${delimiter.close} marker.`
                    );
                }
            }

            const firstIndentation = leadingWhitespace(transformed[index].body);
            transformed[index].body =
                `${firstIndentation}${delimiter.open} ${transformed[index].body.slice(firstIndentation.length)}`;
            transformed[end].body = `${transformed[end].body} ${delimiter.close}`;
            index = end + 1;
        }
        return transformed;
    }

    const transformed = lines.map((line) => ({ ...line }));
    let index = 0;
    while (index < transformed.length) {
        const indentation = leadingWhitespace(transformed[index].body);
        const remainder = transformed[index].body.slice(indentation.length);
        if (!remainder.startsWith(delimiter.open)) {
            index += 1;
            continue;
        }

        let end = index;
        while (
            end < transformed.length
            && !transformed[end].body.endsWith(delimiter.close)
        ) {
            end += 1;
        }
        if (end >= transformed.length) {
            break;
        }

        const blockText = transformed
            .slice(index, end + 1)
            .map((line) => line.body)
            .join('\n');
        if (!matches(blockText, index)) {
            index = end + 1;
            continue;
        }

        transformed[index].body = transformed[index].body
            .replace(new RegExp(`^(\\s*)${escapeRegExp(delimiter.open)} ?`), '$1');
        transformed[end].body = transformed[end].body.replace(
            new RegExp(` ?${escapeRegExp(delimiter.close)}$`),
            ''
        );
        index = end + 1;
    }
    return transformed;
}

async function writeAtomically(filename, buffer, policy) {
    const stat = await fs.lstat(filename);
    if (policy.transform.reject_symbolic_links && stat.isSymbolicLink()) {
        throw new Error('Refusing to replace a symbolic link during atomic write.');
    }
    const nonce = globalThis.crypto?.randomUUID?.()
        ?? `${Date.now()}.${Math.random().toString(16).slice(2)}`;
    const temporary = path.join(
        path.dirname(filename),
        `.${path.basename(filename)}.${process.pid}.${nonce}.tmp`
    );

    try {
        await fs.writeFile(temporary, buffer, { mode: stat.mode });
        await fs.chmod(temporary, stat.mode);
        await fs.rename(temporary, filename);
    } catch (error) {
        await fs.remove(temporary);
        throw error;
    }
}

export async function processFile(action, filename, regexPattern, strings = [], options = {}) {
    if (action !== 'comment' && action !== 'uncomment') {
        throw new Error(`Unsupported action "${action}". Expected "comment" or "uncomment".`);
    }

    const { silent = false, multiline = false, language } = options;
    const originalBuffer = await fs.readFile(filename);
    const decoded = decodeText(originalBuffer);
    const resolution = await resolveLanguage(filename, originalBuffer, { language });
    const { profile, policy } = await getLanguageSupport(resolution);
    const lines = splitLines(decoded.text);
    const matches = createMatcher(regexPattern, strings);
    const protectsShebang = policy.transform.protect_shebang
        && originalBuffer[0] === 0x23
        && originalBuffer[1] === 0x21;
    const shouldMatch = (line, index) =>
        !(protectsShebang && index === 0) && matches(line);
    const transformed = multiline
        ? transformMultiline(lines, action, profile, policy, shouldMatch)
        : transformSingleLine(lines, action, profile, policy, shouldMatch);
    const updated = encodeText(joinLines(transformed), decoded);

    if (!updated.equals(originalBuffer)) {
        await writeAtomically(filename, updated, policy);
    }

    if (!silent) {
        console.log(`Successfully processed file ${filename}`);
    }

    return {
        language: resolution.language,
        changed: !updated.equals(originalBuffer),
        resolution: resolution.reason,
    };
}

export default processFile;
