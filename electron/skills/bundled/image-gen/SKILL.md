---
name: image-gen
description: "Generate and edit images using AI. Use when users ask to: create/draw/generate images, take selfies, edit/modify photos, change backgrounds, add elements to images, create avatars, make logos, etc. Covers requests like '发自拍', '画一只猫', '把背景换成蓝色', 'generate a logo', 'send me a selfie'."
allowed-tools:
  - GenerateImage
  - Read
---

# Image Generation & Editing Skill

Use the `GenerateImage` tool to generate or edit images. It handles API keys, model selection, and proxy automatically.

## Generate an Image

Call `GenerateImage` with a detailed prompt:
- Be specific about style, setting, lighting, composition
- The tool returns a file path — include it in your reply for Telegram auto-delivery

## Selfies

When users ask for a selfie, check your SOUL.md "My Appearance" section for your current look, then call `GenerateImage` with a selfie-style prompt based on that description. Vary setting/pose/lighting naturally.

## Edit an Image

Call `GenerateImage` with `editImagePath` pointing to the source image, and a prompt describing the changes.

## Tips

- The tool auto-selects the best Gemini image model available
- Include the returned file path in your text reply — Telegram extracts and sends it as a photo
- For rate limit errors (429), wait a moment and retry
