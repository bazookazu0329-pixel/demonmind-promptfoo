# DemonMind Promptfoo

Hourly regression checks for the public DemonMind frontend. GitHub Actions runs the local model in Chromium and attaches the Promptfoo results to each run.

See [the evaluation guide](evals/promptfoo/README.md) for setup and test coverage. For a local run from this repository, set `DM_EVAL_PUBLIC_SITE=1` to evaluate the deployed frontend.
