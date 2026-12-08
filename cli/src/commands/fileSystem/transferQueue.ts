import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { Logger, NodeEntity, NodeType, ProtonDriveClient, ValidationError } from '@protontech/drive-sdk';

import { getName } from '../../cli';
import { sanitizePathSegmentForLocalFilesystem } from './downloadPathValidation';
import { resolveLocalPaths } from './localPath';
import { TransferSummary } from './transferSummary';

export const MAX_CONCURRENT_ITEMS = 5;

type QueueItemBase<RemoteDataType> = {
    localPath: string;
    baseName: string;
} & RemoteDataType;

export type QueueItemDirectory<RemoteDataType> = QueueItemBase<RemoteDataType> & {
    kind: 'directory';
};

export type QueueItemFile<RemoteDataType> = QueueItemBase<RemoteDataType> & {
    kind: 'file';
};

export type QueueItem<RemoteDataType> = QueueItemDirectory<RemoteDataType> | QueueItemFile<RemoteDataType>;

export type TransferQueueHandlers<RemoteDataType> = {
    /**
     * Handler for directory items. Returns:
     * * `true` if the directory should be reported as processed successfully,
     * * `false` if the directory should be reported as skipped,
     * * or `undefined` if the directory should not be reported at all.
     */
    onDirectory: (item: QueueItemDirectory<RemoteDataType>) => Promise<boolean | undefined>;
    /**
     * Handler for file items. Returns:
     * * The number of bytes transferred if the file was processed successfully,
     * * `false` if the file should be reported as skipped,
     */
    startFile: (item: QueueItemFile<RemoteDataType>) => Promise<number | false>;
};

export class TransferQueue<RemoteDataType> {
    private queue: QueueItem<RemoteDataType>[] = [];
    private ongoingItems = new Set<Promise<void>>();

    constructor(
        private readonly logger: Logger,
        private readonly summary: TransferSummary,
        private readonly handlers: TransferQueueHandlers<RemoteDataType>,
    ) {}

    async processQueue(): Promise<void> {
        while (this.queue.length > 0) {
            const item = this.queue.shift()!;
            this.updateQueuedCount();

            if (item.kind === 'directory') {
                try {
                    const completed = await this.handlers.onDirectory(item);
                    if (completed === true) {
                        this.recordSuccess(0);
                    } else if (completed === false) {
                        this.recordSkip(item);
                    }
                } catch (error: unknown) {
                    this.recordFailure(item, error);
                }
                continue;
            }

            if (this.ongoingItems.size >= MAX_CONCURRENT_ITEMS) {
                this.logger.debug(`Waiting for ongoing items to finish`);
                await Promise.race(this.ongoingItems);
            }
            const promise = this.handlers
                .startFile(item)
                .then((result) => {
                    if (result === false) {
                        this.recordSkip(item);
                    } else {
                        this.recordSuccess(result);
                    }
                })
                .catch((error: unknown) => {
                    this.recordFailure(item, error);
                });
            this.ongoingItems.add(promise);
            this.updateQueuedCount();
            void promise.finally(() => {
                this.ongoingItems.delete(promise);
                this.updateQueuedCount();
            });
        }
        await Promise.all(this.ongoingItems);
    }

    protected enqueueItem(item: QueueItem<RemoteDataType>): void {
        this.queue.push(item);
        this.updateQueuedCount();
    }

    private updateQueuedCount(): void {
        const queued = this.queue.length + this.ongoingItems.size;
        this.summary.setQueuedCount(queued);
    }

    private recordSuccess(bytes: number): void {
        this.summary.recordSuccess(bytes);
    }

    private recordSkip(item: QueueItem<RemoteDataType>): void {
        this.summary.recordSkip(item.baseName, getItemUid(item));
    }

    private recordFailure(item: QueueItem<RemoteDataType>, error: unknown): void {
        this.summary.recordFailure(item.baseName, error, getItemUid(item));
    }
}

function getItemUid(item: QueueItem<unknown>): string | undefined {
    if ('remoteNode' in item) {
        return (item as QueueItem<{ remoteNode: NodeEntity }>).remoteNode.uid;
    }
    return undefined;
}

export class UploadQueue extends TransferQueue<{ parentNode: NodeEntity }> {
    private readonly excludedFolders: RegExp[];
    private readonly excludedFiles: RegExp[];
    private readonly filesBefore?: Date;
    private readonly skipLinks: boolean;

    constructor(
        logger: Logger,
        summary: TransferSummary,
        handlers: TransferQueueHandlers<{ parentNode: NodeEntity }>,
        exclude: {
            folders?: string[];
            files?: string[];
            folderRegexes?: string[];
            fileRegexes?: string[];
            filesBefore?: Date;
            skipLinks?: boolean;
        } = {},
    ) {
        super(logger, summary, handlers);
        this.excludedFolders = [
            ...(exclude.folders ?? []).map(namePattern),
            ...(exclude.folderRegexes ?? []).map(compileRegex),
        ];
        this.excludedFiles = [
            ...(exclude.files ?? []).map(namePattern),
            ...(exclude.fileRegexes ?? []).map(compileRegex),
        ];
        this.filesBefore = exclude.filesBefore;
        this.skipLinks = exclude.skipLinks ?? false;
    }

    async enqueueLocalPaths(
        localPaths: string[],
        parentNode: NodeEntity,
        options: { literal?: boolean } = {},
    ): Promise<void> {
        for (const localPath of localPaths) {
            const expanded = await resolveLocalPaths(localPath, options);
            for (const absolutePath of expanded) {
                await this.enqueueLocalPath(absolutePath, parentNode);
            }
        }
    }

    async enqueueLocalDirectoryChildren(absolutePath: string, parentNode: NodeEntity): Promise<void> {
        const parentStats = await lstat(absolutePath);
        assertLocalPathIsUploadable(absolutePath, parentStats);
        if (!parentStats.isDirectory()) {
            throw new ValidationError(`Not a directory: ${absolutePath}`);
        }
        const entries = await readdir(absolutePath, { withFileTypes: true });
        for (const ent of entries) {
            if (ent.name === '.' || ent.name === '..' || this.isSkippedLink(ent) || this.isExcluded(ent)) {
                continue;
            }
            const childPath = path.join(absolutePath, ent.name);
            await this.enqueueLocalPath(childPath, parentNode, parentStats.dev);
        }
    }

    private isSkippedLink(ent: Dirent): boolean {
        return this.skipLinks && !ent.isFile() && !ent.isDirectory();
    }

    private isExcluded(ent: Dirent): boolean {
        const patterns = ent.isDirectory() ? this.excludedFolders : ent.isFile() ? this.excludedFiles : [];
        return patterns.some((pattern) => pattern.test(ent.name));
    }

    private async enqueueLocalPath(absolutePath: string, parentNode: NodeEntity, parentDevice?: number): Promise<void> {
        const stats = await lstat(absolutePath);
        assertLocalPathIsUploadable(absolutePath, stats);
        if (parentDevice !== undefined && stats.dev !== parentDevice) {
            throw new ValidationError(`Cannot traverse into a different file system (mount point): ${absolutePath}`);
        }
        const baseName = path.basename(absolutePath);
        if (stats.isDirectory()) {
            this.enqueueItem({ kind: 'directory', localPath: absolutePath, parentNode, baseName });
        } else if (stats.isFile()) {
            // Like the name options, age only judges what is inside an uploaded folder.
            if (parentDevice !== undefined && this.filesBefore && stats.mtimeMs < this.filesBefore.getTime()) {
                return;
            }
            this.enqueueItem({ kind: 'file', localPath: absolutePath, parentNode, baseName });
        } else {
            throw new ValidationError(`Not a regular file or directory: ${absolutePath}`);
        }
    }
}

function compileRegex(pattern: string): RegExp {
    try {
        return new RegExp(pattern);
    } catch (error: unknown) {
        throw new ValidationError(`Invalid regular expression: ${pattern}`, undefined, { cause: error });
    }
}

// Same wildcards as Python's fnmatch.translate, so the app and the fork agree on every name.
function namePattern(pattern: string): RegExp {
    const chars = Array.from(pattern);
    const parts: string[] = [];
    for (let i = 0; i < chars.length; i++) {
        const char = chars[i]!;
        if (char === '*') {
            if (parts.at(-1) !== '.*') {
                parts.push('.*');
            }
        } else if (char === '?') {
            parts.push('.');
        } else if (char === '[') {
            const set = wildcardSet(chars, i + 1);
            if (set) {
                parts.push(set.source);
                i = set.end;
            } else {
                parts.push('\\[');
            }
        } else {
            parts.push(char.replace(/[.+^${}()|\]\\]/g, '\\$&'));
        }
    }
    return new RegExp(`^${parts.join('')}$`, 'su');
}

function wildcardSet(chars: string[], start: number): { source: string; end: number } | undefined {
    let end = start;
    if (chars[end] === '!') {
        end++;
    }
    if (chars[end] === ']') {
        end++;
    }
    while (end < chars.length && chars[end] !== ']') {
        end++;
    }
    if (end >= chars.length) {
        return undefined;
    }
    const negated = chars[start] === '!';
    const members = chars.slice(negated ? start + 1 : start, end);
    const escape = (char: string) => char.replace(/[\\\]\[^-]/, '\\$&');
    const items: string[] = [];
    for (let i = 0; i < members.length; ) {
        if (i + 2 < members.length && members[i + 1] === '-') {
            const [from, to] = [members[i]!, members[i + 2]!];
            if (from.codePointAt(0)! <= to.codePointAt(0)!) {
                items.push(`${escape(from)}-${escape(to)}`);
            }
            i += 3;
        } else {
            items.push(escape(members[i]!));
            i++;
        }
    }
    const source = items.length === 0 ? (negated ? '.' : '(?!)') : `[${negated ? '^' : ''}${items.join('')}]`;
    return { source, end };
}

function assertLocalPathIsUploadable(absolutePath: string, stats: Stats): void {
    if (!stats.isFile() && !stats.isDirectory()) {
        throw new ValidationError(`Not a regular file or directory: ${absolutePath}`);
    }
}

export class DownloadQueue extends TransferQueue<{ remoteNode: NodeEntity }> {
    constructor(
        logger: Logger,
        summary: TransferSummary,
        private readonly sdk: ProtonDriveClient,
        handlers: TransferQueueHandlers<{ remoteNode: NodeEntity }>,
    ) {
        super(logger, summary, handlers);
    }

    async enqueueRemotePaths(
        remotePathStrings: string[],
        localDir: string,
        resolveRemoteNode: (pathString: string) => Promise<NodeEntity>,
    ): Promise<void> {
        const absoluteLocalDir = path.resolve(localDir);
        for (const pathString of remotePathStrings) {
            const node = await resolveRemoteNode(pathString);
            const baseName = sanitizePathSegmentForLocalFilesystem(getName(node));
            const targetPath = path.join(absoluteLocalDir, baseName);
            await this.enqueueRemoteNode(node, targetPath);
        }
    }

    async enqueueRemoteFolderChildren(folderRemoteNode: NodeEntity, localParentPath: string): Promise<void> {
        for await (const child of this.sdk.iterateFolderChildren(folderRemoteNode)) {
            const baseName = sanitizePathSegmentForLocalFilesystem(getName(child));
            const childPath = path.join(localParentPath, baseName);
            await this.enqueueRemoteNode(child, childPath);
        }
    }

    private async enqueueRemoteNode(node: NodeEntity, localPath: string): Promise<void> {
        const absolutePath = path.resolve(localPath);
        const baseName = path.basename(absolutePath);
        if (node.type === NodeType.Folder) {
            this.enqueueItem({ kind: 'directory', remoteNode: node, localPath: absolutePath, baseName });
        } else if (node.type === NodeType.File) {
            this.enqueueItem({ kind: 'file', remoteNode: node, localPath: absolutePath, baseName });
        } else {
            throw new ValidationError(`Unsupported node type for download: ${node.type}`);
        }
    }
}
