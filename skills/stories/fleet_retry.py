"""Sends a request that only reads again after a dropped connection or a temporary server error, like retrySafe in
access/http.ts. Never for a request that changes something: a failed answer does not say whether the change was made.
"""
from __future__ import annotations

import http.client
import time

#: Seconds before the second and the third try.
WAITS = (0.25, 1.0)
TEMPORARY = (500, 502, 503, 504)


def read_again(attempt, seconds: float):
    """The answer of `attempt(timeout)`, a tuple with the status first. All tries together stay inside `seconds`.

    What the last try answered or raised is what the caller gets, as if there had been one.
    """
    end = time.monotonic() + seconds
    for wait in (*WAITS, None):
        lost = answer = None
        try:
            answer = attempt(max(0.05, end - time.monotonic()))
            if answer[0] not in TEMPORARY:
                return answer
        except (OSError, http.client.HTTPException) as err:
            lost = err
        if wait is None or end - time.monotonic() <= wait:
            if lost is not None:
                raise lost
            return answer
        time.sleep(wait)
