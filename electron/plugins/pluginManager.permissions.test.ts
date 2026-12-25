import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../headless/electron-shim', () => ({
    app: { getPath: () => '/tmp/alma-plugin-manager-test', getVersion: () => '0.0.0-test', on: vi.fn() },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
    BrowserWindow: { getAllWindows: () => [] },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: { openExternal: vi.fn() },
    dialog: {},
    nativeTheme: { on: vi.fn(), shouldUseDarkColors: false },
}));

vi.mock('../network', () => ({ networkFetch: vi.fn() }));
vi.mock('../bunPath', () => ({ resolveBunPath: vi.fn(() => 'bun') }));

import { pluginManager } from './pluginManager';
import type { PluginInfo } from './types';

describe('requestPermission', () => {
    const id = 'test.permissions';
    const plugins = (pluginManager as unknown as { plugins: Map<string, PluginInfo> }).plugins;
    const install = (permissions: Array<{ permission: string; status: string }>) =>
        plugins.set(id, { id, manifest: { permissions: ['chat:read', 'shell:execute'] }, permissions } as unknown as PluginInfo);

    afterEach(() => plugins.delete(id));

    it('grants what the manifest asks for and nothing else', async () => {
        install([]);
        expect(await pluginManager.requestPermission(id, 'chat:read')).toBe(true);
        expect(await pluginManager.requestPermission(id, 'chat:write')).toBe(false);
    });

    it('leaves a permission the user denied denied', async () => {
        install([{ permission: 'shell:execute', status: 'denied' }]);
        expect(await pluginManager.requestPermission(id, 'shell:execute')).toBe(false);
        expect(plugins.get(id)?.permissions[0].status).toBe('denied');
    });
});
