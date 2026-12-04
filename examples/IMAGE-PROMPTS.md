# Image prompts for my landing page

Image generation through websites needs `"mode": "experimental_browser"`, a free account you registered, and `--share` when attaching project images:
`aimorse batch examples/IMAGE-PROMPTS.md --share` (or ask your agent to use `generate_images_batch`). Never switches accounts; stops on limits.
Paths are relative to this file. Existing images are skipped, so you can re-run any time.

### 1. hero
- **Save as:** `out/hero.jpg`
- **Size:** 1920x1080
```text
A photorealistic wide shot of a bright, modern co-working space at golden hour, plants, warm wood, soft depth of field, no text.
```

### 2. feature-ai
- **Save as:** `out/feature-ai.png`
- **Size:** 1024x1024
```text
A clean 3D illustration of a friendly robot assistant holding a glowing lightbulb, pastel gradient background, studio lighting, no text.
```

### 3. og-image
- **Save as:** `out/og.jpg`
- **Size:** 1200x630
- **Provider:** gemini
```text
An abstract, elegant banner with flowing teal and violet gradients and subtle geometric lines, lots of empty space on the left, no text.
```

### 4. building-night
- **Save as:** `out/building-night.jpg`
- **Size:** 1536x1024
```text
Attach refs/building.jpg. The same building photographed at night, warm light in the windows, deep blue sky, wet street reflections.
```
