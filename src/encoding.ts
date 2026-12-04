// ── External Dependencies & Registrations
import { detectAll } from 'jschardet';

// ── DPUse Framework
import { constructTextDecoder, ENCODING_TYPE_CONFIG_MAP, isEncodingTypeId, resolveDecoderId } from '@dpuse/dpuse-shared';
import type { EncodingDetectionConfig, EncodingSourceId, ToolConfig } from '@dpuse/dpuse-shared';

// ── Types ────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface DecodingEncoding {
    confidenceLevel: number | undefined;
    id: string; // Any encoding name, not just the ids detection reports, because an XML file can name any encoding.
}

// The encoding to decode a file with, and how it was found.
export interface EncodingDetection {
    encoding: DecodingEncoding;
    sourceId: EncodingSourceId;
}

export interface DecodedText {
    encoding: DecodingEncoding; // The encoding actually used, which is UTF-8 when the one asked for cannot be decoded.
    replacementCharacterCount: number;
    text: string;
}

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────

const FALLBACK_ENCODING: EncodingDetectionConfig = { id: 'utf-8', confidenceLevel: undefined };

// A candidate less sure than half a percent would show as 0%, which says there is no evidence for it, so it is not listed.
const MINIMUM_CANDIDATE_CONFIDENCE_LEVEL = 0.005;

// How sure jschardet must be of a candidate that only the decoder tool decodes before it is used unasked. Under this, the
// candidates' order is close to chance. Any level from 5% to 20% gave the same results on the encoding sample files.
const MINIMUM_TOOL_DECODED_CONFIDENCE_LEVEL = 0.1;

// The encoding named in an XML declaration, which is always at the start of the file.
const XML_DECLARATION_ENCODING_PATTERN = /^<\?xml\s[^?]*?\bencoding\s*=\s*(["'])([A-Za-z][\w.:-]*)\1/;

// ── Actions ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// Works out the encoding of a text file, and lists every candidate, best first. A byte order mark is certain. Text that
// is all ASCII gives no evidence, because other characters may come later in the file, so no candidates are listed and
// UTF-8 is assumed. Text that is valid UTF-8 and has other characters is almost certainly UTF-8. Only the rest goes to
// jschardet, and its best candidate that can be decoded is used. A best candidate that only the decoder tool decodes,
// such as 'cp850', must be at least 10% sure. A file with few characters beyond ASCII scores every candidate at a few
// percent, in an order close to chance, and then the browser's encodings, which are the common ones, are the safer
// guess, and the decoder tool is not loaded on a guess. The first candidate the browser decodes is used instead.
export function detectTextEncoding(fileBytes: Uint8Array, isComplete: boolean): EncodingDetection & { candidates: EncodingDetectionConfig[] } {
    const byteOrderMarkEncoding = determineByteOrderMarkEncoding(fileBytes);
    if (byteOrderMarkEncoding != null) return { candidates: [byteOrderMarkEncoding], encoding: byteOrderMarkEncoding, sourceId: 'byteOrderMark' };
    if (fileBytes.every((byte) => byte < 0x80)) return { candidates: [], encoding: FALLBACK_ENCODING, sourceId: 'asciiAssumption' };
    if (isValidUTF8(fileBytes, isComplete)) {
        const utf8Encoding: EncodingDetectionConfig = { confidenceLevel: 1, id: 'utf-8' };
        return { candidates: [utf8Encoding], encoding: utf8Encoding, sourceId: 'utf8Validation' };
    }

    const candidates = listDetectedEncodings(fileBytes);
    const bestEncoding = candidates.find(({ id }) => isEncodingDecodable(id));
    if (bestEncoding == null) return { candidates, encoding: FALLBACK_ENCODING, sourceId: 'fallback' };
    const browserEncoding = candidates.find(({ id }) => ENCODING_TYPE_CONFIG_MAP[id].textDecoderId != null);
    const isBestUsed = browserEncoding == null || bestEncoding === browserEncoding || (bestEncoding.confidenceLevel ?? 0) >= MINIMUM_TOOL_DECODED_CONFIDENCE_LEVEL;
    return { candidates, encoding: isBestUsed ? bestEncoding : browserEncoding, sourceId: 'detection' };
}

// Works out the encoding of an XML file by XML's own rules (XML 1.0, Appendix F). A byte order mark decides first, then
// the encoding that the XML declaration names, and otherwise UTF-8. Without a byte order mark, the declaration can be
// read as ASCII in every encoding that XML allows.
export function detectXMLEncoding(fileBytes: Uint8Array): EncodingDetection {
    const byteOrderMarkEncoding = determineByteOrderMarkEncoding(fileBytes);
    if (byteOrderMarkEncoding != null) return { encoding: byteOrderMarkEncoding, sourceId: 'byteOrderMark' };
    const declaration = new TextDecoder('ascii').decode(fileBytes.subarray(0, 256)); // The declaration always sits in the first bytes.
    const declaredEncodingId = XML_DECLARATION_ENCODING_PATTERN.exec(declaration)?.[2];
    return declaredEncodingId == null
        ? { encoding: { confidenceLevel: 1, id: 'utf-8' }, sourceId: 'xmlDefault' }
        : { encoding: { confidenceLevel: 1, id: declaredEncodingId }, sourceId: 'xmlDeclaration' };
}

// Decodes a file's bytes to text, using UTF-8 when the encoding asked for cannot be decoded. A preview cut short drops
// its unfinished last line. The line is found in the decoded text, not the bytes, because a UTF-16 line break is two
// bytes. Streaming holds back a character cut in two at the end. The decoder puts a '�' in place of every byte that the
// encoding cannot read, so counting them shows how badly the encoding fits the text. The tool configs are for loading the
// decoder tool, which reads an encoding the browser cannot. Its load is added to 'startTiming', because it is getting
// ready, not decoding.
export async function decodeFileBytes(
    fileBytes: Uint8Array,
    encoding: DecodingEncoding,
    isComplete: boolean,
    toolConfigs: ToolConfig[],
    startTiming: { duration: number }
): Promise<DecodedText> {
    const isFallback = !isEncodingDecodable(encoding.id);
    const decodingEncoding = isFallback ? FALLBACK_ENCODING : encoding;
    const decoderStartedAt = performance.now();
    const decoder = await constructTextDecoder(decodingEncoding.id, toolConfigs);
    startTiming.duration += performance.now() - decoderStartedAt;
    const decodedText = decoder.decode(fileBytes, { stream: !isComplete });
    const text = isComplete ? decodedText : dropPartialLastLine(decodedText);
    return { encoding: decodingEncoding, replacementCharacterCount: countReplacementCharacters(text), text };
}

// UTF-8 would turn most binary bytes into replacement characters. Windows-1252 maps every byte to a character, so
// readable parts such as 'PAR1' or column names still show. Control characters become a middle dot.
export function decodeBytesAsCharacters(fileBytes: Uint8Array): string {
    return new TextDecoder('windows-1252').decode(fileBytes).replaceAll(/(?![\t\n\r])\p{Cc}/gu, '·'); // Every control character except tab, LF and CR.
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function determineByteOrderMarkEncoding(fileBytes: Uint8Array): EncodingDetectionConfig | undefined {
    if (fileBytes[0] === 239 && fileBytes[1] === 187 && fileBytes[2] === 191) return { confidenceLevel: 1, id: 'utf-8-sig' };
    if (fileBytes[0] === 254 && fileBytes[1] === 255) return { confidenceLevel: 1, id: 'utf-16-be' };
    return fileBytes[0] === 255 && fileBytes[1] === 254 ? { confidenceLevel: 1, id: 'utf-16-le' } : undefined;
}

// Streaming lets a preview end part-way through a character without failing.
function isValidUTF8(fileBytes: Uint8Array, isComplete: boolean): boolean {
    try {
        new TextDecoder('utf-8', { fatal: true }).decode(fileBytes, { stream: !isComplete });
        return true;
    } catch {
        return false;
    }
}

// Every encoding jschardet detects that is a DPUse encoding id, best first. jschardet is asked for every encoding it
// considered, and the ones whose confidence would show as 0% are left out.
function listDetectedEncodings(fileBytes: Uint8Array): EncodingDetectionConfig[] {
    const candidates: EncodingDetectionConfig[] = [];
    const detections = detectAll(fileBytes, { minimumThreshold: 0 });
    for (const { confidence, encoding } of detections) {
        const encodingId = encoding?.toLowerCase(); // jschardet mixes cases, e.g. 'Windows-1251'; encoding ids are lower case.
        if (encodingId == null || confidence < MINIMUM_CANDIDATE_CONFIDENCE_LEVEL || !isEncodingTypeId(encodingId)) continue;
        candidates.push({ confidenceLevel: confidence, id: encodingId });
    }
    return candidates;
}

// The encoding table says which encodings it knows the browser or the decoder tool can decode. Only a name it does not know,
// such as one an XML declaration names, is tried on the browser's 'TextDecoder'.
function isEncodingDecodable(encodingId: string): boolean {
    if (isEncodingTypeId(encodingId)) {
        const { iconvLiteDecoderId, textDecoderId } = ENCODING_TYPE_CONFIG_MAP[encodingId];
        return textDecoderId != null || iconvLiteDecoderId != null;
    }
    try {
        new TextDecoder(resolveDecoderId(encodingId));
        return true;
    } catch {
        return false;
    }
}

// Cuts before the last CRLF, CR or LF. Text with no line break is kept whole.
function dropPartialLastLine(text: string): string {
    const lineBreakIndex = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r'));
    if (lineBreakIndex === -1) return text;
    return text.slice(0, text.charAt(lineBreakIndex) === '\n' && text.charAt(lineBreakIndex - 1) === '\r' ? lineBreakIndex - 1 : lineBreakIndex);
}

function countReplacementCharacters(text: string): number {
    return text.split('�').length - 1;
}
