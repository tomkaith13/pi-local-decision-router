# pi-extn

Personal [pi](https://pi.dev) extensions.

## omlx-router

A virtual model, `omlx/auto`, that routes each prompt to a model tier chosen by a decision model running on a local oMLX server. Select it in `/model` or start pi with `--model omlx/auto`.

### What you need

- **[oMLX](https://github.com/jundot/omlx)** ([omlx.ai](https://omlx.ai)): an inference server for Apple Silicon that runs MLX models locally. It serves decision models on `POST /v1/systemone`.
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
4. **Long prompts use a hosted model.** A prompt longer than `classifier.localMaxChars` goes to the chat model in `classifier.remote.model` instead, if one is set. The local model slows down on long input (about 3.5 s at 16,000 characters), and long prompts are often hard tasks, so accuracy matters more than cost there. The hosted model gets the same category descriptions and the start and end of the prompt. If it fails, the local model reads the first `localMaxChars` characters.
5. **Fallback.** If the classifier fails, times out or is unsure, the request goes to `default`.

The tier is stored as router state, so the choice follows the session tree. Tool follow-ups, retries and compaction requests stay on the model that already answered, which keeps the prompt cache valid.

![Sequence diagram: a prompt goes through regex rules, the follow-up check and the classifiers (oMLX, or a hosted model for long prompts) to pick a category and model; if classification fails or is unsure, the default category's hosted model is used, not oMLX; tool calls reuse that model](docs/routing-sequence.svg)

The diagram source is [`docs/routing-sequence.mmd`](docs/routing-sequence.mmd). To regenerate the SVG after editing it (needs Node and a Chromium-based browser):

```bash
echo '{"executablePath":"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}' > /tmp/pptr.json
PUPPETEER_SKIP_DOWNLOAD=1 npx -y @mermaid-js/mermaid-cli -i docs/routing-sequence.mmd -o docs/routing-sequence.svg -p /tmp/pptr.json -b white
```

A classifier call adds to the time before the first token. With `clef-flash-4bit` on an M5, once warm:

| Prompt length | Local classifier (oMLX) |
|---|---|
| Up to about 250 characters | 0.36 s |
| 1,000 characters | 0.5 s |
| 4,000 characters | 1.2 s |
| 16,000 characters | 3.5 s |

The first call after oMLX has been idle takes about 0.8 to 0.9 s. That is why prompts over `localMaxChars` go to the hosted classifier when one is configured: a hosted call took about 0.6 to 0.7 s for a 14,000-character prompt in our test. A prompt that matches a rule costs about 1 ms and calls no model.

### Classifier request and response

The classifier is one HTTP call per prompt, made by `classify()` in `extensions/omlx-router/classify.ts`:

```bash
curl -X POST http://127.0.0.1:8686/v1/systemone \
  -H "content-type: application/json" \
  -H "authorization: Bearer $OMLX_API_KEY" \
  -d '{
    "model": "clef-flash-4bit",
    "state": { "prompt": "what does the ?? operator do in TypeScript?" },
    "questions": {
      "tier": {
        "type": "choice",
        "instructions": "Which model tier best fits this coding-agent request? Judge task complexity and consequence, not stated preference or price.",
        "criteria": {
          "quick": "...",
          "general": "...",
          "frontier": "..."
        }
      }
    }
  }'
```

**Sent:**

- `model`: `classifier.model`.
- `state.prompt`: the user's prompt, cut to `classifier.maxPromptChars` (default 16,000 characters).
- `questions.tier`: one `choice` question. Its `criteria` is `classifier.criteria`, one description per tier. The options are the tier names.
- `Authorization: Bearer <classifier.apiKey>`.

**Received:**

```json
{
  "model": "clef-flash-4bit",
  "answers": {
    "tier": {
      "type": "choice",
      "choice": "quick",
      "confidence": 0.89,
      "probabilities": { "quick": 0.89, "general": 0.09, "frontier": 0.02 }
    }
  }
}
```

- `choice` is the tier with the highest probability. It must be one of the configured tiers.
- `confidence` is the probability of `choice`. The answer is used only if it is at least `classifier.minConfidence` (default 0.6).
- `probabilities` is optional in the code. If it is missing, only `choice` is recorded.

**Failures** (the prompt then goes to the `default` tier):

- Non-2xx status, such as 401 for a bad key or 404 for an unknown model: the error text is logged.
- No answer within `classifier.timeoutMs` (default 5000 ms), or the server is down.
- `model` in the response differs from the request, `answers.tier` is missing or not a `choice`, `choice` is not a configured tier, or `confidence` is not a number: rejected as an unexpected response.

To check the call by hand, use `/omlx-router classifier test` in pi, or the curl above with a real key.

### Install

Install straight from GitHub:

```bash
pi install git:github.com/tomkaith13/pi-local-decision-router
```

That is all you need for regular use. There is no clone, no `npm install` and no build step: the extension has no runtime dependencies, and pi loads the TypeScript directly. pi installs git packages **without dev dependencies** (the type-check, lint and hook tooling), so the install is under 1 MB. Then restart pi or run `/reload`, and `omlx/auto` appears in `/model`.

**If you also use pi-bifrost, select `omlx/auto` from `/model`.** Do not start pi with `pi --model omlx/auto`. That flag sets the model before either extension has loaded, so pi-bifrost never sees a model change and keeps routing every prompt with its own classifier. `omlx/auto` then never runs, and nothing tells you.

Instead, start pi normally and switch inside the session, in one of these ways:

- Run `/omlx-router on`. It selects `omlx/auto` for you and remembers your previous model, so `/omlx-router off` switches back.
- Pick `omlx/auto` in `/model`.

Either way pi-bifrost prints `Bifrost pinned` or `Bifrost Auto selected; routing each prompt…` and steps aside for the rest of the session. Check with `/omlx-router status`: its first line should read `router: selected (omlx/auto)`. To confirm a prompt was routed by omlx-router, start pi with `OMLX_ROUTER_DEBUG=1` and look for a `[omlx-router] classified …` line.

Without pi-bifrost, `pi --model omlx/auto` works as expected.

| Task | Command |
|---|---|
| Try it for one run, without installing | `pi -e git:github.com/tomkaith13/pi-local-decision-router` |
| Pin a version | `pi install git:github.com/tomkaith13/pi-local-decision-router@<tag-or-commit>` |
| Update | `pi update --extensions` |
| Check what is installed | `pi list` |
| Remove | `pi remove git:github.com/tomkaith13/pi-local-decision-router` |

Next, [create the config file](#configure) with your oMLX server URL and API key.

Changing the code? See [Development](#development).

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
| `classifier.localMaxChars` | new | Prompts longer than this go to `classifier.remote` instead of oMLX (10000) |
| `classifier.remote.model` | new | A hosted Pi model (`provider/model`) that classifies long prompts, for example `openrouter/anthropic/claude-haiku-5.5`. Unset: long prompts stay on oMLX |
| `classifier.remote.timeoutMs`, `classifier.remote.maxPromptChars` | new | Timeout (20000) and the length sent to the remote model (40000) |

Set `OMLX_ROUTER_CONFIG` to load the config from another path. Set `OMLX_ROUTER_DEBUG=1` to log each routing decision to stderr.

### Commands

`/omlx-router <subcommand>` (Tab completes the subcommands):

| Command | What it does |
|---|---|
| `on` | Select `omlx/auto`. The model you were using is remembered |
| `off` | Switch back to the model you were using before `on` |
| `classifier on` / `classifier off` | Keep `omlx/auto` selected but use or skip the oMLX classifier. With it off, only the rules and `default` decide, and oMLX is never called |
| `classifier test remote [prompt]` | Check the hosted classifier for long prompts. It makes **one small paid call** to `classifier.remote.model` |
| `classifier test [prompt]` | **Check the connection to oMLX.** Runs a real classification and reports each step (config, server reachable, API key accepted, model loaded, answer, latency), so a failure points at the cause |
| `status` | Show whether the router is selected, the classifier switch, the remote classifier, whether oMLX answers, and the config path |
| `test <prompt>` | Show the category and model a prompt would get (rule, classifier or fallback). It calls no routed model, but a failing classifier shows up as a fallback; use `classifier test` to find out why |

The `classifier on/off` switch and the model remembered by `on` are saved in the session, so they survive a restart or `/reload`. They don't change the config file.

Example of `classifier test`:

```text
✓ config: /Users/you/.pi/agent/omlx-router.json
✓ oMLX reachable at http://127.0.0.1:8686, API key accepted
✓ model "clef-flash-4bit" is loaded
✓ classified "design a retry and circuit-breaker strategy across…" as frontier (confidence 0.90; quick 0.02  frontier 0.90  general 0.08)
✓ latency: 809 ms first call, 357 ms second call
Connected: the oMLX classifier is working.
```

A failure names the step and the fix, for example `✗ oMLX at http://127.0.0.1:8686 rejected the API key (HTTP 401)` followed by `→ check classifier.apiKey ...`.

### Tune the classifier

The eval script sends sample prompts through the same rules and classifier as the extension and compares the result with an expected tier:

```bash
node --experimental-strip-types scripts/eval-omlx-router.ts            # built-in samples
node --experimental-strip-types scripts/eval-omlx-router.ts my.json    # [{ "prompt": "...", "expected": "general" }]
OMLX_ROUTER_NO_RULES=1 node --experimental-strip-types scripts/eval-omlx-router.ts   # classifier only
```

Change `classifier.criteria` in the config to improve a tier, then rerun. Lower `classifier.minConfidence` to route more prompts by the classifier; raise it to send more to `default`.

On the built-in samples, the classifier alone matches all 15 expected tiers with the criteria in `omlx-router.example.json`. Before those criteria were tuned it matched 13 of 15: a short syntax question went to `general`, and a request to explain how two components interact fell back to `quick` at confidence 0.55. If your `~/.pi/agent/omlx-router.json` has its own `classifier.criteria`, copy the example's criteria into it to get the same results.

### Development

You only need this section to change the extension. Regular use needs none of it.

**Run it from a clone.** Install from the folder instead of GitHub, so edits apply on the next `/reload`:

```bash
git clone https://github.com/tomkaith13/pi-local-decision-router.git
pi install ./pi-local-decision-router
```

Use only one of the two installs. If the extension is installed from both GitHub and a local folder, pi renames the duplicate commands (`/omlx-router:1`, `/omlx-router:2`) and plain `/omlx-router` stops working.

**Dev dependencies are optional.** `npm install` in the clone adds TypeScript, ESLint and pi's type definitions (about 200 MB) and turns on the pre-commit hook. Skip it if you only edit and run the extension or run the tests, which need nothing but Node 22.6 or newer.

| You want to | Needs `npm install`? |
|---|---|
| Use the extension | No |
| Edit it and `/reload` | No |
| Run the tests (`npm test`) | No |
| Type-check and lint (`npm run lint`), or commit with the lint hook | Yes |

```bash
npm install        # installs the tooling and turns the hook on
npm run lint       # type-check (strict) and ESLint
npm run typecheck  # tsc only: extensions and scripts strictly, tests with noUncheckedIndexedAccess off
npm run eslint     # typescript-eslint only: type-aware rules on the extension, plain rules on the tests
```

`npm install` also sets `core.hooksPath` to `.githooks`, which activates `.githooks/pre-commit`. When a commit stages a `.ts` file, a `tsconfig*.json`, `eslint.config.js` or `package*.json`, the hook runs `npm run lint` and blocks the commit if it fails. A commit that stages none of those (a README edit, say) skips the check. To bypass it once, use `git commit --no-verify`. The hook checks your working tree, not only what is staged, so a partly staged file is checked as a whole.

The tooling is in `devDependencies`, which pi does not install. `@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are `peerDependencies` because pi provides them at run time; they are installed in a clone only for their types.

### Tests

```bash
npm test        # 112 tests, about 0.2 s; needs Node 22.6 or newer, no npm install
```

No test calls a real model. oMLX is replaced by a stubbed `fetch`, the hosted classifier and the routed models by a fake pi model registry, and pi itself by a fake `ExtensionAPI`. The test helpers also replace `fetch` with a guard, and each test fails if it made a call that was not stubbed, even though the router would otherwise catch the error and fall back. The tests don't read `~/.pi/agent/` either: they write a temporary config file.

| File | Covers |
|---|---|
| `tests/config.test.ts` | Config merging with `bifrost.json`, defaults, validation, rules, the `remote` block |
| `tests/classify.test.ts` | The oMLX request (URL, key, question, prompt cut), every failure mode, timeout and abort |
| `tests/remote.test.ts` | The hosted classifier: prompt, clipping, reply parsing, missing model or credentials, errors, timeout |
| `tests/routing.test.ts` | Rules, follow-ups, confidence, the switch, long prompts, the fallback chain, model picking |
| `tests/extension.test.ts` | `route()` for each request reason, every `/omlx-router` subcommand, session restore, the connection check |

`npm run eval` runs the sample prompts through the real classifier instead; it needs oMLX running.

### Files

- `extensions/omlx-router.ts`: the extension
- `omlx-router.example.json`: config reference
- `scripts/eval-omlx-router.ts`: evaluation against a running oMLX
- `tests/`: the test suite
- `tsconfig.json`, `tests/tsconfig.json`, `eslint.config.js`: type-check and lint settings
- `.githooks/pre-commit`: the lint check that runs before a commit
