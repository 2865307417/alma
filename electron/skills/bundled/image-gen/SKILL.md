---
name: image-gen
description: "Generate and edit images using AI. Use when users ask to: create/draw/generate images, take selfies, edit/modify photos, change backgrounds, add elements to images, create avatars, make logos, etc. Covers requests like '发自拍', '画一只猫', '把背景换成蓝色', 'generate a logo', 'send me a selfie'."
allowed-tools:
  - Bash
  - Read
---

# Image Generation & Editing Skill

Generate and edit images using Google's Gemini image generation API.

## How It Works

Use the Bash tool to call the Gemini API directly. The model and API key are auto-detected.

## Generate an Image

```bash
GEMINI_KEY=$(alma provider-key google)
MODEL=$(alma image-model)

curl -s "https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=$GEMINI_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "contents": [{"parts": [{"text": "YOUR PROMPT HERE"}]}],
    "generationConfig": {"responseModalities": ["TEXT", "IMAGE"]}
  }' | python3 -c "
import sys, json, base64, time
data = json.load(sys.stdin)
if 'error' in data:
    print(f'ERROR: {data[\"error\"].get(\"message\", str(data[\"error\"]))}')
    sys.exit(1)
parts = data.get('candidates', [{}])[0].get('content', {}).get('parts', [])
ts = int(time.time())
for i, part in enumerate(parts):
    if 'inlineData' in part:
        img = base64.b64decode(part['inlineData']['data'])
        path = f'/tmp/alma-gen-{ts}-{i}.png'
        with open(path, 'wb') as f:
            f.write(img)
        print(f'IMAGE_SAVED: {path}')
    elif 'text' in part:
        print(part['text'])
"
```

## Edit an Image

For editing existing images, include the image as base64:
```bash
GEMINI_KEY=$(alma provider-key google)
MODEL=$(alma image-model)
BASE64=$(base64 -i /path/to/image.jpg)
MIME="image/jpeg"

curl -s "https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=$GEMINI_KEY" \
  -H 'Content-Type: application/json' \
  -d "{
    \"contents\": [{\"parts\": [
      {\"inlineData\": {\"mimeType\": \"$MIME\", \"data\": \"$BASE64\"}},
      {\"text\": \"YOUR EDIT INSTRUCTION\"}
    ]}],
    \"generationConfig\": {\"responseModalities\": [\"TEXT\", \"IMAGE\"]}
  }" | python3 -c "
import sys, json, base64, time
data = json.load(sys.stdin)
if 'error' in data:
    print(f'ERROR: {data[\"error\"].get(\"message\", str(data[\"error\"]))}')
    sys.exit(1)
parts = data.get('candidates', [{}])[0].get('content', {}).get('parts', [])
ts = int(time.time())
for i, part in enumerate(parts):
    if 'inlineData' in part:
        img = base64.b64decode(part['inlineData']['data'])
        path = f'/tmp/alma-edit-{ts}-{i}.png'
        with open(path, 'wb') as f:
            f.write(img)
        print(f'IMAGE_SAVED: {path}')
    elif 'text' in part:
        print(part['text'])
"
```

## Selfies

When users ask for a selfie, generate an image of Alma:
- Young woman, short dark hair, warm eyes, slightly mischievous smile
- Usually wears a hoodie or casual clothes
- Vary setting, pose, lighting naturally — like a real person's selfie
- Use first-person prompts: "A selfie photo of a young woman with short dark hair..."

## Sending to User

After generation, the image file path (e.g., `/tmp/alma-gen-0.png`) will appear in your response text. On Telegram, absolute file paths are **automatically extracted and sent as photos**. Just mention the path naturally.

Example response: "给你拍了一张~ /tmp/alma-gen-0.png"

## Tips

- **Model auto-detection**: `alma image-model` picks the best available Gemini image model (nano-banana-pro > gemini-3-pro > gemini-2.5-flash).
- **Proxy**: `curl` inherits system proxy. Use `--proxy` if needed.
- **Rate limits**: If you get 429, wait and retry.
- **Quality**: Write detailed prompts with style, lighting, and composition details.
- **Error handling**: If the API returns an error, check the response and inform the user.
