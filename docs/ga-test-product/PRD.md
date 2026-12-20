---
kind: prd
template: prd-v1
product: pantry-list
title: Pantry List, a shared list of what is in the pantry
scope:
  in: ["Add an item", "See the list", "Change an item's quantity", "Mark an item used up and remove it", "Keep the list in a database"]
  out: ["User accounts and sign-in", "Shopping suggestions", "Barcode scanning", "Sharing between households"]
outcomes:
  - id: pantry
    title: A household can keep its pantry list on a website
    outcome: Anyone in the household can open the website, see what is in the pantry, and keep the list up to date, and the list is still there after the page is reloaded or the site is restarted.
    success_measure: A person adds three items, changes one quantity, removes one item, reloads the page, and sees the same two items with the changed quantity.
    why: The household wants one list it can check from any device before shopping.
    capabilities:
      - id: store
        title: Pantry items kept in a database
        story: As a household member, I want the pantry list kept in a database so that it is still there after a reload or restart.
        demo_line: an item saved through the site is read back from the database after the site restarts
        depends_on: []
        user_facing: false
        design: No user-facing change.
        architecture: A PostgreSQL table of pantry items (id, name, quantity, unit, updated time). The site reads its database address from configuration.
        security: No personal data beyond item names.
        testability: integration check that writes an item, restarts the site, and reads the item back.
      - id: list
        title: See the pantry list
        story: As a household member, I can open the website and see every pantry item with its quantity.
        demo_line: the home page lists each pantry item with its quantity and unit, or says the pantry is empty
        depends_on: [store]
        user_facing: true
        design: Home page with the list, an empty state, and a heading "Pantry List".
        architecture: The page reads the items from the database.
        security: No security impact.
        testability: browser check opens the home page and reads the list.
      - id: add
        title: Add an item
        story: As a household member, I can add an item with a name, quantity and unit so that the list shows what I bought.
        demo_line: after adding "Rice, 2 bags", the list shows "Rice, 2 bags" and still shows it after a reload
        depends_on: [list]
        user_facing: true
        design: An add form above the list; a missing name shows an error and adds nothing.
        architecture: The form saves a new row in the database.
        security: Input is shown as text, never run as code.
        testability: browser check adds an item, reloads, and sees it.
      - id: change
        title: Change an item's quantity
        story: As a household member, I can change an item's quantity so that the list matches what is left.
        demo_line: changing "Rice, 2 bags" to "Rice, 1 bag" shows the new quantity after a reload
        depends_on: [add]
        user_facing: true
        design: Each list row has a quantity field and a Save button.
        architecture: The change updates the row in the database.
        security: Input is shown as text, never run as code.
        testability: browser check changes a quantity, reloads, and sees it.
      - id: remove
        title: Remove an item that is used up
        story: As a household member, I can remove an item that is used up so that the list stays accurate.
        demo_line: removing "Rice" takes it off the list, and it stays gone after a reload
        depends_on: [add]
        user_facing: true
        design: Each list row has a Remove button.
        architecture: The removal deletes the row from the database.
        security: No security impact.
        testability: browser check removes an item, reloads, and sees it gone.
---

# PRD: Pantry List

**Product:** pantry-list

## What it is

Pantry List is a small website a household uses to keep track of what is in the pantry. It is the test
product for the BCL Fleet GA acceptance test: a database-backed website that a user can use.

## Who uses it

Anyone in the household, from a phone or a computer. There are no accounts in this version.

## What a person can do

1. Open the website and see every pantry item with its quantity and unit, or a message that the pantry is empty.
2. Add an item with a name, a quantity and a unit.
3. Change an item's quantity.
4. Remove an item that is used up.
5. Reload the page, or come back after the site restarts, and see the same list, because the list is kept in a database.

## Done when

- The site runs in a test environment that Thanos deployed, with its PostgreSQL database.
- Tessa's browser checks pass for seeing, adding, changing and removing items, and each change survives a reload.
- An integration check shows an item is read back from the database after the site restarts.

## Out of scope

- User accounts and sign-in
- Shopping suggestions
- Barcode scanning
- Sharing between households
