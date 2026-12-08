import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    MemberRole,
    NodeEntity,
    NodeType,
    NodeWithSameNameExistsValidationError,
    ThumbnailType,
    ValidationError,
} from '@protontech/drive-sdk';
import { getMockLogger } from '@protontech/drive-sdk/tests/logger';

jest.mock('../../cli', () => ({
    PathType: jest.requireActual('../../cli/paths').PathType,
}));
jest.mock('./transferProgress', () => ({
    createTransferProgress: jest.fn(),
}));
jest.mock('./digest');
jest.mock('./generateThumbnails');
jest.mock('./mediaType', () => ({
    getLocalFileMediaType: () => 'application/octet-stream',
}));
jest.mock('@protontech/drive-sdk/additionalNodeMetadata', () => ({
    generateAdditionalNodeMetadata: async () => ({}),
}));

import { CommandFileSystemUpload, getFileMetadata } from './commandFileSystemUpload';
import { getSha1 } from './digest';
import { generateThumbnails } from './generateThumbnails';
import { ConflictChoice } from './transferConflictResolver';
import type { QueueItemFile } from './transferQueue';

const getSha1Mock = getSha1 as jest.MockedFunction<typeof getSha1>;
const generateThumbnailsMock = generateThumbnails as jest.MockedFunction<typeof generateThumbnails>;

const mockAuthor = { ok: true as const, value: 'a@b.c' };

function mockFolderNode(name: string, uid: string): NodeEntity {
    return {
        uid,
        name: { ok: true, value: name },
        type: NodeType.Folder,
        keyAuthor: mockAuthor,
        nameAuthor: mockAuthor,
        directRole: MemberRole.Admin,
        ownedBy: {},
        isShared: false,
        isSharedByUrl: false,
        creationTime: new Date(),
        modificationTime: new Date(),
        treeEventScopeId: 'scope',
    };
}

describe('getFileMetadata', () => {
    const bunFile = jest.fn();
    const logger = getMockLogger();
    const noAdditionalMetadata: any = async () => ({});

    beforeAll(() => {
        globalThis.Bun = { file: bunFile } as any;
    });

    beforeEach(() => {
        bunFile.mockReset();
        getSha1Mock.mockReset();
        generateThumbnailsMock.mockReset();
    });

    const item: QueueItemFile<{ parentNode: NodeEntity }> = {
        kind: 'file',
        localPath: '/tmp/upload.txt',
        baseName: 'upload.txt',
        parentNode: mockFolderNode('parent', 'p1'),
    };

    function mockBunFile(overrides: { size?: number; lastModified?: number } = {}) {
        const mockFile = {
            size: overrides.size ?? 42,
            lastModified: overrides.lastModified ?? 1_700_000_000_000,
            stream: jest.fn(),
        };
        bunFile.mockReturnValue(mockFile);
        return mockFile;
    }

    it('returns metadata assembled from local file info', async () => {
        const mockFile = mockBunFile();
        getSha1Mock.mockResolvedValue('abc123');
        generateThumbnailsMock.mockResolvedValue([]);

        const result = await getFileMetadata(
            { skipThumbnails: false, logger },
            item,
            'text/plain',
            noAdditionalMetadata,
        );

        expect(getSha1Mock).toHaveBeenCalledWith(item.localPath);
        expect(bunFile).toHaveBeenCalledWith(item.localPath);
        expect(generateThumbnailsMock).toHaveBeenCalledWith('text/plain', item.localPath);
        expect(result.file).toBe(mockFile);
        expect(result.metadata).toEqual({
            mediaType: 'text/plain',
            expectedSize: 42,
            expectedSha1: 'abc123',
            modificationTime: new Date(1_700_000_000_000),
        });
        expect(result.thumbnails).toEqual([]);
    });

    it('omits modificationTime when lastModified is zero', async () => {
        mockBunFile({ size: 10, lastModified: 0 });
        getSha1Mock.mockResolvedValue('deadbeef');
        generateThumbnailsMock.mockResolvedValue([]);

        const result = await getFileMetadata(
            { skipThumbnails: true, logger },
            item,
            'application/octet-stream',
            noAdditionalMetadata,
        );

        expect(result.metadata).toEqual({
            mediaType: 'application/octet-stream',
            expectedSize: 10,
            expectedSha1: 'deadbeef',
            modificationTime: undefined,
        });
    });

    it('skips thumbnail generation when skipThumbnails is true', async () => {
        mockBunFile();
        getSha1Mock.mockResolvedValue('abc123');

        const result = await getFileMetadata(
            { skipThumbnails: true, logger },
            item,
            'image/jpeg',
            noAdditionalMetadata,
        );

        expect(generateThumbnailsMock).not.toHaveBeenCalled();
        expect(result.thumbnails).toEqual([]);
    });

    it('includes generated thumbnails when skipThumbnails is false', async () => {
        mockBunFile();
        getSha1Mock.mockResolvedValue('abc123');
        const thumbnails = [{ type: ThumbnailType.Type1, thumbnail: new Uint8Array([1, 2, 3]) }];
        generateThumbnailsMock.mockResolvedValue(thumbnails);

        const result = await getFileMetadata(
            { skipThumbnails: false, logger },
            item,
            'image/jpeg',
            noAdditionalMetadata,
        );

        expect(result.thumbnails).toBe(thumbnails);
    });

    it('wraps thumbnail generation errors in ValidationError', async () => {
        mockBunFile();
        getSha1Mock.mockResolvedValue('abc123');
        generateThumbnailsMock.mockRejectedValue(new Error('decode failed'));

        await expect(
            getFileMetadata({ skipThumbnails: false, logger }, item, 'image/jpeg', noAdditionalMetadata),
        ).rejects.toThrow(ValidationError);
        await expect(
            getFileMetadata({ skipThumbnails: false, logger }, item, 'image/jpeg', noAdditionalMetadata),
        ).rejects.toThrow(
            'Failed to generate thumbnails (use --skip-thumbnails to upload without thumbnails): decode failed',
        );
    });

    it('wraps non-Error thumbnail generation failures in ValidationError', async () => {
        mockBunFile();
        getSha1Mock.mockResolvedValue('abc123');
        generateThumbnailsMock.mockRejectedValue('decode failed');

        await expect(
            getFileMetadata({ skipThumbnails: false, logger }, item, 'image/jpeg', noAdditionalMetadata),
        ).rejects.toThrow(
            'Failed to generate thumbnails (use --skip-thumbnails to upload without thumbnails): decode failed',
        );
    });
});

describe('uploadFile outcome', () => {
    const logger = getMockLogger();
    const item: QueueItemFile<{ parentNode: NodeEntity }> = {
        kind: 'file',
        localPath: '/src/d/a.bin',
        baseName: 'a.bin',
        parentNode: mockFolderNode('parent', 'p1'),
    };
    const uploaderThatWorks = { uploadFromStream: async () => ({ completion: async () => {} }) };
    const sameName = () => new NodeWithSameNameExistsValidationError('exists', 2500, 'n1');

    beforeAll(() => {
        globalThis.Bun = { file: () => ({ size: 10, lastModified: 0, stream: jest.fn() }) } as any;
    });

    beforeEach(() => {
        getSha1Mock.mockReset();
        getSha1Mock.mockResolvedValue('local-sha1');
    });

    function upload(sdk: object, choice = ConflictChoice.Skip) {
        const events: unknown[][] = [];
        const progress = {
            trackItem: (name: string, size?: number, localPath?: string) => {
                events.push(['track', name, size, localPath]);
                return { onProgress: () => {}, onFinished: (outcome?: string) => events.push(['finished', outcome]) };
            },
            pause: () => {},
            resume: () => {},
            dispose: () => {},
        };
        const ctx = {
            logger,
            sdk,
            json: true,
            skipThumbnails: true,
            progress,
            uploadQueue: {},
            conflictResolver: { resolve: async () => choice },
        };
        const result = (new CommandFileSystemUpload() as any).uploadFile(ctx, item);
        return { events, result };
    }

    it('reports an upload that went through as uploaded, naming the local path', async () => {
        const { events, result } = upload({ getFileUploader: async () => uploaderThatWorks });
        await expect(result).resolves.toBe(10);
        expect(events).toEqual([
            ['track', 'a.bin', 10, '/src/d/a.bin'],
            ['finished', 'uploaded'],
        ]);
    });

    it('reports a file already on Drive with the same SHA-1 as skipped', async () => {
        const sdk = {
            getFileUploader: async () => {
                throw sameName();
            },
            getNode: async () => ({ activeRevision: { claimedDigests: { sha1: 'local-sha1' } } }),
        };
        const { events, result } = upload(sdk);
        await expect(result).resolves.toBe(false);
        expect(events.at(-1)).toEqual(['finished', 'skipped']);
    });

    it('reports an error as failed and still throws it', async () => {
        const { events, result } = upload({
            getFileUploader: async () => {
                throw new Error('boom');
            },
        });
        await expect(result).rejects.toThrow('boom');
        expect(events.at(-1)).toEqual(['finished', 'failed']);
    });

    it('reports an error while resolving a conflict as failed', async () => {
        const sdk = {
            getFileUploader: async () => {
                throw sameName();
            },
            getNode: async () => {
                throw new Error('lost');
            },
        };
        const { events, result } = upload(sdk);
        await expect(result).rejects.toThrow('lost');
        expect(events.at(-1)).toEqual(['finished', 'failed']);
    });

    it('reports a new revision after a conflict as a retry, then uploaded', async () => {
        const sdk = {
            getFileUploader: async () => {
                throw sameName();
            },
            getNode: async () => ({ activeRevision: { claimedDigests: { sha1: 'other' } } }),
            getFileRevisionUploader: async () => uploaderThatWorks,
        };
        const { events, result } = upload(sdk, ConflictChoice.CreateNewRevision);
        await expect(result).resolves.toBe(10);
        expect(events.filter((event) => event[0] === 'finished')).toEqual([
            ['finished', 'retry'],
            ['finished', 'uploaded'],
        ]);
    });
});

describe('exclude options', () => {
    it.each(['exclude-folder', 'exclude-file', 'exclude-folder-regex', 'exclude-file-regex'])(
        '%s can be given more than once',
        (name) => {
            expect(new CommandFileSystemUpload().options[name]).toMatchObject({
                type: 'string',
                multiple: true,
                default: [],
            });
        },
    );

    it('exclude-files-before takes one time and skip-links is a flag', () => {
        const { options } = new CommandFileSystemUpload();
        expect(options['exclude-files-before']).toMatchObject({ type: 'string' });
        expect(options['exclude-files-before']).not.toHaveProperty('multiple', true);
        expect(options['skip-links']).toMatchObject({ type: 'boolean', default: false });
    });
});

describe('leaving files out', () => {
    const logger = getMockLogger();

    function upload(sourceDir: string, options: Record<string, unknown>) {
        const command = new CommandFileSystemUpload();
        const defaults = Object.fromEntries(
            Object.entries(command.options).map(([name, option]) => [name, option.default]),
        );
        const uploadFile = jest.spyOn(command as any, 'uploadFile').mockResolvedValue(1);
        const sdk = { createFolder: jest.fn(async (_parent: NodeEntity, name: string) => mockFolderNode(name, name)) };
        const result = command.action({
            logger,
            sdk,
            paths: { getNode: async () => mockFolderNode('Drive', 'd1') },
            args: [sourceDir, '/Drive'],
            options: { ...defaults, json: true, 'skip-thumbnails': true, ...options },
        } as any);
        return { sdk, uploadFile, result };
    }

    function uploadedNames(uploadFile: jest.SpyInstance) {
        return uploadFile.mock.calls.map(([, item]) => (item as QueueItemFile<unknown>).baseName).sort();
    }

    it('a regular expression that does not compile ends the upload before anything is sent', async () => {
        const { sdk, uploadFile, result } = upload('/src', { 'exclude-file-regex': ['('] });
        await expect(result).rejects.toThrow(ValidationError);
        await expect(result).rejects.toThrow('(');
        expect(uploadFile).not.toHaveBeenCalled();
        expect(sdk.createFolder).not.toHaveBeenCalled();
    });

    it('a time that does not parse ends the upload before anything is sent', async () => {
        const { sdk, uploadFile, result } = upload('/src', { 'exclude-files-before': 'last week' });
        await expect(result).rejects.toThrow(ValidationError);
        await expect(result).rejects.toThrow('last week');
        expect(uploadFile).not.toHaveBeenCalled();
        expect(sdk.createFolder).not.toHaveBeenCalled();
    });

    describe('in a real folder', () => {
        const recent = new Date('2026-06-01T00:00:00Z');
        const old = new Date('2020-01-01T00:00:00Z');
        let root: string;

        beforeEach(() => {
            root = mkdtempSync(path.join(tmpdir(), 'leave-out-'));
            const put = (name: string, mtime: Date) => {
                const file = path.join(root, name);
                writeFileSync(file, 'x');
                utimesSync(file, mtime, mtime);
            };
            put('a.txt', recent);
            put('b.log', recent);
            put('old.txt', old);
            mkdirSync(path.join(root, 'cache-1'));
            put(path.join('cache-1', 'inner.txt'), recent);
            mkdirSync(path.join(root, 'docs'));
            put(path.join('docs', 'c.txt'), recent);
            symlinkSync(path.join(root, 'docs'), path.join(root, 'link'), 'junction');
        });

        afterEach(() => {
            rmSync(root, { recursive: true, force: true });
        });

        it('hands every option to the walk', async () => {
            const log = jest.spyOn(console, 'log').mockImplementation();
            const { sdk, uploadFile, result } = upload(root, {
                'exclude-file-regex': ['\\.log$'],
                'exclude-folder-regex': ['^cache-\\d+$'],
                'exclude-files-before': '2026-01-01T00:00:00Z',
                'skip-links': true,
            });
            await result;
            const summary = JSON.parse(log.mock.calls[0]![0] as string);
            log.mockRestore();
            expect(uploadedNames(uploadFile)).toEqual(['a.txt', 'c.txt']);
            expect(sdk.createFolder.mock.calls.map(([, name]) => name).sort()).toEqual(
                [path.basename(root), 'docs'].sort(),
            );
            expect(summary).toMatchObject({ failedItems: 0, skippedItems: 0 });
        });
    });
});

describe('literal paths', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(path.join(tmpdir(), 'literal-upload-'));
        for (const name of ['a[1].txt', 'a1.txt', 'b {x,y}.txt']) {
            writeFileSync(path.join(root, name), 'x');
        }
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('is a flag', () => {
        expect(new CommandFileSystemUpload().options['literal-paths']).toMatchObject({
            type: 'boolean',
            default: false,
        });
    });

    it('uploads each path as written, not what it matches as a pattern', async () => {
        const command = new CommandFileSystemUpload();
        const defaults = Object.fromEntries(
            Object.entries(command.options).map(([name, option]) => [name, option.default]),
        );
        const uploadFile = jest.spyOn(command as any, 'uploadFile').mockResolvedValue(1);
        const log = jest.spyOn(console, 'log').mockImplementation();

        await command.action({
            logger: getMockLogger(),
            sdk: {},
            paths: { getNode: async () => mockFolderNode('Drive', 'd1') },
            args: [path.join(root, 'a[1].txt'), path.join(root, 'b {x,y}.txt'), '/Drive'],
            options: { ...defaults, json: true, 'skip-thumbnails': true, 'literal-paths': true },
        } as any);
        log.mockRestore();

        const names = uploadFile.mock.calls.map(([, item]) => (item as QueueItemFile<unknown>).baseName).sort();
        expect(names).toEqual(['a[1].txt', 'b {x,y}.txt']);
    });
});
