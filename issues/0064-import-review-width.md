# 0064: Import review list is too narrow

## Context

On a 16:9 display the import review occupies about the center half
of the screen. The last column, the "Rule…" button, is cut off so
only the "R" shows.

`money-app.ts` caps `main` (and `nav`) at `max-width: 760px` and
centers it. On a 1440px-wide screen that is just over half the
width. The review table (`renderReview` in
`src/components/import-view.ts`) renders inside that column. Its
columns are a checkbox, Date, Description, Amount, Action,
Category, Payee, and `Rule…` (a `button.link` titled "Always
categorize rows like this one").

The table is `width: 100%` (`src/components/view-styles.ts`).
Inputs and selects use `min-width: 0` and `max-width: 100%`, so
the row compresses into the column. `.scroll` is
`overflow-x: auto`, but the table does not grow past the column,
so the last control is clipped and there is nothing to scroll to.

## Acceptance criteria

- On a 16:9 desktop the review shows the full "Rule…" control,
  the payee field, and the category select, with the description
  still readable.
- The list uses the horizontal space a wide display has. A
  reading-width cap can stay on the notes and the approve bar.
- On a narrow viewport every column stays reachable, including
  by horizontal scroll.
- The account picker, file picker, and profile editor above the
  table stay usable at the widths they work at today.

## Notes

- Reported on a 16:9 display: the list is roughly the center 50%
  of the screen, and only the "R" of "Rule…" is visible.
- The 760px cap is shared by every page. This issue is the import
  review list; leave the other pages alone unless the same clip
  shows up there.
