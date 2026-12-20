---
kind: story
ref: "#111"
title: Notes board lists and adds notes
acceptance_criteria:
  - id: AC1
    given: the notes board is deployed
    when: a visitor opens /
    then: the page shows "Notes board" and an "Add note" button
    verify: e2e
    browser:
      - action: goto
        path: /
      - action: expect_text
        text: Notes board
      - action: expect_visible
        selector: '#add-note'
  - id: AC2
    given: the notes board is open
    when: the visitor adds a note "from the browser"
    then: the page shows "from the browser"
    verify: e2e
    browser:
      - action: goto
        path: /
      - action: fill
        selector: '#note-text'
        value: from the browser
      - action: click
        selector: '#add-note'
      - action: expect_text
        text: from the browser
---

# Story: Notes board
