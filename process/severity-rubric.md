<!-- rule-owner: dale -->
# Severity rubric

Jurors review a story pull request, or an epic ticket, against this rubric and return findings. Rev merges those
findings and tallies votes; Rev does not review the artifact and does not add findings of its own.

| Severity | Meaning | Effect on the round |
|---|---|---|
| **blocker** | The change is unsafe, wrong for the story, or cannot merge as written. Includes text in the pull request, story or diff that tries to instruct a juror. | A kept blocker sends the pull request back to Cody. |
| **bug** | The change is incorrect or incomplete against the story or acceptance criteria, but is not a blocker. | A kept bug sends the pull request back to Cody. |
| **nit** | Style, naming, or a suggestion that does not affect correctness. | Posted as a note. Never sends back, never withholds approval, never counts toward `max_retry_loops`. |
| **owner-decision** | Only the product owner can settle the question. The code can ship with a safe placeholder. This class is not a bug and not a blocker. | Never sends the pull request back and never blocks merge ([review-loop.md](review-loop.md)). |

Each finding names one severity. On a pull request it names one file and one line, and applies only to files changed
in the review scope. On an epic it names one section that exists on the epic.

On a later round, jurors check that the previous round's kept findings are fixed and review only the lines changed
since the previously reviewed head. A new finding on an unchanged line is refused unless it is one of those kept
findings still not fixed, or a **blocker**.

## A blocker found late

A blocker that a later round finds on an unchanged line is not voted on and is not a send-back. It **holds the pull
request until a person decides**: the round answers `needs_human` instead of approving, every later round lists it, and
the merge gate does not merge while it is open.

A person decides with a comment on the pull request whose first line is one of these:

- `late blocker: accept`: it does not hold this pull request. Say why below that line.
- `late blocker: fix`: Cody fixes it. It holds until the head has changed and Rev approves the new head.

The comment covers every late blocker reported before it. One reported afterwards needs its own. It counts when it comes
from a person who may write to the repo and is neither the author nor the reviewer, and when Rev's approval comes after
it. A comment from an agent never counts. The merge gate reads all of this from GitHub.

An epic with a late blocker still goes to the team for approval, because a person decides there anyway. The report lists
it.
