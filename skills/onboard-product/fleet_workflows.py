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
# One at a time, and never stopped by the next.
concurrency:
  group: fleet-{key}
  cancel-in-progress: false
jobs:
  fleet:
    permissions:
      contents: read{more}
    uses: BeerCanLabs/bcl-fleet/.github/workflows/{key}-job.yml@ci-jobs-v1
    with:
      request: ${{{{ inputs.request }}}}
"""

#: Path in the repository -> the exact text.
FILES = {
    ".github/workflows/fleet-tessa.yml": _TEXT.format(name="Tessa", key="tessa", more=""),
    ".github/workflows/fleet-thanos.yml": _TEXT.format(name="Thanos", key="thanos", more="\n      id-token: write"),
}
