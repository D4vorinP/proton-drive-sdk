import { MemberRole, NodeEntity, NodeType, ValidationError } from '@protontech/drive-sdk';

jest.mock('../../cli', () => ({
    ...jest.requireActual('../../cli/formatters'),
    ...jest.requireActual('../../cli/node'),
    PathType: jest.requireActual('../../cli/paths').PathType,
}));

import { type ActionArgs, PathType } from '../../cli';
import { CommandFileSystemList } from './commandFileSystemList';

const author = { ok: true as const, value: 'a@b.c' };

function node(name: string, type: NodeType): NodeEntity {
    return {
        uid: name,
        name: { ok: true, value: name },
        type,
        keyAuthor: author,
        nameAuthor: author,
        directRole: MemberRole.Admin,
        ownedBy: {},
        isShared: false,
        isSharedByUrl: false,
        creationTime: new Date(0),
        modificationTime: new Date(0),
        treeEventScopeId: 'scope',
    };
}

const top = node('top', NodeType.Folder);

function driveOf(children: Record<string, NodeEntity[]>) {
    const listed: string[] = [];
    const sdk = {
        async *iterateFolderChildren(parent: NodeEntity) {
            listed.push(parent.uid);
            yield* children[parent.uid] ?? [];
        },
    };
    return { sdk, listed };
}

function typeOf(path: string): PathType {
    if (path === '/') {
        return PathType.Root;
    }
    return Object.values(PathType).find((type) => path === `/${type}` || path.startsWith(`/${type}/`)) ?? PathType.MyFiles;
}

const paths = {
    getPath: (path: string) => ({ type: typeOf(path), fullPath: path }),
    getNode: async () => top,
    rootPaths: ['/my-files'],
};

async function list(sdk: object, options: { path?: string; recursive?: boolean; type?: string } = {}) {
    const written: string[] = [];
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
    });
    try {
        await new CommandFileSystemList().action({
            sdk,
            photosSdk: sdk,
            paths,
            args: [options.path ?? '/my-files/top'],
            options: { json: true, type: options.type ?? '', recursive: options.recursive ?? true },
        } as unknown as ActionArgs);
    } finally {
        stdout.mockRestore();
    }
    return JSON.parse(written.join(''));
}

describe('filesystem list --recursive', () => {
    const d = node('d', NodeType.Folder);
    const e = node('e', NodeType.Folder);
    const tree = {
        top: [node('a.txt', NodeType.File), d],
        d: [node('c.txt', NodeType.File), e],
        e: [node('f.txt', NodeType.File)],
    };

    it('lists every node below the folder with its path', async () => {
        const items = await list(driveOf(tree).sdk);

        expect(items.map((item: { path: string }) => item.path).sort()).toEqual([
            'a.txt',
            'd',
            'd/c.txt',
            'd/e',
            'd/e/f.txt',
        ]);
        const { path, ...rest } = items.find((item: { path: string }) => item.path === 'd/c.txt');
        expect(path).toBe('d/c.txt');
        expect(rest).toEqual(JSON.parse(JSON.stringify(tree.d[0])));
    });

    it('prints a name that does not decrypt with a null path and does not walk it', async () => {
        const hidden = { ...node('x', NodeType.Folder), name: { ok: false, error: new Error('no key') } } as NodeEntity;
        const { sdk, listed } = driveOf({ top: [hidden], x: [node('inside.txt', NodeType.File)] });

        const items = await list(sdk);

        expect(items).toHaveLength(1);
        expect(items[0].path).toBeNull();
        expect(listed).toEqual(['top']);
    });

    it('lists no more than 4 folders at once', async () => {
        const folders = Array.from({ length: 10 }, (_, i) => node(`f${i}`, NodeType.Folder));
        const held: (() => void)[] = [];
        let open = 0;
        let most = 0;
        const sdk = {
            async *iterateFolderChildren(parent: NodeEntity) {
                if (parent.uid === 'top') {
                    yield* folders;
                    return;
                }
                open += 1;
                most = Math.max(most, open);
                await new Promise<void>((release) => held.push(release));
                open -= 1;
            },
        };
        const releaser = setInterval(() => held.shift()?.(), 5);

        try {
            const items = await list(sdk);
            expect(items).toHaveLength(10);
        } finally {
            clearInterval(releaser);
        }
        expect(most).toBe(4);
    });

    it('fails the whole command when a folder below the top cannot be listed', async () => {
        const sdk = {
            async *iterateFolderChildren(parent: NodeEntity) {
                if (parent.uid === 'd') {
                    throw new Error('listing d failed');
                }
                yield* tree[parent.uid as keyof typeof tree];
            },
        };

        await expect(list(sdk)).rejects.toThrow('listing d failed');
    });

    it('prints only the type asked for but still walks every folder', async () => {
        const items = await list(driveOf(tree).sdk, { type: 'file' });

        expect(items.map((item: { path: string }) => item.path).sort()).toEqual(['a.txt', 'd/c.txt', 'd/e/f.txt']);
    });

    it.each(['/devices/PC/top', '/shared-with-me/top'])('lists every node below %s with its path', async (where) => {
        const items = await list(driveOf(tree).sdk, { path: where });

        expect(items.map((item: { path: string }) => item.path).sort()).toEqual([
            'a.txt',
            'd',
            'd/c.txt',
            'd/e',
            'd/e/f.txt',
        ]);
    });

    it.each(['/', '/devices', '/shared-with-me', '/shared-by-me', '/trash', '/photos-trash'])(
        'refuses %s, where plain list lists no folder',
        async (where) => {
            await expect(list(driveOf(tree).sdk, { path: where })).rejects.toThrow(ValidationError);
        },
    );
});

describe('filesystem list without --recursive', () => {
    it('lists only the folder itself and adds no path', async () => {
        const { sdk, listed } = driveOf({ top: [node('a.txt', NodeType.File), node('d', NodeType.Folder)] });

        const items = await list(sdk, { recursive: false });

        expect(items.map((item: { name: { value: string } }) => item.name.value)).toEqual(['a.txt', 'd']);
        expect(items.every((item: object) => !('path' in item))).toBe(true);
        expect(listed).toEqual(['top']);
    });
});
