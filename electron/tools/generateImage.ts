import { tool, zodSchema } from 'ai';
import { z } from 'zod';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { databaseService } from '../database-sqlite';
import { networkFetch } from '../network';

const generateImageInputSchema = z.object({
    prompt: z.string().describe('Detailed description of the image to generate. Be specific about style, setting, lighting, composition.'),
    editImagePath: z.string().optional().describe('Path to an existing image to edit. If provided, the prompt describes the desired changes.'),
});

const generateImageOutputSchema = z.object({
    success: z.boolean(),
    imagePath: z.string().optional().describe('Path to the generated image file'),
    error: z.string().optional(),
});

/**
 * Get the Gemini API key from the configured Google provider.
 */
function getGeminiApiKey(): string | null {
    try {
        const providers = databaseService.getAllProviders();
        const google = providers.find((p: { type: string; enabled: boolean; apiKey?: string }) => p.type === 'google' && p.enabled && p.apiKey);
        return google?.apiKey || null;
    } catch {
        return null;
    }
}

/**
 * Find the best image generation model from Gemini API.
 */
async function getBestImageModel(apiKey: string): Promise<string> {
    try {
        const resp = await networkFetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
        const data = (await resp.json()) as { models?: Array<{ name: string; supportedGenerationMethods?: string[] }> };
        const imageModels = (data.models || []).filter(
            m =>
                m.supportedGenerationMethods?.includes('generateContent') &&
                (m.name.includes('image') || m.name.includes('nano-banana')) &&
                !m.name.includes('imagen')
        );
        const priority = ['nano-banana-pro', 'gemini-3-pro-image', 'gemini-2.5-flash-image', 'gemini-2.0-flash'];
        for (const prefix of priority) {
            const match = imageModels.find(m => m.name.includes(prefix));
            if (match) return match.name.replace('models/', '');
        }
        if (imageModels.length > 0) return imageModels[0].name.replace('models/', '');
    } catch {
        // fallback
    }
    return 'gemini-2.5-flash-image';
}

export const generateImageTool = tool<z.infer<typeof generateImageInputSchema>, z.infer<typeof generateImageOutputSchema>>({
    description:
        'Generate or edit images using AI. Use for: creating images, selfies, avatars, logos, editing photos, changing backgrounds, etc. ' +
        'For selfies: describe Alma as a young woman with short dark hair, warm eyes, mischievous smile, wearing a hoodie. ' +
        'Returns the file path of the generated image.',
    inputSchema: zodSchema(generateImageInputSchema),
    execute: async ({ prompt, editImagePath }) => {
        try {
            const apiKey = getGeminiApiKey();
            if (!apiKey) {
                return { success: false, error: 'No Google/Gemini API key configured. Add a Google provider with an API key in Alma settings.' };
            }

            const model = await getBestImageModel(apiKey);
            console.log(`[GenerateImage] Using model: ${model}, prompt: ${prompt.substring(0, 100)}`);

            // Build request parts
            const parts: Array<Record<string, unknown>> = [];

            // If editing an existing image, include it
            if (editImagePath) {
                try {
                    const fs = await import('fs');
                    const imageData = fs.readFileSync(editImagePath);
                    const base64 = imageData.toString('base64');
                    const ext = editImagePath.toLowerCase();
                    const mimeType = ext.endsWith('.png') ? 'image/png' : ext.endsWith('.gif') ? 'image/gif' : 'image/jpeg';
                    parts.push({ inlineData: { mimeType, data: base64 } });
                } catch (err) {
                    return { success: false, error: `Failed to read image: ${err instanceof Error ? err.message : String(err)}` };
                }
            }

            parts.push({ text: prompt });

            const resp = await networkFetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts }],
                    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
                }),
            });

            const data = (await resp.json()) as {
                error?: { message: string };
                candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> } }>;
            };

            if (data.error) {
                return { success: false, error: `Gemini API error: ${data.error.message}` };
            }

            const responseParts = data.candidates?.[0]?.content?.parts || [];
            const ts = Date.now();

            for (let i = 0; i < responseParts.length; i++) {
                const part = responseParts[i];
                if (part.inlineData) {
                    const ext = part.inlineData.mimeType?.includes('png') ? 'png' : 'jpg';
                    const imagePath = join(tmpdir(), `alma-gen-${ts}-${i}.${ext}`);
                    writeFileSync(imagePath, Buffer.from(part.inlineData.data, 'base64'));
                    console.log(`[GenerateImage] Saved: ${imagePath}`);
                    return { success: true, imagePath };
                }
            }

            return { success: false, error: 'No image generated. The model returned text only.' };
        } catch (err) {
            console.error('[GenerateImage] Error:', err);
            return { success: false, error: `Image generation failed: ${err instanceof Error ? err.message : String(err)}` };
        }
    },
});
