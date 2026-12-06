import type { FileOutcome, TransferProgressInterface, TransferProgressItem } from './transferProgress';

export function createJsonLineProgress(write: (line: string) => void): TransferProgressInterface {
    return {
        trackItem(name: string, size = 0, localPath = name): TransferProgressItem {
            let sent = 0;
            const tell = (done?: FileOutcome) =>
                write(`${JSON.stringify({ progress: { path: localPath, size, sent, ...(done && { done }) } })}\n`);
            tell();
            return {
                onProgress: (uploadedBytes: number) => {
                    sent = uploadedBytes;
                    tell();
                },
                onFinished: (outcome: FileOutcome = 'failed') => {
                    if (outcome === 'retry') {
                        return;
                    }
                    if (outcome === 'uploaded' || outcome === 'downloaded') {
                        sent = size;
                    }
                    tell(outcome);
                },
            };
        },
        pause: () => {},
        resume: () => {},
        dispose: () => {},
    };
}
