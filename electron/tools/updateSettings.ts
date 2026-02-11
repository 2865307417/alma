import { tool, zodSchema } from 'ai';
import { z } from 'zod';

const updateSettingsInputSchema = z.object({
    path: z.string().describe('Dot-separated path to the setting to update. Examples: "tts.auto", "chat.defaultModel", "telegram.defaultModel"'),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]).describe('The new value to set. Use appropriate types.'),
});

const updateSettingsOutputSchema = z.object({
    success: z.boolean(),
    message: z.string(),
    previousValue: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
});

let updateSettingsCallback: ((path: string, value: unknown) => Promise<{ success: boolean; message: string; previousValue?: unknown }>) | null = null;

export function setUpdateSettingsCallback(cb: typeof updateSettingsCallback) {
    updateSettingsCallback = cb;
}

export const updateSettingsTool = tool<z.infer<typeof updateSettingsInputSchema>, z.infer<typeof updateSettingsOutputSchema>>({
    description:
        'Update Alma app settings. Use this when the user asks you to change configuration like TTS mode, default model, etc. ' +
        'Common settings:\n' +
        '- "tts.auto": TTS mode - "always" (always voice reply), "inbound" (voice reply only when user sends voice), "off" (never voice reply)\n' +
        '- "chat.defaultModel": Default chat model (format: "providerId:modelName")\n' +
        '- "telegram.defaultModel": Default model for Telegram channel\n' +
        '- "telegram.enabled": Enable/disable Telegram bot\n' +
        '- "telegram.botToken": Telegram bot token',
    inputSchema: zodSchema(updateSettingsInputSchema),
    execute: async ({ path, value }) => {
        // Validate: reject image-only models as defaultModel
        if ((path === 'chat.defaultModel' || path === 'telegram.defaultModel') && typeof value === 'string') {
            const imagePatterns = ['nano-banana', 'imagen', 'image-generation', 'dall-e', 'stable-diffusion'];
            if (imagePatterns.some(p => value.toLowerCase().includes(p))) {
                return {
                    success: false,
                    message: `Cannot set ${path} to an image generation model (${value}). Use the image-gen skill instead.`,
                };
            }
        }

        if (updateSettingsCallback) {
            const result = await updateSettingsCallback(path, value);
            return {
                success: result.success,
                message: result.message,
                previousValue: result.previousValue as string | number | boolean | null | undefined,
            };
        }
        return { success: false, message: 'Settings update not available in this context.' };
    },
});
