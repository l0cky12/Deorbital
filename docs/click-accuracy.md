# Click accuracy of cheap models

Measured 2026-12-02 for issue #103, step 4 of the computer-use plan in #96.

## Verdict

**Go, with one model.** `z-ai/glm-5.3-flash` put 20 of 20 first clicks inside the target box. The bar was 80%. With 20 samples, the 95% lower bound for 20/20 is 84%, so the pass does not depend on luck.

A 20-step task costs about **$0.003 to $0.004** in model fees (median $0.00014 per step, mean $0.00017). Model time is about 14 seconds in total (median 0.7 s per step), so the approval clicks, not the model, set the pace.

Only that one model ran. The free model was rate-limited, and Haiku 5.5, Qwen 3.7 Plus and Sonnet 5.5 were not approved for spend. Run them with the command below if the plan needs a second choice.

## Results

| Model | Answered | Hits | Hit rate | Median cost/step | Median time/step | 20-step cost | vs 80% bar |
|---|---|---|---|---|---|---|---|
| z-ai/glm-5.3-flash ($0.15 in / $0.50 out per M tokens) | 20/20 | 20/20 | 100% | $0.00014 | 0.7 s | $0.0027 (median) to $0.0035 (mean) | pass |
| google/gemma-4-31b-it:free | 3/20 | 0/20 | not measured | $0 | n/a | free | inconclusive |

Gemma: the free tier returned HTTP 429 on 17 of 20 steps. The 3 answers it gave were wrong in the same way. It returned coordinates on a 0 to 1000 grid, not screen pixels, and each point would have landed in the box if rescaled. Its 0/20 says nothing reliable about its accuracy. The run did prove the harness works against the real API.

Cost is the `usage.cost` OpenRouter returns for each call. GLM's 20 calls cost $0.00346 in total. A typical step sent about 1,700 input tokens and got about 50 back.

## What the test was

- 20 fixed 1280×800 screenshots of simple tasks, taken from real GTK3 widgets on an Xvfb display: dialog buttons, a menu bar, an open menu, text fields, a close button, a checkbox, a radio button, a dropdown, a tab, a link, a list row, a switch, a cookie banner and a `+` button. The smallest target is 21 px high.
- Each task has the target's bounding box, read from the widget at capture time.
- Each model gets the screenshot plus a one-line task, and the `computer` tool shape planned in #104 (actions screenshot, click, double_click, move, type, key, scroll, wait; coordinates in screenshot pixels; the tool states the screen size).
- A hit is a `click` or `double_click` whose point is inside the box. Any other action, no tool call, or a point outside the box is a miss.
- Random clicking would hit about 0.4% of the time (the boxes cover 0.4% of the screen on average, 1.6% at most). GLM's clicks landed a median 2 px from the box centre.

## What it does not show

- Each task is scored on the first action only, not on a chain of steps. A "type in a field" task counts the click into the field.
- The screens are clean and the targets are labelled. Dense web pages, small high-DPI text, and screens that scale differently are untested.
- Coordinates must be in screenshot pixels. Gemma shows a model can silently answer on another grid, so #104 should check the model it ships with, not assume it.
- One run per model at temperature 0.

## Rerun

Needs `gcc`, GTK3 headers, `Xvfb` and ImageMagick `import`. The fixtures are committed, so only the model runs need a key.

```
node bench/click-accuracy/run.ts capture                       # rebuild the screenshots on a free Xvfb display
OPENROUTER_API_KEY=... node bench/click-accuracy/run.ts run --model google/gemma-4-31b-it:free
OPENROUTER_API_KEY=... node bench/click-accuracy/run.ts run --model anthropic/claude-haiku-5.5 --max-spend 0.25
node bench/click-accuracy/run.ts report
```

A paid model is refused unless `--max-spend` is given, and the run stops before any step that could pass that cap. Raw per-step results are in `bench/click-accuracy/results/`.
