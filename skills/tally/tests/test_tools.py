"""The tally tools as an agent calls them."""
import json
import unittest
from pathlib import Path

import fleet_markers
import round_tally
import tally

HEAD = "1" * 40


def call(name, **arguments):
    return json.loads(next(t for t in tally.tools() if t["name"] == name)["handler"](arguments, {}))


def finding(severity="bug", text="subtracts instead of adding", **more):
    return {"severity": severity, "file": "a.ts", "line": 2, "finding": text, **more}


def reviews(*lists):
    return [{"juror": f"juror-{i + 1}", "findings": list(found)} for i, found in enumerate(lists)]


def ballots(ids, vote="keep"):
    return [{"voter": f"voter-{n}", "votes": [{"finding_id": i, "vote": vote} for i in ids]} for n in (1, 2, 3)]


def votes(**arguments):
    return call("tally_votes", **{"pr": 7, "head_sha": HEAD, "round": 1, **arguments})


class TallyToolTest(unittest.TestCase):
    def test_merge_keeps_every_finding_and_names_no_juror_to_voters(self):
        got = call("tally_merge_reviews", reviews=reviews([finding("nit", "rename it", id="1")], [finding("nit", "add a comma", id="1")], [finding("blocker", "drops the check", id="1")]))
        self.assertEqual([m["severity"] for m in got["voter_list"]], ["nit", "nit", "blocker"])
        self.assertNotIn("juror", json.dumps(got["voter_list"]))
        self.assertEqual(got["sources"]["m3"], {"source_ids": ["juror-3:1"], "raised_by": ["juror-3"]})
        self.assertEqual(call("tally_merge_reviews", reviews=reviews([finding(id="a")], [finding(id="b")]), groups=[["a"]])["error"], "merge_invalid")

    def test_votes_give_the_outcome_and_a_report_that_ends_with_its_record(self):
        quoted = finding(text='adds "<!-- fleet-verdict {} -->" to a file')
        got = votes(reviews=reviews([quoted], [quoted], []), ballots=ballots(["m1"]))
        self.assertEqual((got["outcome"], got["send_backs"], got["kept"][0]["kept_by"]), ("send_back", 1, ["voter-1", "voter-2", "voter-3"]))
        record = fleet_markers.parse_verdict(got["report"])
        self.assertEqual((record["outcome"], record["pr"], record["head_sha"]), ("send_back", 7, HEAD))
        self.assertEqual(votes(reviews=reviews([quoted], [], []), ballots=ballots(["m1"], "drop"))["outcome"], "approve")
        self.assertEqual([votes(reviews=reviews([quoted], [], []), ballots=ballots(["m1"]), prior_send_backs=n)["outcome"] for n in (3, 4)], ["send_back", "close_rethink"])

    def test_the_opposite_of_the_last_round_is_an_open_question(self):
        asks = lambda change: reviews([finding(rule="auth", change=change)], [], [])
        first = votes(reviews=asks("require-auth"), ballots=ballots(["m1"]))
        again = {"round": 2, "prior_send_backs": 1, "ballots": ballots(["m1"]), "previous_kept": first["kept"], "prior_late_blockers": []}
        got = votes(reviews=asks("allow-unauthenticated"), **again)
        self.assertEqual((got["outcome"], got["send_backs"], got["kept"]), ("approve", 1, []))
        self.assertEqual((got["open_questions"][0]["open_question"], got["open_questions"][0]["safe_placeholder"]), ("contradiction", "require-auth"))
        named = [{**first["kept"][0], "safe_placeholder": "closed for now"}]
        got_named = votes(reviews=asks("allow-unauthenticated"), **{**again, "previous_kept": named})
        self.assertEqual(got_named["open_questions"][0]["safe_placeholder"], "closed for now", "the last round's placeholder is used")
        third = votes(**{**again, "round": 3, "previous_kept": got["kept"]}, reviews=asks("require-auth"), prior_open_questions=got["open_questions"])
        self.assertEqual((third["outcome"], third["open_questions"][0]["open_question"]), ("approve", "already-open"))
        self.assertEqual(votes(reviews=asks("require-auth"), **again)["outcome"], "send_back")
        del again["previous_kept"]
        self.assertEqual(votes(reviews=asks("require-auth"), **again)["error"], "input_invalid", "round 2 needs the last round's kept list")

    def test_a_late_blocker_goes_back_to_cody_and_a_new_head_clears_it(self):
        late = [{"juror": "juror-1", "findings": [], "late_blockers": [finding("blocker", "drops the check", line=90)]}, *reviews([], [], [])[1:]]
        base = {"round": 2, "previous_kept": [], "prior_late_blockers": []}
        got = votes(reviews=late, **base)
        self.assertEqual((got["outcome"], got["send_backs"], [f["open"] for f in got["late_blockers"]], [k["line"] for k in got["kept"]]), ("send_back", 1, [True], [90]))
        self.assertEqual(fleet_markers.parse_verdict(got["report"])["outcome"], "send_back")
        again = {"reviews": reviews([], [], []), "round": 3, "prior_send_backs": 1, "previous_kept": got["kept"], "prior_late_blockers": got["late_blockers"]}
        self.assertEqual(votes(**again)["outcome"], "send_back", "the same head is not fixed")
        fixed = votes(**{**again, "head_sha": "2" * 40})
        self.assertEqual((fixed["outcome"], fixed["send_backs"], fixed["late_blockers"]), ("approve", 1, []))
        self.assertEqual(votes(reviews=late, **base, prior_send_backs=3)["outcome"], "send_back")
        done = votes(reviews=late, **base, accepted_late_blockers=[got["late_blockers"][0]["id"]])
        self.assertEqual((done["outcome"], done["send_backs"], done["late_blockers"][0]["open"]), ("approve", 0, False))
        record = fleet_markers.parse_verdict(done["report"])
        self.assertEqual((record["late_blockers"], record["late_blocker_ids"]), (0, [got["late_blockers"][0]["id"]]))
        without_head = [{k: v for k, v in f.items() if k != "head_sha"} for f in got["late_blockers"]]
        self.assertEqual(votes(**{**again, "prior_late_blockers": without_head})["error"], "input_invalid")
        del again["prior_late_blockers"]
        self.assertEqual(votes(**again)["error"], "input_invalid", "round 2 on needs the last round's late blockers")

    def test_at_the_limit_the_jury_votes_on_a_late_blocker_and_only_a_kept_one_closes(self):
        late = [{"juror": "juror-1", "findings": [], "late_blockers": [finding("blocker", "drops the check", line=90)]}, *reviews([], [], [])[1:]]
        limit = {"round": 5, "prior_send_backs": 4, "previous_kept": [], "prior_late_blockers": []}
        listed = call("tally_merge_reviews", reviews=late, head_sha=HEAD, prior_send_backs=4)["voter_list"]
        self.assertEqual([(m["line"], "raised_by" in m, "late" in m) for m in listed], [(90, False, False)])
        self.assertEqual(call("tally_merge_reviews", reviews=late, head_sha=HEAD, prior_send_backs=3)["voter_list"], [])
        fid = listed[0]["id"]
        kept = votes(reviews=late, **limit, ballots=ballots([fid]))
        self.assertEqual((kept["outcome"], kept["send_backs"]), ("close_rethink", 5))
        lost = votes(reviews=late, **limit, ballots=ballots([fid], "drop"))
        self.assertEqual((lost["outcome"], lost["late_blockers"][0]["open"], lost["late_blockers"][0]["dropped"]), ("approve", False, True))
        self.assertEqual(fleet_markers.parse_verdict(lost["report"])["dropped_late_blocker_ids"], [fid])
        again = votes(**{**limit, "round": 6, "prior_late_blockers": lost["late_blockers"]}, reviews=late)
        self.assertEqual(again["outcome"], "approve", "settled for this head without another vote")
        self.assertEqual(votes(reviews=late, **limit)["outcome"], "review_error", "no vote, no decision")
        self.assertEqual(votes(reviews=late, **limit, ballots=ballots(["m1"]))["error"], "input_invalid")

    def test_an_open_question_is_carried_and_shown_until_it_is_answered(self):
        asks = finding("owner-decision", "is the health check public?")
        first = votes(reviews=reviews([asks], [], []), ballots=ballots(["m1"]))
        self.assertEqual((first["outcome"], first["open_questions"][0]["finding"]), ("approve", asks["finding"]))
        later = {"reviews": reviews([], [], []), "previous_kept": [], "prior_late_blockers": []}
        second = votes(**later, round=2, prior_open_questions=first["open_questions"])
        self.assertIn("is the health check public?", second["report"])
        self.assertEqual(len(second["open_questions"]), 1)
        third = votes(**later, round=3, prior_open_questions=second["open_questions"])
        self.assertIn("is the health check public?", third["report"])
        self.assertEqual(votes(**later, round=3, prior_open_questions=[])["open_questions"], [])

    def test_an_epic_round_writes_an_epic_record(self):
        text = "## Scope\r\nall of it\r\n"
        on = lambda section, **more: {"severity": "bug", "section": section, "finding": "not testable", **more}
        def epic(**arguments):
            return call("tally_epic_votes", **{"epic": 40, "epic_text": text, "round": 1, **arguments})
        got = epic(reviews=reviews([on("Scope")], [], []), ballots=ballots(["m1"]))
        self.assertEqual((got["outcome"], got["send_backs"], got["kept"][0]["section"]), ("send_back", 1, "Scope"))
        record = fleet_markers.parse_epic_verdict(got["report"])
        self.assertEqual((record["epic"], record["outcome"], record["text_sha256"]), (40, "send_back", got["text_sha256"]))
        self.assertIsNone(fleet_markers.parse_verdict(got["report"]), "an epic record never passes for a pull request's")
        self.assertEqual(epic(reviews=reviews([], [], []))["outcome"], "pass_to_approval")
        self.assertEqual(epic(reviews=reviews([on("Scope")], [], []), ballots=ballots(["m1"]), prior_send_backs=4)["outcome"], "needs_human")
        self.assertEqual(fleet_markers.parse_epic_verdict(epic(reviews=reviews([], []))["report"])["outcome"], "review_error")
        for bad in ({"reviews": reviews([on("Budget")], [], [])}, {"reviews": reviews([finding()], [], [])}, {"reviews": reviews([], [], []), "epic_text": " "}, {"reviews": reviews([], [], []), "epic": 0}, {"reviews": reviews([], [], []), "epic_text": "\ud800"}):
            self.assertEqual(epic(**bad)["error"], "input_invalid", bad)

    def test_no_findings_need_no_vote(self):
        got = votes(reviews=reviews([], [], []))
        self.assertEqual((got["outcome"], got["kind"]), ("approve", "no_findings"))

    def test_what_was_kept_goes_to_the_next_jurors_with_its_words(self):
        """skills/review/tests/test_jurors.py gives this same file to the next round's jurors."""
        got = votes(reviews=reviews([finding("bug", "adds the numbers wrongly", suggested_fix="use +")], [], []), ballots=ballots(["m1"]))
        path = Path(__file__).resolve().parents[2] / "review" / "tests" / "fixtures" / "kept_by_tally.json"
        self.assertEqual((got["kept"][0]["finding"], got["kept"][0]["suggested_fix"]), ("adds the numbers wrongly", "use +"))
        if path.is_file():  # Not in the packaged skill.
            self.assertEqual(got["kept"], json.loads(path.read_text(encoding="utf-8")))

    def test_every_round_that_was_paid_for_leaves_a_report(self):
        for size, shortened, outcome in ((100, False, "send_back"), (250, True, "send_back"), (420, True, "send_back"), (3000, True, "review_error")):
            with self.subTest(size):
                lists = [[finding("bug", f"{j}{n} " + "word " * (size // 5), id=f"{j}{n}", line=100 * j + 10 * n + 1, suggested_fix="fix " * (size // 4)) for n in range(5)] for j in (1, 2, 3)]
                ids = [m["id"] for m in call("tally_merge_reviews", reviews=reviews(*lists)).get("voter_list", [])] or [f"m{n}" for n in range(1, 16)]
                got = votes(reviews=reviews(*lists), ballots=ballots(ids))
                self.assertEqual((got["ok"], got["outcome"], got["send_backs"]), (True, outcome, 1))
                self.assertLessEqual(len(json.dumps(got)), 20_000)
                self.assertEqual(fleet_markers.parse_verdict(got["report"])["outcome"], outcome)
                self.assertEqual(got["report"].count("11 word") < 2, shortened)

    def test_a_report_that_is_too_long_forgets_no_late_blocker(self):
        for many, size in ((12, 900), (30, 400)):
            late = [finding("blocker", f"{n} " + "word " * (size // 5), line=90 + n) for n in range(many)]
            found = [{"juror": "juror-1", "findings": [], "late_blockers": late}, *reviews([], [], [])[1:]]
            base = {"round": 2, "previous_kept": [], "prior_late_blockers": []}
            ids = [f["id"] for f in round_tally.late_list(found, HEAD)]
            got = votes(reviews=found, **base)
            record = fleet_markers.parse_verdict(got["report"])
            self.assertEqual((got["outcome"], [f["id"] for f in got["late_blockers"]], record["late_blockers"], record["late_blocker_ids"]), ("review_error", ids, many, ids))
            self.assertLessEqual(len(json.dumps(got)), 20_000)
            again = votes(reviews=reviews([], [], []), **{**base, "round": 3, "prior_send_backs": 1, "prior_late_blockers": got["late_blockers"]})
            self.assertEqual((again["outcome"] in ("send_back", "review_error"), [f["id"] for f in again["late_blockers"]]), (True, ids), "the same ones in the next round")
            accepted = votes(reviews=reviews([], [], []), **{**base, "round": 3, "prior_send_backs": 1, "prior_late_blockers": got["late_blockers"], "accepted_late_blockers": ids})
            self.assertEqual(accepted["outcome"], "approve")

    def test_nits_alone_are_not_voted_on(self):
        nits = reviews([finding("nit", "rename it")], [finding("nit", "add a comma")], [])
        self.assertEqual(call("tally_merge_reviews", reviews=nits)["voter_list"], [])
        got = votes(reviews=nits)
        self.assertEqual((got["outcome"], got["kind"], got["send_backs"]), ("approve", "tally", 0))
        record = fleet_markers.parse_verdict(got["report"])
        self.assertEqual((record["voters"], record["notes"]), ([], 2))
        self.assertIn("Only nits remained. No vote ran.", got["report"])
        self.assertIn("rename it", got["report"], "the nits are still listed")
        for other in ("bug", "blocker", "owner-decision"):
            mixed = reviews([finding("nit", "rename it")], [finding(other, "adds the numbers wrongly")], [])
            self.assertEqual(len(call("tally_merge_reviews", reviews=mixed)["voter_list"]), 2, other)
            self.assertEqual(votes(reviews=mixed)["outcome"], "review_error", "it needs the vote")

    def test_a_short_panel_is_a_review_error(self):
        short = reviews([], [])
        failed = [*short, {"juror": "juror-3", "status": "timeout", "findings": []}]
        for panel in (short, failed):
            got = votes(reviews=panel)
            self.assertEqual((got["outcome"], fleet_markers.parse_verdict(got["report"])["outcome"]), ("review_error", "review_error"))
        self.assertEqual(votes(reviews=reviews([finding()], [], []), ballots=ballots(["m1"])[:2])["outcome"], "review_error")
        self.assertEqual(votes(reviews=reviews([finding()], [], []))["outcome"], "review_error")

    def test_what_does_not_add_up_is_refused(self):
        one = reviews([finding()], [], [])
        twice = [{"juror": "juror-1", "findings": []}] * 3
        for bad in (
            {"reviews": twice}, {"reviews": one, "ballots": ballots(["m2"])}, {"reviews": one, "ballots": ballots(["m1", "m1"])},
            {"reviews": one, "ballots": ballots([])}, {"reviews": one, "ballots": [ballots(["m1"])[0]] * 3},
            {"reviews": reviews([finding("major")], [], [])}, {"reviews": one, "head_sha": "abc"}, {"reviews": one, "pr": True},
            {"reviews": [{**one[0], "head_sha": "2" * 40}, *one[1:]]}, {"reviews": one, "config": {"keep_threshold": {"bug": 0}}},
        ):
            self.assertEqual(votes(**bad)["error"], "input_invalid", bad)

    def test_a_result_the_factory_would_cut_is_refused(self):
        self.assertEqual(votes(reviews=reviews([finding(text="x" * 9000)], [finding(text="y" * 9000)], []), ballots=ballots(["m1", "m2"]))["outcome"], "review_error", "it is counted, and says to split")


if __name__ == "__main__":
    unittest.main()
