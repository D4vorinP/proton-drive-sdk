import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { NodeEntity, NodeType } from '@protontech/drive-sdk';
import { getMockLogger } from '@protontech/drive-sdk/tests/logger';

jest.mock('../../cli', () => ({
    PathType: jest.requireActual('../../cli/paths').PathType,
    getName: jest.requireActual('../../cli/node').getName,
}));
jest.mock('./transferProgress', () => ({
    createTransferProgress: jest.fn(),
}));

import { CommandFileSystemDownload } from './commandFileSystemDownload';

describe('literal paths', () => {
    let root: string;

    beforeEach(() => {
        root = mkdtempSync(path.join(tmpdir(), 'literal-download-'));
        mkdirSync(path.join(root, 'into 1'));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it('is a flag', () => {
        expect(new CommandFileSystemDownload().options['literal-paths']).toMatchObject({
            type: 'boolean',
            default: false,
        });
    });

    it('downloads into the folder as written, not into one its name matches as a pattern', async () => {
        const command = new CommandFileSystemDownload();
        const defaults = Object.fromEntries(
            Object.entries(command.options).map(([name, option]) => [name, option.default]),
        );
        const folder = { uid: 'p', type: NodeType.Folder, name: { ok: true, value: 'photos' } } as NodeEntity;
        const log = jest.spyOn(console, 'log').mockImplementation();

        await command.action({
            logger: getMockLogger(),
            sdk: { async *iterateFolderChildren() {} },
            paths: { getNode: async () => folder },
            args: ['/Drive/photos', path.join(root, 'into [1]')],
            options: { ...defaults, json: true, 'literal-paths': true },
        } as any);
        log.mockRestore();

        expect(existsSync(path.join(root, 'into [1]', 'photos'))).toBe(true);
        expect(existsSync(path.join(root, 'into 1', 'photos'))).toBe(false);
    });
});
