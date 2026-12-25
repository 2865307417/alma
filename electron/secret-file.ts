import fs from 'fs';

/**
 * Write a sign-in token's file so that only its owner can read it. The mode
 * given to writeFile counts for a new file alone, so a file an older version
 * left readable by everyone is closed first.
 * (server-go/internal/authbase/secretfile.go)
 */
export async function writeSecretFile(file: string, data: string | Buffer): Promise<void> {
    await closeSecretFile(file);
    await fs.promises.writeFile(file, data, { mode: 0o600 });
}

/** Take everyone else's access away from a token file; a missing file is fine. */
export async function closeSecretFile(file: string): Promise<void> {
    try {
        const { mode } = await fs.promises.stat(file);
        if (mode & 0o077) await fs.promises.chmod(file, 0o600);
    } catch {
        // Not there yet.
    }
}
