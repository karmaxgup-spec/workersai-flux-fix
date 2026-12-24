# Workers AI Flux Fix

A SillyTavern extension that stops Cloudflare Workers AI from rejecting Flux image requests with
"unnecessary details are provided" (height, width, negative prompt, steps, scale, seed and similar fields).

## What it does

- Watches image generation requests to SillyTavern's Cloudflare Workers AI endpoint.
- For models whose name matches the pattern (default `flux`), it leaves out any field the server rejected before.
- When Cloudflare rejects a request, it reads the error, removes the fields it names (or every optional field
  if none are named), and retries automatically (up to 3 times).
- It remembers which fields each model rejects, so later requests go out clean with no retry.
- Nothing in SillyTavern's own files is modified. Only the request body is changed, and only in the browser.

## Install

1. Copy the `st-workersai-flux-fix` folder into `SillyTavern/public/scripts/extensions/third-party/`.
2. Restart SillyTavern (or reload the page) and open **Extensions**. Find **Workers AI Flux Fix**.
3. Generate an image with a Workers AI Flux model as usual.

Alternatively, host the folder in a git repository and use **Extensions → Install extension** with its URL.

## Using it

| Setting | Default | What it does |
| --- | --- | --- |
| Enable auto-fix | on | Turns the fix on or off without uninstalling. |
| Model name pattern | `flux` | Regular expression matched against the model name. Use `flux-2` to target only Flux 2 models. |
| Remember rejected fields per model | on | Saves the fields a model rejected so later requests skip them. |
| Aggressive | off | Never sends optional fields to matching models. Skips the first failed request, but drops negative prompts and sizes for every image. |
| Show a notification | on | A toast appears when a field is removed. |

Buttons:
- **Check current model** shows which fields would be left out for the model selected in the Image Generation panel.
- **Forget learned fields** clears the memory, so the extension learns again.

Slash commands:
- `/workersai-flux-status` lists what has been learned for each model.
- `/workersai-flux-reset` clears the learned fields.

## Notes

- The detection looks for phrases such as "unnecessary", "unexpected", "not supported" and "unknown field" in the
  error body, then matches field names like `height` or `negative_prompt`. If Cloudflare changes its wording,
  add the new phrase to `REJECTION_PATTERN` in `index.js`.
- Data is stored in the extension settings on the SillyTavern server (`settings.json`), so it follows your account.
- Removing a field means the model uses its own default for it (for example, the default size).
