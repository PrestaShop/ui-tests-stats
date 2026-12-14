# UI tests statistics

**→ [build.prestashop-project.org/ui-tests-stats](https://build.prestashop-project.org/ui-tests-stats/)**

Statistics on the PrestaShop UI test campaigns, whoever launched them: which campaigns are
flaky, how often a retry rescues them, and which scenario fails. The campaigns are launched
from [the core repository](https://github.com/PrestaShop/PrestaShop) and its forks ("UI tests
campaigns" workflow) and, until it is archived, through
[ga.tests.ui.pr](https://github.com/PrestaShop/ga.tests.ui.pr) and its forks. Their results
are read back from the GitHub API.

| Path | Content |
|---|---|
| [`tools/stats/`](tools/stats/README.md) | The collector and the dashboard. Its README says what is counted, how, and how to run it locally. |
| `.github/workflows/stats.yml` | The daily collection. |
| `.github/workflows/stats-tests.yml` | The tests of the tool, on pull requests. |

The code is on `main`. The collected results (`data/`) and the published dashboard (`docs/`)
are on the `stats` branch, which only the daily collection writes.

This tool was written in ga.tests.ui.pr, where its earlier history is.
