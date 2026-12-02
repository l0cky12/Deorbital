# Click accuracy of cheap models

Measured 2026-12-02 for issue #103, step 4 of the computer-use plan in #96.

## Verdict

**Go, with one model.** `z-ai/glm-5.3-flash` put 20 of 20 first clicks inside the target box. The bar was 80%. The 95% Wilson lower bound for 20/20 is 84%. That bound covers these 20 fixed screens only. It does not predict accuracy on other desktops.

A 20-step task costs about **$0.003** in model fees (median $0.00014 per step, mean $0.00016, so $0.0027 to $0.0033). Model time is about 15 seconds in total (median 0.7 s per step, measured from sending the request to reading the whole reply), so the approval clicks, not the model, set the pace.

GLM 5.3 Flash is the only paid model tested. The free model was rate-limited, and Haiku 5.5, Qwen 3.7 Plus and Sonnet 5.5 were not approved for spend. Run them with the commands below if the plan needs a second choice.

## Results

| Model | Answered | Hits | Hit rate | Median cost/step | Median time/step | 20-step cost | vs 80% bar |
|---|---|---|---|---|---|---|---|
| z-ai/glm-5.3-flash ($0.15 in / $0.50 out per M tokens) | 20/20 | 20/20 | 100% | $0.00014 | 0.7 s | $0.0027 (median) to $0.0033 (mean) | pass |
| google/gemma-4-31b-it:free | 3/20 | 0/20 | not measured | $0 | 2.7 s (3 answers) | free | incomplete |

Gemma: the free tier returned HTTP 429 on 17 of 20 steps. The 3 answers it gave were wrong in the same way. It returned coordinates on a 0 to 1000 grid, not screen pixels, and each point would have landed in the box if rescaled. Its 0/20 says nothing reliable about its accuracy. The run did prove the harness works against the real API.

Cost is the `usage.cost` OpenRouter returns for each call. GLM's 20 calls cost $0.0033. The run was done twice (the second after review fixes to the script) with the same 20/20 result, $0.0067 spent in all. A typical step sent about 1,700 input tokens and got about 50 back.

## What the test was

- 20 fixed 1280×800 screenshots of simple tasks, taken from real GTK3 widgets on an Xvfb display: dialog buttons, a menu bar, an open menu, text fields, a close button, a checkbox, a radio button, a dropdown, a tab, a link, a list row, a switch, a cookie banner and a `+` button. The smallest target is 21 px high.
- Each task has the target's bounding box, read from the widget at capture time.
- Each model gets the screenshot plus a one-line task, and the `computer` tool shape planned in #104 (actions screenshot, click, double_click, move, type, key, scroll, wait; coordinates in screenshot pixels; the tool states the screen size).
- A hit is a `click` or `double_click` with integer coordinates inside the box (right and bottom edges excluded). Any other action, no tool call, or a point outside the box is a miss.
- Random clicking would hit about 0.4% of the time (the boxes cover 0.4% of the screen on average, 1.6% at most). GLM's clicks landed a median 2 px from the box centre.

## What it does not show

- Each task is scored on the first action only, not on a chain of steps. A "type in a field" task counts the click into the field.
- The screens are clean and the targets are labelled. Dense web pages, small high-DPI text, and screens that scale differently are untested.
- Coordinates must be in screenshot pixels. Gemma shows a model can silently answer on another grid, so #104 should check the model it ships with, not assume it.
- Temperature 0, so each model answers the same way on a rerun. GLM was run twice; Gemma once.

## Rerun

Needs `gcc`, GTK3 headers, `Xvfb` and ImageMagick `import`. The fixtures are committed, so only the model runs need a key.

```
node bench/click-accuracy/run.ts capture                       # rebuild the screenshots on a free Xvfb display
OPENROUTER_API_KEY=... node bench/click-accuracy/run.ts run --model google/gemma-4-31b-it:free
OPENROUTER_API_KEY=... node bench/click-accuracy/run.ts run --model z-ai/glm-5.3-flash --max-spend 0.10
node bench/click-accuracy/run.ts report
```

A paid model, or one with a missing price, is refused unless `--max-spend` is given. The run stops before any call, retries included, that could pass that cap. Raw per-step results are in `bench/click-accuracy/results/`.
