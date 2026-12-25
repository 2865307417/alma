import { describe, expect, it, vi } from 'vitest';

const memory = vi.hoisted(() => ({
    generateEmbedding: vi.fn(async () => [1, 0]),
    addMemory: vi.fn(),
    deleteMemory: vi.fn(() => true),
    archiveMemories: vi.fn((ids: string[]) => ids.length),
}));
vi.mock('./memory-service', () => ({ memoryService: memory }));
vi.mock('./database-sqlite', () => ({ databaseService: {} }));
vi.mock('./tool-model', () => ({ getMemoryToolModel: vi.fn(async () => ({ model: 'p:m' })) }));
vi.mock('./ai-model', () => ({ getAIModelByProviderId: vi.fn(async () => ({})) }));
vi.mock('./tools/recall', () => ({ getEmbeddingProvider: vi.fn(() => ({ id: 'p' })) }));
vi.mock('./headless/electron-shim', () => ({ app: { isPackaged: false, getAppPath: () => process.cwd() } }));
vi.mock('ai', async original => ({
    ...(await original<typeof import('ai')>()),
    generateText: vi.fn(async () => ({
        text: '{"delete":["a","b"],"synthesize":[{"content":"one","durability":"permanent"},{"content":"two","durability":"permanent"}]}',
    })),
}));

import { MemorySleepService } from './memory-sleep-service';

const cluster = ['a', 'b'].map(id => ({ id, content: `content ${id}`, metadata: {}, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z' }));
const merge = () =>
    (new MemorySleepService() as unknown as { runLayer3Merge: (c: unknown[], run: string) => Promise<number> }).runLayer3Merge(cluster, 'run');

describe('a merge whose synthesis cannot be written', () => {
    it('archives the memories once every synthesis is there', async () => {
        memory.addMemory.mockResolvedValueOnce({ id: 's1' }).mockResolvedValueOnce({ id: 's2' });
        expect(await merge()).toBe(2);
        expect(memory.archiveMemories).toHaveBeenCalledWith(['a', 'b'], 'llm_merge', 'run', 's1');
        expect(memory.deleteMemory).not.toHaveBeenCalled();
    });

    it('keeps the memories and takes back what was written', async () => {
        memory.archiveMemories.mockClear();
        memory.addMemory.mockResolvedValueOnce({ id: 's1' }).mockRejectedValueOnce(new Error('disk is full'));
        expect(await merge()).toBe(0);
        expect(memory.archiveMemories).not.toHaveBeenCalled();
        expect(memory.deleteMemory).toHaveBeenCalledWith('s1');
    });
});
