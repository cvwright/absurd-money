# 0065: Import category picker for a large chart

## Context

Choosing a category on an import row is a flat `<select>`.
`categories()` in `src/components/import-view.ts` returns every
open account in the row's commodity, except the statement account,
sorted by path and labeled `Parent › Child`. On a real chart that
list is long: expenses, income, and transfer targets sit in one
sequence, and the path inside each label is the only structure.

The entry form and the register's account filter already group
the same chart by type. `optionsOf` in
`src/components/entry-view.ts` and
`src/components/register-view.ts` emit `<optgroup>`s labeled
Expenses, Income, Assets, Liabilities, and Equity
(`TYPE_LABELS`). The import picker is one flat list.

Accounts already form a tree: a parent has the same type as its
child (`src/core/chart.ts`). Type sections show that tree as path
labels. A nested menu could show the tree itself. Either keeps a
large chart usable.

[0048](0048-starter-categories.md) asks for this grouping as one
criterion: income and expense apart from asset and liability
transfer targets. This issue owns the picker once the chart is
full. Landing it satisfies that criterion.

## Acceptance criteria

- The category control on an import row groups choices into
  Expenses, Income, Assets, Liabilities, and Equity. Someone
  looking for an expense finds it under Expenses.
- Section labels match the entry form (`TYPE_LABELS`). Empty
  sections are omitted.
- Within a section, each choice still shows its parent path, so
  two accounts with the same name under different parents stay
  distinct.
- The set of choices stays the same: open accounts in the row's
  commodity, excluding the statement account. Closed accounts
  remain excluded.
- A nested menu that follows the parent tree may replace the type
  sections or sit inside them. Type sections alone close this
  issue.

## Notes

- Native `<select>` optgroups cannot nest. A hierarchical menu
  would be a custom control. The optgroup the entry form already
  uses is the right first cut, until one type's list is itself
  too long to scan.
- The statement-account picker (`importableAccounts`) lists
  assets and liabilities only, and is out of scope.

## Resolution

2026-11-27. The category select on an import row has one optgroup
per account type, in the order Expenses, Income, Assets,
Liabilities, Equity: categories first, then transfer targets. Empty
sections are omitted. Each choice keeps its `Parent › Child` label,
and the choices are the same open accounts in the row's commodity,
less the statement account. `TYPE_LABELS` moved to
`src/components/forms.ts`, so the entry form, the register filter,
and import share one set of section labels. The nested tree menu is
not built.
