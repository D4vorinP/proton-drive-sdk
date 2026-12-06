import { createJsonLineProgress } from './jsonLineProgress';

function sink() {
    const lines: string[] = [];
    const progress = createJsonLineProgress((line) => lines.push(line));
    return { lines, progress };
}

describe('createJsonLineProgress', () => {
    it('writes a line when a file starts', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin', 10, '/src/a.bin');
        expect(lines).toEqual(['{"progress":{"path":"/src/a.bin","size":10,"sent":0}}\n']);
    });

    it('writes the bytes sent so far', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin', 10, '/src/a.bin').onProgress(4);
        expect(lines[1]).toBe('{"progress":{"path":"/src/a.bin","size":10,"sent":4}}\n');
    });

    it('ends an uploaded file with all its bytes sent', () => {
        const { lines, progress } = sink();
        const item = progress.trackItem('a.bin', 10, '/src/a.bin');
        item.onProgress(4);
        item.onFinished('uploaded');
        expect(lines[2]).toBe('{"progress":{"path":"/src/a.bin","size":10,"sent":10,"done":"uploaded"}}\n');
    });

    it('ends a downloaded file with sent equal to its size', () => {
        const { lines, progress } = sink();
        const item = progress.trackItem('x', 10, '/r/x');
        item.onProgress(4);
        item.onFinished('downloaded');
        expect(JSON.parse(lines[lines.length - 1]!)).toEqual({
            progress: { path: '/r/x', size: 10, sent: 10, done: 'downloaded' },
        });
    });

    it('ends skipped and failed files with the bytes sent so far', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin', 10, '/src/a.bin').onFinished('skipped');
        const failed = progress.trackItem('b.bin', 20, '/src/b.bin');
        failed.onProgress(4);
        failed.onFinished('failed');
        expect(lines[1]).toBe('{"progress":{"path":"/src/a.bin","size":10,"sent":0,"done":"skipped"}}\n');
        expect(lines[4]).toBe('{"progress":{"path":"/src/b.bin","size":20,"sent":4,"done":"failed"}}\n');
    });

    it('writes no end line for a retry', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin', 10, '/src/a.bin').onFinished('retry');
        expect(lines).toHaveLength(1);
    });

    it('counts a finish without an outcome as failed', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin', 10, '/src/a.bin').onFinished();
        expect(JSON.parse(lines[1]!).progress.done).toBe('failed');
    });

    it('names the file by its name without a local path, and an unknown size as 0', () => {
        const { lines, progress } = sink();
        progress.trackItem('a.bin');
        expect(lines).toEqual(['{"progress":{"path":"a.bin","size":0,"sent":0}}\n']);
    });

    it('writes nothing to pause, resume or dispose', () => {
        const { lines, progress } = sink();
        progress.pause();
        progress.resume();
        progress.dispose();
        expect(lines).toEqual([]);
    });
});
