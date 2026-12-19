// ── External Dependencies & Registrations
import { detectAll } from 'jschardet';
import { afterEach, describe, expect, it, vi } from 'vitest';

// ── DPUse Framework
import { constructTextDecoder } from '@dpuse/dpuse-shared';
import type { DataFormatId, FilePreviewResult, ToolConfig } from '@dpuse/dpuse-shared';

// ── Local Framework
import config from '~/config.json';
import { name as packageName } from '~/package.json';
import { Tool } from '@/index';

// ── Types ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// Named stand-ins for 'previewBlob's positional parameters, as 'PreviewArguments' are for 'previewFile's.
interface BlobPreviewArguments {
    blob: Blob;
    chunkSize?: number;
    encodingId?: string; // An encoding the user chose.
    mimeType?: string;
    name?: string;
    signal?: AbortSignal;
}

// Named stand-ins for 'previewFile's positional parameters, so each test sets only what it is about.
interface PreviewArguments {
    canReuseBytes?: boolean; // The same file is being read again with another choice.
    chunkSize?: number;
    encodingId?: string; // An encoding the user chose.
    mimeType?: string;
    signal?: AbortSignal;
    url?: string;
}

// ── Mocks ────────────────────────────────────────────────────────────────────────────────────────────────────────────

// The shared decoder runs as it is, but can be told what to return, because the decoder tool it loads for an encoding
// the browser cannot read comes from the network.
vi.mock('@dpuse/dpuse-shared', async (importOriginal) => {
    const original = await importOriginal<typeof import('@dpuse/dpuse-shared')>();
    return { ...original, constructTextDecoder: vi.fn(original.constructTextDecoder) };
});

// jschardet runs as it is, but can be told what to detect, to put candidates in a given order at given confidence levels.
vi.mock('jschardet', async (importOriginal) => {
    const original = await importOriginal<typeof import('jschardet')>();
    return { ...original, detectAll: vi.fn(original.detectAll) };
});

// ── Constants ────────────────────────────────────────────────────────────────────────────────────────────────────────

// Only read by 'loadTool', which these tests never reach.
const TOOL_CONFIGS: ToolConfig[] = [
    {
        description: {},
        firstCreatedAt: null,
        icon: null,
        iconDark: null,
        id: 'dpuse-tool-iconv-lite-decoder',
        label: {},
        lastUpdatedAt: null,
        status: null,
        statusId: null,
        typeId: 'tool',
        vendorAccountURL: null,
        vendorDocumentationURL: null,
        vendorHomeURL: null,
        version: '1.0.0'
    }
];

const URL_PREFIX = 'https://sample-data-eu.dpuse.app/fileStore';
const CSV_URL = `${URL_PREFIX}/people.csv`;
const MARKDOWN_URL = `${URL_PREFIX}/notes.md`;

const DEFAULT_RANGE = 'bytes=0-65535';

const MARKDOWN_TEXT = '# Title\n\nSome words, and more words.\n';

const BYTE_ORDER_MARK = '\u{FEFF}';
const MIDDLE_DOT = '\u{B7}'; // How the preview shows a control character.
const PER_MILLE_SIGN = '\u{2030}';
const REPLACEMENT_CHARACTER = '\u{FFFD}';

const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n');
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

// The fewest bytes 'file-type' needs to identify each data format the tool reports. The zeros pad each out to the
// length 'file-type' reads before it decides.
const DATA_FILE_SAMPLES: [string, Uint8Array<ArrayBuffer>, DataFormatId][] = [
    ['arrow', padBytes(new TextEncoder().encode('ARROW1\0\0')), 'arrow'],
    ['avro', padBytes(new Uint8Array([0x4f, 0x62, 0x6a, 0x01])), 'avro'],
    ['ods', encodeZIPBytes('mimetype', 'application/vnd.oasis.opendocument.spreadsheet'), 'ods'],
    ['parquet', padBytes(new TextEncoder().encode('PAR1')), 'parquet'],
    ['sav', padBytes(new TextEncoder().encode('$FL2@(#) IBM SPSS')), 'sav'],
    ['sqlite', new TextEncoder().encode('SQLite format 3\0'), 'sqlite'],
    ['xlsx', encodeZIPBytes('[Content_Types].xml', '<Types><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'), 'xlsx'],
    ['xlsm', encodeZIPBytes('[Content_Types].xml', '<Types><Override ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>'), 'xlsx']
];

// ── Tests ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('Tool', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // The app reads 'config.json' to decide which actions it can ask the tool for.
    describe('config', () => {
        it('lists exactly the actions the tool implements', () => {
            const implementedActionNames = Object.getOwnPropertyNames(Tool.prototype).filter((propertyName) => propertyName !== 'constructor');

            expect(new Set(config.actionNames)).toEqual(new Set(implementedActionNames));
        });

        it('is identified by the package name, without its scope', () => {
            expect(`@dpuse/${config.id}`).toBe(packageName);
        });
    });

    describe('fetching', () => {
        it('asks for only the start of the file', async () => {
            const fetchMock = stubFetchBytes('a,b\n');

            await previewFile();

            expect(fetchMock).toHaveBeenCalledWith(CSV_URL, expect.objectContaining({ headers: { Range: DEFAULT_RANGE } }));
        });

        it('asks for the same amount of a markdown file', async () => {
            const fetchMock = stubFetchBytes('# Title\n');

            await previewFile({ url: MARKDOWN_URL });

            expect(fetchMock).toHaveBeenCalledWith(MARKDOWN_URL, expect.objectContaining({ headers: { Range: DEFAULT_RANGE } }));
        });

        it('asks for the chunk size given, whatever the format', async () => {
            const fetchMock = stubFetchBytes('# Title\n');

            await previewFile({ chunkSize: 1024, url: MARKDOWN_URL });

            expect(fetchMock).toHaveBeenCalledWith(MARKDOWN_URL, expect.objectContaining({ headers: { Range: 'bytes=0-1023' } }));
        });

        it("hands the caller's signal to the fetch, so the caller can stop it", async () => {
            const fetchMock = stubFetchBytes('a,b\n');
            const { signal } = new AbortController();

            await previewFile({ signal });

            expect(fetchMock).toHaveBeenCalledWith(CSV_URL, expect.objectContaining({ signal }));
        });

        it('encodes a path holding spaces before fetching it', async () => {
            const fetchMock = stubFetchBytes('a,b\n');

            await previewFile({ url: `${URL_PREFIX}/Encoding Samples/people.csv` });

            expect(fetchMock).toHaveBeenCalledWith(`${URL_PREFIX}/Encoding%20Samples/people.csv`, expect.anything());
        });

        it('reads the extension from the path, not the query', async () => {
            stubFetchBytes(MARKDOWN_TEXT);

            const preview = await previewFile({ url: `${MARKDOWN_URL}?version=2` });

            expect(preview.dataFormatId).toBe('markdown');
        });

        it('stops reading at the chunk size when the store ignores the range, and reports the preview as not complete', async () => {
            const cancel = vi.fn();
            const body = new ReadableStream<Uint8Array>({
                cancel,
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('a,b\n1,2\n'));
                    controller.enqueue(new TextEncoder().encode('3,4\n5,6\n'));
                }
            });
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

            const preview = await previewFile({ chunkSize: 12 });

            expect(preview.bytes).toHaveLength(12);
            expect(preview.isComplete).toBe(false);
            expect(preview.text).toBe('a,b\n1,2\n3,4');
            expect(cancel).toHaveBeenCalledOnce();
        });

        it('reports a whole file of exactly the chunk size as complete when the store ignores the range', async () => {
            stubFetchBytes('a,b\n1,2', true);

            const preview = await previewFile({ chunkSize: 7 });

            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBe('a,b\n1,2');
        });

        it("rejects with the store's status when the file cannot be fetched", async () => {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('missing', { status: 404, statusText: 'Not Found' })));

            const preview = previewFile();

            await expect(preview).rejects.toThrow(`Failed to fetch '${CSV_URL}' file. Response status '404 - Not Found' received.`);
            await expect(preview).rejects.toMatchObject({ name: 'FetchError' });
        });

        it('rejects when the caller stops the fetch', async () => {
            vi.stubGlobal(
                'fetch',
                vi.fn(
                    (_url: string, init: { signal: AbortSignal }) =>
                        new Promise((_resolve, reject: (reason: Error) => void) => {
                            init.signal.addEventListener('abort', () => {
                                reject(new DOMException('The operation was aborted.', 'AbortError'));
                            });
                        })
                )
            );
            const abortController = new AbortController();

            const preview = previewFile({ signal: abortController.signal });
            abortController.abort();

            await expect(preview).rejects.toMatchObject({ name: 'AbortError' });
        });
    });

    // A file the browser already holds, such as one in its private file system, is read from its blob, not fetched.
    describe('reading a blob', () => {
        it('reads only the start of a larger blob, without fetching, and reports the preview as not complete', async () => {
            const fetchMock = stubFetchBytes('');

            const preview = await previewBlob({ blob: new Blob(['name,age\nAda,36\nAlan,41\n']), chunkSize: 12 });

            expect(fetchMock).not.toHaveBeenCalled();
            expect(preview.bytes).toEqual(new TextEncoder().encode('name,age\nAda'));
            expect(preview.isComplete).toBe(false);
            expect(preview.text).toBe('name,age');
        });

        it('reports a blob no larger than the chunk size as complete and keeps its last line', async () => {
            const preview = await previewBlob({ blob: new Blob(['name,age\nAda,36']), chunkSize: 15 });

            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBe('name,age\nAda,36');
        });

        it('reads the extension from the name given', async () => {
            const preview = await previewBlob({ blob: new Blob([MARKDOWN_TEXT]), name: 'notes.md' });

            expect(preview.dataFormatId).toBe('markdown');
            expect(preview.dataFormatSourceId).toBe('extension');
        });

        it('reads the MIME type given before the extension', async () => {
            const preview = await previewBlob({ blob: new Blob([MARKDOWN_TEXT]), mimeType: 'text/markdown', name: 'notes.txt' });

            expect(preview.dataFormatSourceId).toBe('mimeType');
        });

        it('decodes text in the encoding chosen, and still reports the encoding detected', async () => {
            const preview = await previewBlob({ blob: new Blob([encodeMacRomanCSV()]), encodingId: 'macroman' });

            expect(preview.decodedEncodingId).toBe('macroman');
            expect(preview.encodingSourceId).toBe('detection');
            expect(preview.text).toContain('Hélène Dubois,Orléans');
        });

        it('returns nothing to preview for an empty blob', async () => {
            const preview = await previewBlob({ blob: new Blob([]) });

            expect(preview.bytes).toEqual(new Uint8Array(0));
            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBeUndefined();
        });

        it('leaves the bytes held from the last fetch, so the fetched file can still be read again without a fetch', async () => {
            const fetchMock = stubFetchBytes('a,b\n', true);
            await previewFile();

            await previewBlob({ blob: new Blob(['c,d\n']) });
            await previewFile({ canReuseBytes: true });

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        it('stops when the signal is already aborted, without reading the blob', async () => {
            const blob = new Blob(['a,b\n']);
            const sliceSpy = vi.spyOn(blob, 'slice');
            const abortController = new AbortController();
            abortController.abort();

            await expect(previewBlob({ blob, signal: abortController.signal })).rejects.toMatchObject({ name: 'AbortError' });
            expect(sliceSpy).not.toHaveBeenCalled();
        });

        it('stops when the signal is aborted while the blob is read', async () => {
            const abortController = new AbortController();
            const blob = new Blob(['a,b\n']);
            const slice = blob.slice(0);
            vi.spyOn(slice, 'arrayBuffer').mockImplementation(() => {
                abortController.abort();
                return Promise.resolve(new ArrayBuffer(0));
            });
            vi.spyOn(blob, 'slice').mockReturnValue(slice);

            await expect(previewBlob({ blob, signal: abortController.signal })).rejects.toMatchObject({ name: 'AbortError' });
        });
    });

    // A preview of a whole file keeps its last line. A preview cut short ends part-way through a line, which is dropped.
    // The bytes of the last file fetched are held for every 'Tool', because the connector makes a new one for each preview.
    describe('reading a file again', () => {
        it('fetches the file again unless told its bytes can be reused', async () => {
            const fetchMock = stubFetchBytes('a,b\n');

            await previewFile();
            await previewFile();

            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it('times the fetch apart from reading the bytes, and reports no fetch for the bytes it holds', async () => {
            let clockTime = 1000;
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => clockTime);
            vi.stubGlobal(
                'fetch',
                vi.fn(() => {
                    clockTime += 30; // The file takes 30 ms to arrive.
                    return Promise.resolve(new Response('a,b\n'));
                })
            );

            const firstPreview = await previewFile();
            const secondPreview = await previewFile({ canReuseBytes: true });
            clock.mockRestore();

            expect(firstPreview.fetchDuration).toBe(30);
            expect(firstPreview.readDuration).toBe(0); // The fetch's 30 ms is not counted as reading.
            expect(secondPreview.fetchDuration).toBe(0);
        });

        it('times loading the decoder tool as getting ready, apart from reading the bytes', async () => {
            let clockTime = 1000;
            const clock = vi.spyOn(performance, 'now').mockImplementation(() => clockTime);
            vi.stubGlobal(
                'fetch',
                vi.fn(() => Promise.resolve(new Response('a,b\n')))
            );
            vi.mocked(constructTextDecoder).mockImplementationOnce(() => {
                clockTime += 15; // The decoder tool takes 15 ms to load.
                return Promise.resolve(new TextDecoder('windows-1252')); // Stands in for the decoder tool's 'cp850' decoder.
            });

            const preview = await previewFile({ encodingId: 'cp850' });
            clock.mockRestore();

            expect(preview.startDuration).toBe(15);
            expect(preview.readDuration).toBe(0); // The decoder's 15 ms is not counted as reading.
        });

        it('decodes the bytes it holds with another encoding, without fetching again', async () => {
            const fetchMock = stubFetchBytes(encodeSingleByte('Имя,Город\nАнна,Москва\n'), true);

            const firstPreview = await previewFile({ encodingId: 'windows-1251' });
            const secondPreview = await previewFile({ canReuseBytes: true, encodingId: 'windows-1252' });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(firstPreview.text).toBe('Имя,Город\nАнна,Москва\n');
            expect(secondPreview.decodedEncodingId).toBe('windows-1252');
            expect(secondPreview.text).toBe('Èìÿ,Ãîðîä\nÀííà,Ìîñêâà\n');
            expect(secondPreview.bytes).toEqual(firstPreview.bytes);
            expect(secondPreview.isComplete).toBe(firstPreview.isComplete);
        });

        it('fetches when the bytes it holds are another file’s', async () => {
            stubFetchBytes(MARKDOWN_TEXT);
            await previewFile({ url: MARKDOWN_URL });
            const fetchMock = stubFetchBytes('a,b\n', true);

            const preview = await previewFile({ canReuseBytes: true });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(preview.text).toBe('a,b\n');
        });

        it('fetches when more is asked for than it holds of a file with more to give', async () => {
            stubFetchBytes('a,b\n1,2\n');
            await previewFile({ chunkSize: 8 });
            const fetchMock = stubFetchBytes('a,b\n1,2\n3,4\n');

            const preview = await previewFile({ canReuseBytes: true, chunkSize: 12 });

            expect(fetchMock).toHaveBeenCalledWith(CSV_URL, expect.objectContaining({ headers: { Range: 'bytes=0-11' } }));
            expect(preview.bytes).toHaveLength(12);
        });

        it('reads a whole file it holds again, however much is asked for', async () => {
            const fetchMock = stubFetchBytes('a,b\n1,2\n', true);
            await previewFile();

            const preview = await previewFile({ canReuseBytes: true, chunkSize: 1_000_000 });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(preview.text).toBe('a,b\n1,2\n');
            expect(preview.isComplete).toBe(true);
        });

        it('gives only as much as is asked for of the bytes it holds, and says they are not the whole file', async () => {
            const fetchMock = stubFetchBytes('a,b\n1,2\n', true);
            await previewFile();

            const preview = await previewFile({ canReuseBytes: true, chunkSize: 4 });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(preview.bytes).toEqual(new TextEncoder().encode('a,b\n'));
            expect(preview.isComplete).toBe(false);
        });

        it('holds an empty file', async () => {
            const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 416 }));
            vi.stubGlobal('fetch', fetchMock);
            await previewFile();

            const preview = await previewFile({ canReuseBytes: true });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(preview.bytes).toHaveLength(0);
            expect(preview.isComplete).toBe(true);
        });

        it('holds nothing after a fetch fails, so the next read fetches', async () => {
            stubFetchBytes('a,b\n');
            await previewFile();
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Not Found', { status: 404 })));
            await expect(previewFile()).rejects.toThrow();
            const fetchMock = stubFetchBytes('c,d\n', true);

            const preview = await previewFile({ canReuseBytes: true });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(preview.text).toBe('c,d\n');
        });

        it('keeps the bytes it holds as they were when a caller changes the ones it was given', async () => {
            stubFetchBytes('a,b\n', true);
            const firstPreview = await previewFile();
            firstPreview.bytes.fill(0x78);

            const secondPreview = await previewFile({ canReuseBytes: true });
            secondPreview.bytes.fill(0x79);

            const thirdPreview = await previewFile({ canReuseBytes: true });

            expect(thirdPreview.text).toBe('a,b\n');
        });

        it('stops when the signal is already aborted, without reading the bytes it holds', async () => {
            const fetchMock = stubFetchBytes('a,b\n', true);
            await previewFile();
            const controller = new AbortController();
            controller.abort();

            await expect(previewFile({ canReuseBytes: true, signal: controller.signal })).rejects.toThrow();
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });
    });

    describe('completeness', () => {
        it('reports a whole file as complete and keeps its last line', async () => {
            stubFetchBytes('name,age\nAda,36', true);

            const preview = await previewFile();

            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBe('name,age\nAda,36');
        });

        it('reports the start of a larger file as not complete, and drops its partial last line', async () => {
            stubFetchBytes('name,age\nAda,36\nGra');

            const preview = await previewFile();

            expect(preview.isComplete).toBe(false);
            expect(preview.text).toBe('name,age\nAda,36');
        });

        it('reports a range that reaches the end of the file as complete', async () => {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('a,b\n1,2', { status: 206, headers: { 'Content-Range': 'bytes 0-6/7' } })));

            const preview = await previewFile();

            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBe('a,b\n1,2');
        });

        it('reports a range with no total as complete when the store sent fewer bytes than asked for', async () => {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('a,b\n1,2', { status: 206 })));

            const preview = await previewFile();

            expect(preview.isComplete).toBe(true);
        });

        it('reports a range with no total as not complete when the store sent every byte asked for', async () => {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('a,b\n1,23', { status: 206 })));

            const preview = await previewFile({ chunkSize: 8 });

            expect(preview.isComplete).toBe(false);
            expect(preview.text).toBe('a,b');
        });

        it.each([
            ['Windows', 'name,age\r\nAda,36\r\nGra'],
            ['classic Mac', 'name,age\rAda,36\rGra']
        ])('drops the partial last line of a preview with %s line endings', async (_description, text) => {
            stubFetchBytes(text);

            const preview = await previewFile();

            expect(preview.text).toBe(text.slice(0, text.lastIndexOf('Ada,36') + 'Ada,36'.length));
        });

        it.each([
            ['little-endian, with Windows line endings', encodeUTF16('a,b\r\n1,2\r\n3,', false)],
            ['big-endian', encodeUTF16('a,b\n1,2\n3,', true)]
        ])('drops the partial last line of a UTF-16 preview, %s', async (_description, bytes) => {
            stubFetchBytes(bytes);

            const preview = await previewFile();

            expect(preview.text).toMatch(/^a,b\r?\n1,2$/);
        });

        it('does not cut a UTF-16 preview at a byte that only looks like a line break', async () => {
            stubFetchBytes(encodeUTF16('a\nb\nĊc', false)); // 'Ċ' is U+010A, so its low byte is the line feed's 0x0A.

            const preview = await previewFile();

            expect(preview.text).toBe('a\nb');
        });

        it('leaves out a character cut in two at the end of the preview', async () => {
            stubFetchBytes(new TextEncoder().encode('Hélène').subarray(0, 5)); // 'H', 'é' and 'l' take four bytes; the fifth starts 'è'.

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8');
            expect(preview.text).toBe('Hél');
        });

        it('keeps all of a preview cut short with no line break in it', async () => {
            stubFetchBytes('name,age,city');

            const preview = await previewFile();

            expect(preview.text).toBe('name,age,city');
        });

        it('returns nothing to preview for an empty file', async () => {
            stubFetchBytes('');

            expect(await previewFile()).toEqual({
                bytes: new Uint8Array(0),
                dataFormatId: undefined,
                dataFormatSourceId: undefined,
                encodingId: undefined,
                encodingConfidenceLevel: undefined,
                encodingSourceId: undefined,
                encodingCandidates: undefined,
                replacementCharacterCount: undefined,
                fetchDuration: expect.any(Number) as number,
                fileTypeConfig: undefined,
                isComplete: true,
                readDuration: expect.any(Number) as number,
                startDuration: 0,
                text: undefined
            });
        });

        it('returns nothing to preview for an empty file the store will not send a range of', async () => {
            vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(undefined, { status: 416, statusText: 'Range Not Satisfiable' })));

            const preview = await previewFile();

            expect(preview.bytes).toEqual(new Uint8Array(0));
            expect(preview.isComplete).toBe(true);
            expect(preview.text).toBeUndefined();
        });
    });

    describe('encodings', () => {
        it.each([
            ['utf-8-sig', [0xef, 0xbb, 0xbf, 0x61, 0x0a]],
            ['utf-16-be', [0xfe, 0xff, 0x00, 0x61, 0x00, 0x0a]],
            ['utf-16-le', [0xff, 0xfe, 0x61, 0x00, 0x0a, 0x00]]
        ])('reads a %s byte order mark with full confidence, and leaves the mark out of the text', async (encodingId, bytes) => {
            stubFetchBytes(new Uint8Array(bytes), true);

            const preview = await previewFile();

            expect(preview.encodingId).toBe(encodingId);
            expect(preview.encodingConfidenceLevel).toBe(1);
            expect(preview.encodingCandidates).toEqual([{ confidenceLevel: 1, id: encodingId }]);
            expect(preview.text).toBe('a\n');
        });

        it('reads text that is valid UTF-8 as UTF-8, with full confidence', async () => {
            stubFetchBytes('name,city\nHélène Dubois,Orléans\nNoël Béranger,Nîmes\n');

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8');
            expect(preview.encodingConfidenceLevel).toBe(1);
            expect(preview.encodingCandidates).toEqual([{ confidenceLevel: 1, id: 'utf-8' }]);
            expect(preview.text).toBe('name,city\nHélène Dubois,Orléans\nNoël Béranger,Nîmes');
        });

        it('assumes UTF-8 for text that is all ASCII, as it gives no evidence of its encoding', async () => {
            stubFetchBytes('name,age\nAda,36\n');

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8');
            expect(preview.encodingConfidenceLevel).toBeUndefined();
            expect(preview.encodingCandidates).toEqual([]);
        });

        it('decodes with the first candidate the browser can decode, when only the decoder tool decodes the best and it is a near guess', async () => {
            stubFetchBytes(encodeMacRomanCSV());

            const preview = await previewFile();

            expect(preview.encodingCandidates?.[0]?.id).toBe('maclatin2');
            expect(preview.encodingCandidates?.[0]?.confidenceLevel).toBeLessThan(0.1);
            expect(preview.encodingId).toBe('macroman');
            expect(preview.text).toContain('Hélène Dubois,Orléans');
        });

        it.each([
            ['uses the best candidate that only the decoder tool decodes once it is 10% sure', 0.1, 'cp850'],
            ['passes over one under 10% sure for the first the browser decodes', 0.099, 'windows-1252']
        ])('%s', async (_description, confidence, encodingId) => {
            stubFetchBytes(new Uint8Array([0x4a, 0x81, 0x72, 0x67, 0x65, 0x6e, 0x0a]), true); // 'Jürgen' in 'cp850'.
            vi.mocked(detectAll).mockReturnValueOnce([buildDetection('cp850', confidence), buildDetection('windows-1252', 0.09)]);
            vi.mocked(constructTextDecoder).mockResolvedValueOnce(new TextDecoder('windows-1252')); // Stands in for the decoder tool, which comes from the network.

            const preview = await previewFile();

            expect(preview.encodingId).toBe(encodingId);
            expect(preview.decodedEncodingId).toBe(encodingId);
            expect(preview.encodingSourceId).toBe('detection');
            expect(constructTextDecoder).toHaveBeenLastCalledWith(encodingId, TOOL_CONFIGS);
        });

        it('passes over a candidate nothing can decode, whatever its confidence', async () => {
            stubFetchBytes(new Uint8Array([0x4a, 0x81, 0x72, 0x67, 0x65, 0x6e, 0x0a]), true);
            vi.mocked(detectAll).mockReturnValueOnce([buildDetection('cp1006', 0.9), buildDetection('windows-1252', 0.2)]);

            const preview = await previewFile();

            expect(preview.encodingCandidates?.[0]?.id).toBe('cp1006');
            expect(preview.encodingId).toBe('windows-1252');
        });

        it('uses a best candidate under 10% sure that only the decoder tool decodes when the browser decodes none of them', async () => {
            stubFetchBytes(new Uint8Array([0x4a, 0x81, 0x72, 0x67, 0x65, 0x6e, 0x0a]), true);
            vi.mocked(detectAll).mockReturnValueOnce([buildDetection('cp850', 0.04)]);
            vi.mocked(constructTextDecoder).mockResolvedValueOnce(new TextDecoder('windows-1252'));

            const preview = await previewFile();

            expect(preview.encodingId).toBe('cp850');
            expect(preview.encodingSourceId).toBe('detection');
        });

        it('assumes UTF-8 when no candidate can be decoded', async () => {
            stubFetchBytes(new Uint8Array([0x4a, 0x81, 0x72, 0x67, 0x65, 0x6e, 0x0a]), true);
            vi.mocked(detectAll).mockReturnValueOnce([buildDetection('cp1006', 0.9)]);

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8');
            expect(preview.encodingSourceId).toBe('fallback');
        });

        it.each([
            ['windows-1251', 'Все люди рождаются свободными и равными в своем достоинстве и правах.'],
            ['windows-1252', 'Tous les êtres humains naissent libres et égaux en dignité et en droits.']
        ])('detects and decodes %s text', async (encodingId, text) => {
            stubFetchBytes(encodeSingleByte(`${text}\n`));

            const preview = await previewFile();

            expect(preview.encodingId).toBe(encodingId);
            expect(preview.text).toBe(text);
        });

        it("reports the best candidate's encoding and confidence", async () => {
            stubFetchBytes(encodeSingleByte('Tous les êtres humains naissent libres et égaux en dignité et en droits.\n'));

            const preview = await previewFile();

            expect(preview.encodingId).toBe(preview.encodingCandidates?.[0]?.id);
            expect(preview.encodingConfidenceLevel).toBe(preview.encodingCandidates?.[0]?.confidenceLevel);
        });

        it('lists every candidate jschardet detects, best first, down to the lowest confidence that shows as 1%', async () => {
            stubFetchBytes(encodeMacRomanCSV());

            const preview = await previewFile();
            const confidenceLevels = preview.encodingCandidates?.map(({ confidenceLevel = 0 }) => confidenceLevel) ?? [];

            expect(confidenceLevels.length).toBeGreaterThan(1);
            expect(confidenceLevels.every((confidenceLevel) => confidenceLevel >= 0.005)).toBe(true);
            expect(preview.encodingCandidates?.map(({ id }) => id)).toContain('macroman');
            expect(confidenceLevels).toEqual(confidenceLevels.toSorted((left, right) => right - left));
            expect(confidenceLevels.every((confidenceLevel) => confidenceLevel < 0.2)).toBe(true);
        });

        it('lists only encoding ids, in lower case', async () => {
            stubFetchBytes(encodeSingleByte('Все люди рождаются свободными и равными в своем достоинстве и правах.\n'));

            const preview = await previewFile();

            expect(preview.encodingCandidates?.every(({ id }) => id === id.toLowerCase())).toBe(true);
        });
    });

    describe('how the encoding was found', () => {
        it.each([
            ['a byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a]), 'byteOrderMark'],
            ['text that is all ASCII', new TextEncoder().encode('name,age\nAda,36\n'), 'asciiAssumption'],
            ['text that is valid UTF-8', new TextEncoder().encode('name,city\nHélène,Orléans\n'), 'utf8Validation'],
            ['text that jschardet identifies', encodeSingleByte('Tous les êtres humains naissent libres et égaux en dignité et en droits.\n'), 'detection']
        ])('reports %s', async (_description, bytes, encodingSourceId) => {
            stubFetchBytes(bytes);

            const preview = await previewFile();

            expect(preview.encodingSourceId).toBe(encodingSourceId);
        });

        it('counts no replacement characters when the encoding fits the text', async () => {
            stubFetchBytes(encodeSingleByte('Tous les êtres humains naissent libres et égaux en dignité et en droits.\n'));

            const preview = await previewFile();

            expect(preview.replacementCharacterCount).toBe(0);
        });

        it('counts the replacement characters when the encoding chosen does not fit the text', async () => {
            stubFetchBytes(encodeSingleByte('name,city\nHélène,Orléans\n'));

            const preview = await previewFile({ encodingId: 'utf-8' });

            expect(preview.text).toBe(`name,city\nH${REPLACEMENT_CHARACTER}l${REPLACEMENT_CHARACTER}ne,Orl${REPLACEMENT_CHARACTER}ans`);
            expect(preview.replacementCharacterCount).toBe(3);
        });
    });

    describe('text formats', () => {
        // The JSON and JSON Lines checks have their own tests. These check the preview hands them its text, with the
        // unfinished last line already dropped, and falls back to delimited text.
        it.each([
            ['JSON cut off part way through a line', '[\n  {"name": "Ada"},\n  {"name": "Gra', 'json'],
            ['JSON Lines cut off part way through a record', '{"name": "Ada"}\n{"name": "Grace"}\n{"name": "Kath', 'jsonl'],
            ['JSON after a UTF-8 byte order mark', `${BYTE_ORDER_MARK}{"name": "Ada"}\n`, 'json'],
            ['text that is neither JSON nor JSON Lines', '[Id],[Name]\n1,"Smith, J"\n', 'dtv']
        ])('reads %s as %s', async (_description, text, dataFormatId) => {
            stubFetchBytes(text);

            const preview = await previewFile();

            expect(preview.dataFormatId).toBe(dataFormatId);
        });

        it.each([
            ['JSON', 'people.txt', '{"name": "Ada"}\n', 'json'],
            ['JSON Lines', 'people.txt', '{"name": "Ada"}\n{"name": "Grace"}\n', 'jsonl'],
            ['JSON', 'notes.md', '{"name": "Ada"}\n', 'json']
        ])('recognises %s in %s before reading the extension', async (_description, fileName, text, dataFormatId) => {
            stubFetchBytes(text);

            const preview = await previewFile({ url: `${URL_PREFIX}/${fileName}` });

            expect(preview.dataFormatId).toBe(dataFormatId);
        });

        it.each([
            ['notes.md', 'markdown'],
            ['README.MARKDOWN', 'markdown'],
            ['notes.txt', 'dtv'],
            ['server.log', 'dtv'],
            ['README', 'dtv']
        ])('reads %s as %s, as only markdown is known by its extension', async (fileName, dataFormatId) => {
            stubFetchBytes(MARKDOWN_TEXT);

            const preview = await previewFile({ url: `${URL_PREFIX}/${fileName}` });

            expect(preview.dataFormatId).toBe(dataFormatId);
            expect(preview.text).toBe('# Title\n\nSome words, and more words.');
        });

        it.each([
            ['notes.txt', 'text/markdown', 'markdown'],
            ['notes.txt', 'Text/Markdown', 'markdown'],
            ['notes.txt', 'text/markdown; charset=UTF-8', 'markdown'],
            ['notes.md', 'text/plain', 'dtv'],
            ['notes.md', 'application/octet-stream', 'markdown'],
            ['notes.md', '', 'markdown']
        ])('reads %s with MIME type %j as %s, as the type decides before the extension', async (fileName, mimeType, dataFormatId) => {
            stubFetchBytes(MARKDOWN_TEXT);

            const preview = await previewFile({ mimeType, url: `${URL_PREFIX}/${fileName}` });

            expect(preview.dataFormatId).toBe(dataFormatId);
        });

        it.each([
            ['JSON', 'people.txt', undefined, '{"name": "Ada"}\n', 'jsonSyntax'],
            ['JSON Lines', 'people.txt', undefined, '{"name": "Ada"}\n{"name": "Grace"}\n', 'jsonSyntax'],
            ['markdown by its MIME type', 'notes.txt', 'text/markdown', MARKDOWN_TEXT, 'mimeType'],
            ['markdown by its extension', 'notes.md', undefined, MARKDOWN_TEXT, 'extension'],
            ['delimited text, by default', 'people.csv', undefined, 'name,age\nAda,36\n', 'default']
        ])('reports how %s was recognised', async (_description, fileName, mimeType, text, dataFormatSourceId) => {
            stubFetchBytes(text);

            const preview = await previewFile({ ...(mimeType != null && { mimeType }), url: `${URL_PREFIX}/${fileName}` });

            expect(preview.dataFormatSourceId).toBe(dataFormatSourceId);
        });

        it('identifies no file type for text', async () => {
            stubFetchBytes('name,age\nAda,36\n');

            const preview = await previewFile();

            expect(preview.fileTypeConfig).toBeUndefined();
        });
    });

    describe('identified file types', () => {
        it.each(DATA_FILE_SAMPLES)('reports a %s file as its data format, with no encoding', async (extension, bytes, dataFormatId) => {
            stubFetchBytes(bytes);

            const preview = await previewFile();

            expect(preview.fileTypeConfig?.ext).toBe(extension);
            expect(preview.dataFormatId).toBe(dataFormatId);
            expect(preview.dataFormatSourceId).toBe('fileContent');
            expect(preview.encodingId).toBeUndefined();
            expect(preview.encodingConfidenceLevel).toBeUndefined();
            expect(preview.encodingSourceId).toBeUndefined();
            expect(preview.encodingCandidates).toBeUndefined();
            expect(preview.replacementCharacterCount).toBeUndefined();
        });

        it.each([
            ['pdf', PDF_BYTES],
            ['png', PNG_BYTES]
        ])('identifies a %s file, which is not data, with no format', async (extension, bytes) => {
            stubFetchBytes(bytes);

            const preview = await previewFile();

            expect(preview.fileTypeConfig?.ext).toBe(extension);
            expect(preview.dataFormatId).toBeUndefined();
            expect(preview.dataFormatSourceId).toBeUndefined();
            expect(preview.encodingId).toBeUndefined();
        });

        it('shows a binary file one character per byte, with control characters as dots', async () => {
            stubFetchBytes(PNG_BYTES);

            const preview = await previewFile();

            expect(preview.text).toBe(`${PER_MILLE_SIGN}PNG\r\n${MIDDLE_DOT}\n${MIDDLE_DOT.repeat(3)}\rIHDR`); // 0x89 is '‰' in Windows-1252.
        });

        it('shows the delete and C1 control characters as dots, and keeps tabs', async () => {
            stubFetchBytes(new Uint8Array([...new TextEncoder().encode('PAR1'), 0x09, 0x7f, 0x81, 0x9d, 0x41]));

            const preview = await previewFile();

            expect(preview.text).toBe(`PAR1\t${MIDDLE_DOT.repeat(3)}A`);
        });

        it('keeps every byte of a binary file cut short, as it has no lines', async () => {
            stubFetchBytes(PDF_BYTES);

            const preview = await previewFile();

            expect(preview.isComplete).toBe(false);
            expect(preview.text).toBe('%PDF-1.7\n');
        });
    });

    // XML states its own encoding, so no candidates are listed and the encoding found is certain.
    describe('XML', () => {
        it('decodes XML in the encoding its declaration names', async () => {
            stubFetchBytes(encodeSingleByte('<?xml version="1.0" encoding="ISO-8859-1"?>\n<name>Hélène</name>\n'));

            const preview = await previewFile();

            expect(preview.fileTypeConfig?.ext).toBe('xml');
            expect(preview.dataFormatId).toBe('xml');
            expect(preview.encodingId).toBe('ISO-8859-1');
            expect(preview.encodingConfidenceLevel).toBe(1);
            expect(preview.encodingSourceId).toBe('xmlDeclaration');
            expect(preview.encodingCandidates).toBeUndefined();
            expect(preview.replacementCharacterCount).toBe(0);
            expect(preview.text).toBe('<?xml version="1.0" encoding="ISO-8859-1"?>\n<name>Hélène</name>');
        });

        it('reads an encoding declared in single quotes', async () => {
            stubFetchBytes(encodeSingleByte("<?xml version='1.0' encoding='windows-1252'?>\n<name>Hélène</name>\n"));

            const preview = await previewFile();

            expect(preview.encodingId).toBe('windows-1252');
            expect(preview.text).toBe("<?xml version='1.0' encoding='windows-1252'?>\n<name>Hélène</name>");
        });

        it('decodes XML without an encoding declaration as UTF-8', async () => {
            stubFetchBytes('<?xml version="1.0"?>\n<name>Hélène</name>\n');

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8');
            expect(preview.encodingConfidenceLevel).toBe(1);
            expect(preview.encodingSourceId).toBe('xmlDefault');
            expect(preview.text).toBe('<?xml version="1.0"?>\n<name>Hélène</name>');
        });

        it('decodes XML by its UTF-16 byte order mark', async () => {
            stubFetchBytes(encodeUTF16('<?xml version="1.0" encoding="UTF-16"?>\n<name>Hélène</name>\n', false));

            const preview = await previewFile();

            expect(preview.fileTypeConfig?.ext).toBe('xml');
            expect(preview.encodingId).toBe('utf-16-le');
            expect(preview.encodingSourceId).toBe('byteOrderMark');
            expect(preview.text).toBe('<?xml version="1.0" encoding="UTF-16"?>\n<name>Hélène</name>');
        });

        it('decodes XML by its UTF-8 byte order mark, ahead of its declaration', async () => {
            stubFetchBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('<?xml version="1.0" encoding="ISO-8859-1"?>\n<name>Hélène</name>\n')]));

            const preview = await previewFile();

            expect(preview.encodingId).toBe('utf-8-sig');
            expect(preview.text).toBe('<?xml version="1.0" encoding="ISO-8859-1"?>\n<name>Hélène</name>');
        });

        it('decodes as UTF-8 when the declared encoding cannot be decoded, and still reports the declared encoding', async () => {
            stubFetchBytes('<?xml version="1.0" encoding="x-made-up"?>\n<name>Hélène</name>\n');

            const preview = await previewFile();

            expect(preview.encodingId).toBe('x-made-up');
            expect(preview.encodingSourceId).toBe('xmlDeclaration');
            expect(preview.decodedEncodingId).toBe('utf-8');
            expect(preview.text).toBe('<?xml version="1.0" encoding="x-made-up"?>\n<name>Hélène</name>');
        });
    });

    // A chosen encoding is used to decode the text. Detection still runs and is reported unchanged.
    describe('with a chosen encoding', () => {
        it('decodes text in the encoding chosen, and still reports the encoding detected', async () => {
            stubFetchBytes(encodeMacRomanCSV());

            const preview = await previewFile({ encodingId: 'macroman' });

            expect(preview.decodedEncodingId).toBe('macroman');
            expect(preview.encodingId).toBe('macroman');
            expect(preview.encodingSourceId).toBe('detection');
            expect(preview.text).toContain('Hélène Dubois,Orléans');
        });

        it('reports the detected encoding, not the chosen one, when they differ', async () => {
            stubFetchBytes(encodeSingleByte('Tous les êtres humains naissent libres et égaux en dignité et en droits.\n'));

            const preview = await previewFile({ encodingId: 'utf-8' });

            expect(preview.encodingId).toBe('windows-1252');
            expect(preview.encodingSourceId).toBe('detection');
            expect(preview.decodedEncodingId).toBe('utf-8');
        });

        it('still lists the candidates detected', async () => {
            stubFetchBytes(encodeMacRomanCSV());

            const preview = await previewFile({ encodingId: 'macroman' });

            expect(preview.encodingCandidates?.[0]?.id).toBe('maclatin2');
            expect(preview.encodingCandidates?.map(({ id }) => id)).toContain('macroman');
        });

        it('decodes an encoding chosen that the browser cannot decode with the shared decoder, handing it the tool configs', async () => {
            stubFetchBytes(
                new Uint8Array([...new TextEncoder().encode('name,city\nJ'), 0x81, ...new TextEncoder().encode('rgen,M'), 0x81, ...new TextEncoder().encode('nchen\n')])
            );
            // Stands in for the decoder tool's 'cp850' decoder, in which 0x81 is 'ü'.
            const decode = (input?: Uint8Array): string => Array.from(input ?? [], (byte) => (byte === 0x81 ? 'ü' : String.fromCodePoint(byte))).join('');
            vi.mocked(constructTextDecoder).mockResolvedValueOnce({ decode, encoding: 'cp850' });

            const preview = await previewFile({ encodingId: 'cp850' });

            expect(constructTextDecoder).toHaveBeenLastCalledWith('cp850', TOOL_CONFIGS);
            expect(preview.decodedEncodingId).toBe('cp850');
            expect(preview.text).toBe('name,city\nJürgen,München');
            expect(preview.replacementCharacterCount).toBe(0);
        });

        it('decodes as UTF-8 when the encoding chosen cannot be decoded', async () => {
            stubFetchBytes('name,age\nAda,36\n');

            const preview = await previewFile({ encodingId: 'cp500' });

            expect(preview.decodedEncodingId).toBe('utf-8');
            expect(preview.encodingSourceId).toBe('asciiAssumption');
            expect(preview.text).toBe('name,age\nAda,36');
        });

        it('leaves the format to detection', async () => {
            stubFetchBytes('{"name": "Ada"}\n');

            const preview = await previewFile({ encodingId: 'utf-8' });

            expect(preview.dataFormatId).toBe('json');
            expect(preview.dataFormatSourceId).toBe('jsonSyntax');
        });

        it('decodes XML in the encoding chosen, and still reports the encoding its declaration names', async () => {
            stubFetchBytes(encodeSingleByte('<?xml version="1.0" encoding="utf-8"?>\n<name>Hélène</name>\n'));

            const preview = await previewFile({ encodingId: 'iso-8859-1' });

            expect(preview.decodedEncodingId).toBe('iso-8859-1');
            expect(preview.encodingId).toBe('utf-8');
            expect(preview.encodingSourceId).toBe('xmlDeclaration');
            expect(preview.text).toBe('<?xml version="1.0" encoding="utf-8"?>\n<name>Hélène</name>');
        });

        it('leaves a binary file one character per byte, whatever encoding is chosen', async () => {
            stubFetchBytes(PDF_BYTES);

            const preview = await previewFile({ encodingId: 'utf-8' });

            expect(preview.decodedEncodingId).toBeUndefined();
            expect(preview.encodingId).toBeUndefined();
            expect(preview.text).toBe('%PDF-1.7\n');
        });
    });
});

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

// A candidate as jschardet reports one.
function buildDetection(encoding: string, confidence: number): ReturnType<typeof detectAll>[number] {
    return { confidence, encoding, language: null, mimeType: null };
}

function previewBlob({ blob, chunkSize, encodingId, mimeType, name = 'people.csv', signal = new AbortController().signal }: BlobPreviewArguments): Promise<FilePreviewResult> {
    return new Tool(TOOL_CONFIGS).previewBlob(blob, name, signal, chunkSize, mimeType, encodingId);
}

function previewFile({ canReuseBytes, chunkSize, encodingId, mimeType, signal = new AbortController().signal, url = CSV_URL }: PreviewArguments = {}): Promise<FilePreviewResult> {
    return new Tool(TOOL_CONFIGS).previewFile(url, signal, chunkSize, mimeType, encodingId, canReuseBytes);
}

// Answers as the file store does for the start of a larger file: a partial range of a whole file 100 bytes longer. A
// whole file, or an empty one, comes back in full.
function stubFetchBytes(bytes: Uint8Array<ArrayBuffer> | string, isWholeFile = false): ReturnType<typeof vi.fn> {
    const body = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    const init = isWholeFile || body.length === 0 ? {} : { status: 206, headers: { 'Content-Range': `bytes 0-${String(body.length - 1)}/${String(body.length + 100)}` } };
    const fetchMock = vi.fn(() => Promise.resolve(new Response(new Blob([body]), init))); // A new response each time, because a response can be read only once.
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

// Russian letters 'А'–'я' sit 0x350 below their code points in 'windows-1251'; Latin-1 letters keep theirs in 'windows-1252'.
function encodeSingleByte(text: string): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(text, (character) => {
        const codePoint = character.codePointAt(0) ?? 0;
        return codePoint >= 0x4_10 && codePoint <= 0x4_4f ? codePoint - 0x3_50 : codePoint;
    });
}

// A mostly-ASCII CSV in MacRoman, the hard case: too few accented letters for a confident detection.
function encodeMacRomanCSV(): Uint8Array<ArrayBuffer> {
    const text = 'id,name,city\n1,John Smith,London\n2,Hélène Dubois,Orléans\n3,Mary Jones,Leeds\n4,Noël Béranger,Nîmes\n5,Peter Brown,Boston\n';
    const macRomanBytes: Record<string, number> = { é: 0x8e, è: 0x8f, ë: 0x91, î: 0x94 };
    return Uint8Array.from(text, (character) => macRomanBytes[character] ?? character.codePointAt(0) ?? 0);
}

// Each character in two bytes, after the byte order mark. Only for text without characters beyond U+FFFF.
function encodeUTF16(text: string, isBigEndian: boolean): Uint8Array<ArrayBuffer> {
    const bytes = isBigEndian ? [0xfe, 0xff] : [0xff, 0xfe];
    for (const character of text) {
        const codeUnit = character.codePointAt(0) ?? 0;
        bytes.push(...(isBigEndian ? [codeUnit >> 8, codeUnit & 0xff] : [codeUnit & 0xff, codeUnit >> 8]));
    }
    return Uint8Array.from(bytes);
}

// A ZIP holding one file, which is all 'file-type' reads to tell an OpenDocument or Office file apart. Stored, not
// compressed, and with no checksum, which 'file-type' does not check.
function encodeZIPBytes(fileName: string, content: string): Uint8Array<ArrayBuffer> {
    const nameBytes = new TextEncoder().encode(fileName);
    const contentBytes = new TextEncoder().encode(content);
    const header = new Uint8Array(30);
    const headerView = new DataView(header.buffer);
    headerView.setUint32(0, 0x04_03_4b_50, true); // Local file header signature.
    headerView.setUint16(4, 20, true); // Version needed to extract.
    headerView.setUint32(18, contentBytes.length, true); // Compressed size.
    headerView.setUint32(22, contentBytes.length, true); // Uncompressed size.
    headerView.setUint16(26, nameBytes.length, true); // File name length.
    return Uint8Array.from([...header, ...nameBytes, ...contentBytes]);
}

function padBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    return Uint8Array.from([...bytes, ...new Uint8Array(64)]);
}
