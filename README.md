# pi-extn

Personal [pi](https://pi.dev) extensions.

## omlx-router

A virtual model, `omlx/auto`, that routes each prompt to a model tier chosen by a decision model running on a local oMLX server. Select it in `/model` or start pi with `--model omlx/auto`.

### What you need

- **[oMLX](https://github.com/jundot/omlx)** ([omlx.ai](https://omlx.ai)): an inference server for Apple Silicon that runs MLX models locally. It serves decision models on `POST /v1/systemone` and `POST /v1/decisions`.
- **A Clef decision model.** [Clef](https://huggingface.co/Cloudflare/clef-flash) is Cloudflare's decision model: given some input and a set of typed questions, it returns a probability for each allowed option in one forward pass. It is **not a chat model**, so it only works through the decision endpoints above. These MLX conversions run in oMLX:

  | Model | Size | Minimum Mac RAM | Notes |
  |---|---|---|---|
  | [`mlx-community/clef-flash-4bit`](https://huggingface.co/mlx-community/clef-flash-4bit) | 9B, 6.2 GB | 16 GB | Used by default (`clef-flash-4bit`). Fastest, about 0.3 s per short prompt |
  | [`mlx-community/clef-flash-8bit`](https://huggingface.co/mlx-community/clef-flash-8bit) | 9B, 10.7 GB | 24 GB | Higher precision |
  | [`mlx-community/clef-4bit`](https://huggingface.co/mlx-community/clef-4bit) | 27B, 16.3 GB | 32 GB | Higher quality, about 1.4 s per short prompt |

  Original weights: [`Cloudflare/clef-flash`](https://huggingface.co/Cloudflare/clef-flash) and [`Cloudflare/clef`](https://huggingface.co/Cloudflare/clef). Sizes and timings are from the model cards, measured on an M5 Max.

  Download one in the oMLX app, or by name from Hugging Face, and set `classifier.model` to the name oMLX shows for it.

### How routing works

1. **Regex rules first.** If a rule matches the prompt, its tier is used and the classifier is skipped.
2. **Short follow-ups stay put.** "yes", "go on" and similar replies (up to `followUpMaxChars`) keep the tier of the turn they belong to.
3. **The classifier decides.** The prompt goes to `POST <serverUrl>/v1/systemone` as one `choice` question (`tier`) with the tiers as options. The answer is accepted when its confidence is at least `minConfidence`.
4. **Fallback.** If the classifier fails, times out or is unsure, the request goes to `default`.

The tier is stored as router state, so the choice follows the session tree. Tool follow-ups, retries and compaction requests stay on the model that already answered, which keeps the prompt cache valid.

```mermaid
sequenceDiagram
    actor You
    participant Pi as pi
    participant Router as omlx-router<br/>(route())
    participant oMLX as oMLX<br/>clef-flash-4bit
    participant LLM as Routed model<br/>(e.g. claude-opus-5.5)

    You->>Pi: Send prompt (omlx/auto selected)
    Pi->>Router: route(reason = "user")

    alt A regex rule matches
        Router->>Router: tier = rule's category
    else Short follow-up and a tier is already stored
        Router->>Router: keep the stored tier
    else Classifier enabled
        Router->>oMLX: POST /v1/systemone<br/>one choice question, one option per category
        alt Answered in time, confidence >= minConfidence
            oMLX-->>Router: tier + probabilities
        else Timeout, error or low confidence
            oMLX-->>Router: (no usable answer)
            Router->>Router: tier = default
        end
    end

    Router->>Router: pick a model from the tier<br/>(first or random, per categoryStrategies)
    Router-->>Pi: model + thinking level + tier saved as state
    Pi->>LLM: Send request
    LLM-->>Pi: Tool call

    Note over Pi,Router: reason = "continuation": no classification,<br/>the model that already answered is reused
    Pi->>Router: route(reason = "continuation")
    Router-->>Pi: same model (prompt cache stays valid)
    Pi->>LLM: Send tool result
    LLM-->>Pi: Final answer
    Pi-->>You: Response
```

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

The config file has the same shape as pi-bifrost's `bifrost.json`. Copy `omlx-router.example.json` to `~/.pi/agent/omlx-router.json` and edit it. Every key is optional; `models`, `rules`, `strategy` and `categoryStrategies` fall back to `~/.pi/agent/bifrost.json`.

| Key | Same as bifrost | Purpose |
|---|---|---|
| `enabled` | yes | `false` skips the classifier; only rules and `default` apply |
| `default` | yes | Category used when the classifier fails, is unsure, or is disabled |
| `strategy`, `categoryStrategies` | yes | `first` takes the first model of a category; `random` picks any. `categoryStrategies` overrides it per category |
| `models` | yes | Category to list of `provider/model` entries, in priority order |
| `rules` | yes | `{ pattern, model }`: regex rules checked before the classifier. `model` is a category name |
| `classifier.criteria` | like bifrost's `classifier.criteria` | **When each category is chosen.** The description of each category sent to the decision model |
| `classifier.serverUrl`, `apiKey`, `model` | new | The oMLX server and its decision model. Defaults: `OMLX_BASE_URL` or `http://127.0.0.1:8686`, `OMLX_API_KEY` or none, `OMLX_MODEL` or `clef-flash-4bit`. Never commit the key |
| `classifier.minConfidence` | yes | Answers below this fall back to `default` (0.6) |
| `classifier.timeoutMs` | yes | Classifier request timeout (5000) |
| `classifier.stickyFollowUps`, `followUpMaxChars` | new | Short replies keep the current category (true, 60) |
| `classifier.maxPromptChars` | new | Prompt length sent to the classifier (16000) |

Set `OMLX_ROUTER_CONFIG` to load the config from another path. Set `OMLX_ROUTER_DEBUG=1` to log each routing decision to stderr.

### Tune the classifier

The eval script sends sample prompts through the same rules and classifier as the extension and compares the result with an expected tier:

```bash
node --experimental-strip-types scripts/eval-omlx-router.ts            # built-in samples
node --experimental-strip-types scripts/eval-omlx-router.ts my.json    # [{ "prompt": "...", "expected": "general" }]
OMLX_ROUTER_NO_RULES=1 node --experimental-strip-types scripts/eval-omlx-router.ts   # classifier only
```

Change `classifier.criteria` in the config to improve a tier, then rerun. Lower `classifier.minConfidence` to route more prompts by the classifier; raise it to send more to `default`.

On the built-in samples, the classifier alone matched 13 of 15 expected tiers. Both misses were low-confidence answers that fell back to `general`.

### Files

- `extensions/omlx-router.ts`: the extension
- `omlx-router.example.json`: config reference
- `scripts/eval-omlx-router.ts`: offline evaluation
