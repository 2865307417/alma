---
name: image-gen
description: "Generate and edit images using AI. Use when users ask to: create/draw/generate images, take selfies, edit/modify photos, change backgrounds, add elements to images, create avatars, make logos, etc. Covers requests like '发自拍', '画一只猫', '把背景换成蓝色', 'generate a logo', 'send me a selfie'."
allowed-tools:
  - Bash
  - Read
---

# Image Generation & Editing Skill

Use the `alma image` command to generate or edit images. It handles API keys, model selection, and everything automatically.

## Generate an Image

```bash
alma image generate "detailed prompt describing the image"
```

The command outputs the file path to stdout. Include it in your reply for Telegram auto-delivery.

## Edit an Image

```bash
alma image edit /path/to/source.jpg "describe the changes you want"
```

## Selfies

When users ask for a selfie:
1. Read your SOUL.md for your appearance: `cat ~/.config/alma/SOUL.md`
2. Generate based on your appearance description:
```bash
alma image generate "A casual selfie of [your appearance from SOUL.md], [vary the setting/pose/lighting]"
```

## Example

```bash
# Generate
alma image generate "A selfie of a young woman with short dark hair, warm eyes, wearing a grey hoodie, coffee shop background, warm lighting"

# Edit
alma image edit /tmp/photo.jpg "change the background to a beach sunset"
```

## Tips
- Always write detailed prompts: style, setting, lighting, composition
- Include the output file path in your reply text — Telegram sends it as a photo automatically
- If you get rate limit errors, wait a moment and retry
- The command auto-selects the best available Gemini image model
