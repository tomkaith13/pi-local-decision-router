# pi-extn

Personal [pi](https://pi.dev) extensions.

## omlx-router

A virtual model, `omlx/auto`, that routes each prompt to a model tier chosen by a decision model running on a local oMLX server. Select it in `/model` or start pi with `--model omlx/auto`.

### How routing works

1. **Regex rules first.** If a rule matches the prompt, its tier is used and the classifier is skipped.
2. **Short follow-ups stay put.** "yes", "go on" and similar replies (up to `followUpMaxChars`) keep the tier of the turn they belong to.
3. **The classifier decides.** The prompt goes to `POST <serverUrl>/v1/systemone` as one `choice` question (`tier`) with the tiers as options. The answer is accepted when its confidence is at least `minConfidence`.
4. **Fallback.** If the classifier fails, times out or is unsure, the request goes to `fallbackTier`.

The tier is stored as router state, so the choice follows the session tree. Tool follow-ups, retries and compaction requests stay on the model that already answered, which keeps the prompt cache valid.

Each classifier call adds about 0.3 seconds before the first token when the model is warm, and about 1 second on the first call.

### Install

```bash
pi install /Users/bibin.thomas/personal/pi-extn
```

To try it without installing:

```bash
pi -e /Users/bibin.thomas/personal/pi-extn
```

### Configure

Copy `omlx-router.example.json` to `~/.pi/agent/omlx-router.json` and edit it. Every key is optional:

| Key | Default | Purpose |
|---|---|---|
| `serverUrl`, `apiKey`, `model` | `OMLX_BASE_URL`, `OMLX_API_KEY`, `OMLX_MODEL`, or `http://127.0.0.1:8686`, none, `clef-flash-4bit` | The oMLX server and its decision model. Set the API key in `OMLX_API_KEY` or in your local config, never in the repo |
| `tiers` | `models` from `~/.pi/agent/bifrost.json` | Tier to list of `provider/model` entries, in priority order |
| `strategy` | `first` | `first` picks the first available model of the tier; `random` picks any |
| `rules` | `rules` from `bifrost.json` | Regex rules checked before the classifier; `{ pattern, tier }` |
| `criteria` | built-in descriptions | The description sent to the classifier for each tier |
| `fallbackTier` | `general` | Tier used when the classifier fails or is unsure |
| `minConfidence` | `0.6` | Answers below this confidence fall back |
| `timeoutMs` | `5000` | Classifier request timeout |
| `stickyFollowUps`, `followUpMaxChars` | `true`, `60` | Short replies keep the current tier |
| `maxPromptChars` | `16000` | Prompt length limit sent to the classifier |

Set `OMLX_ROUTER_CONFIG` to load the config from another path. Set `OMLX_ROUTER_DEBUG=1` to log each routing decision to stderr.

### Tune the classifier

The eval script sends sample prompts through the same rules and classifier as the extension and compares the result with an expected tier:

```bash
node --experimental-strip-types scripts/eval-omlx-router.ts            # built-in samples
node --experimental-strip-types scripts/eval-omlx-router.ts my.json    # [{ "prompt": "...", "expected": "general" }]
OMLX_ROUTER_NO_RULES=1 node --experimental-strip-types scripts/eval-omlx-router.ts   # classifier only
```

Change `criteria` in the config to improve a tier, then rerun. Lower `minConfidence` to route more prompts by the classifier; raise it to send more to `fallbackTier`.

On the built-in samples, the classifier alone matched 13 of 15 expected tiers. Both misses were low-confidence answers that fell back to `general`.

### Files

- `extensions/omlx-router.ts`: the extension
- `omlx-router.example.json`: config reference
- `scripts/eval-omlx-router.ts`: offline evaluation
