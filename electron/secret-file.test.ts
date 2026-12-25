import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeSecretFile, writeSecretFile } from './secret-file';

describe.skipIf(process.platform === 'win32')('sign-in token files', () => {
    let dir: string;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-secret-'));
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
    const mode = (file: string) => fs.statSync(file).mode & 0o777;

    it('are created for their owner alone', async () => {
        const file = path.join(dir, 'new');
        await writeSecretFile(file, 'a');
        expect(mode(file)).toBe(0o600);
        expect(fs.readFileSync(file, 'utf8')).toBe('a');
    });

    it('that an older version left open are closed, on a read and on a write', async () => {
        const file = path.join(dir, 'old');
        fs.writeFileSync(file, 'a', { mode: 0o644 });
        await closeSecretFile(file);
        expect(mode(file)).toBe(0o600);
        fs.chmodSync(file, 0o644);
        await writeSecretFile(file, Buffer.from('b'));
        expect(mode(file)).toBe(0o600);
        await closeSecretFile(path.join(dir, 'missing'));
    });
});
