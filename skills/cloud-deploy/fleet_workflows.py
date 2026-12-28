"""The two workflow files that let Tessa and Thanos run their tools in a product's repository (docs/agent-ci-jobs.md). The
text comes from thanos/src/agent-workflows.ts and a test compares them (thanos/test/agent-job.test.ts)."""

_TEXT = """# Started by {name} on the Agent Factory. The fleet wrote this file; what it does is in the workflow it calls
# (https://github.com/BeerCanLabs/bcl-fleet, docs/agent-ci-jobs.md). It runs none of this repository's code.
name: Fleet {name}
on:
  workflow_dispatch:
    inputs:
      request:
        description: What to do, as JSON. {name} fills it in.
        required: true
        type: string
permissions: {{}}
{one}jobs:
  fleet:
    permissions:
      contents: read{more}
    uses: BeerCanLabs/bcl-fleet/.github/workflows/{key}-job.yml@ci-jobs-v1
"""

_ONE = """# His jobs run one at a time, and a run that somebody else starts does not take their place.
concurrency:
  group: fleet-thanos-${{ github.actor_id }}
  cancel-in-progress: false
"""

#: File in .github/workflows -> the exact text.
JOB_FILES = {
    "fleet-tessa.yml": _TEXT.format(name="Tessa", key="tessa", more="", one=""),
    "fleet-thanos.yml": _TEXT.format(name="Thanos", key="thanos", more="\n      id-token: write", one=_ONE),
}
