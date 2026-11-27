# 0058: Search the register by memo, payee, account, and amount

## Context

There is no way to find a transaction except by scrolling a register.
The search box should work like the one in Mac Mail: a bare word looks
everywhere it makes sense, and a few keywords (`from:`, `to:`, `< 300`)
narrow the search in the obvious way.

The projection already holds everything a search needs, so search is a
read over the projection, with no new messages and no new State. It
does not need full-text search either. A personal ledger has tens of
thousands of entries, and a scan of `txns` with `LIKE` takes a few
milliseconds in the worker.

SQL can't do all of it by itself, though, because of how the
projection stores things (`src/projection/projection.ts`):

- **Memo.** `txns.memo` is the effective memo, with edits applied, so
  it can be matched directly. But SQLite's `LIKE` ignores case only
  for ASCII, so "café" does not match "CAFÉ".
- **Payee and account.** `txns.payee` and `postings.account` are
  random IDs, and the names live in the payees and chart State
  documents (see "Payees, import rules" in
  [design/ACCOUNTING.md](../design/ACCOUNTING.md)). A name has to be
  turned into a set of IDs before SQL can use it.
- **Amount.** `postings.amount` is a wire Int with an exponent on each
  split, so "42.17" never matches `4217` as text. `approx` may be used
  for range filters but never for equality (see the comment on the
  fold schema and [design/AMOUNTS.md](../design/AMOUNTS.md)).

## Query syntax

A query is a list of terms separated by spaces, and a transaction must
match every term. Whitespace after a colon or an operator is allowed,
so `from: checking` and `< 300` work. Use double quotes for a value
with spaces: `payee:"blue bottle"`. Text and name matching is a
substring match that ignores case and accents.

| Term | Matches a transaction whose… |
| --- | --- |
| `coffee` (bare word) | memo, payee name, or any account name contains it |
| `42.17` (bare number) | total or any single posting is exactly 42.17, or memo/payee/account contains the text |
| `from:checking` | some account it takes money *out of* (negative posting) has a name containing "checking" |
| `to:groceries` | some account it puts money *into* (positive posting) has a name containing "groceries" |
| `account:visa` | some posting, on either side, is to an account whose name contains "visa" |
| `payee:blue` | payee name contains "blue" |
| `memo:refund` | memo contains "refund" |
| `< 300`, `<= 300`, `> 50`, `>= 50`, `= 42.17` | amount compares as given |
| `50..300` | amount is between 50 and 300, inclusive |
| `date:2025`, `date:2025-03`, `date:2025-03-14` | date falls in that year, month, or day |
| `after:2025-01-15`, `before:2025-02` | date is strictly after or before it |

Account names are matched against the full path, so `to:food`
matches `Expenses:Food:Groceries` and `Expenses:Food:Dining`. The
`from:`/`to:` split follows the sign convention in the journal, where
a purchase posts negative to the card or bank account and positive to
the expense account. So a grocery run is `from:checking to:groceries`.

**What "amount" means** for the comparisons:

- If the query has `from:`, `to:`, or `account:`, or the search is
  limited to the open register, the comparison is against the
  postings to those accounts.
- Otherwise it is against the transaction's total: the sum of its
  positive postings, per commodity. For the example entry in
  ACCOUNTING.md, that's 84.23, not 61.12 or 23.11.
- Comparisons always use the absolute value, and each posting in its
  own commodity. `< 300` never converts between currencies.

A word ending in a colon that isn't one of these keywords, like
`re:`, is treated as a bare word, so searching for memo text that has
a colon in it still works.

## Design

Parsing and matching are separate, so each can be tested on its own.

1. **Parser, in core.** `src/core/search-query.ts` turns the text into
   a list of terms: `{ kind: 'text' | 'from' | 'to' | 'account' |
   'payee' | 'memo', value }`, `{ kind: 'amount', op, value: Decimal }`
   with values from `parseDecimal` (`src/core/amount.ts`), and
   `{ kind: 'date', after?, before? }` with ISO dates. Pure and total:
   every string parses, and anything malformed falls back to a bare
   word. Unit-tested in vitest.
2. **Names to IDs, in JS.** Resolve each name term against the payee
   list and chart the UI already holds, giving a set of IDs for each
   term. Don't use `json_each` over `docs.body`, which would tie the
   query to the documents' layout.
3. **One SQL query** over `txns`, with one `AND` clause per term:
   - Bare word: `(fold(t.memo) LIKE ? OR t.payee IN (...) OR EXISTS
     (posting to an account IN (...)))`. `fold` is a SQL function
     registered in the worker with `createFunction`: NFKD, lowercase,
     combining marks removed. Apply the same fold to the query.
   - `from:` / `to:`: `EXISTS` a posting to an account in the set,
     with `amount LIKE '-%'` or `NOT LIKE '-%'`. The sign test uses
     the TEXT column, not `approx`.
   - `payee:` / `memo:`: only that field's part of the bare-word
     clause.
   - Dates: `t.date` comparisons on the ISO string. A `date:` year
     also limits `t.topic` to that `journal-YYYY` segment.
   - Amounts: a range on `approx` (or on the `SUM` of positive
     `approx` for totals), widened by a small tolerance so it never
     drops a true match.
4. **Exact amount check, in JS.** For every amount term, recompute the
   compared amount from the rows' `amount`/`exp` as `bigint` and keep
   only the rows that really match. `approx` only narrows.

Results are one row per transaction, newest first: date, payee, memo,
the accounts it touches, and its amounts. Picking a result opens that
transaction in context.

## UI

One plain text field that takes the syntax above. No suggestions or
chips: those are 0062, built on top of this. Keep the parsed terms
separate from the text field so that 0062 can add a term that holds a
resolved payee or account ID without changing `search()`.

## Acceptance criteria

- Every term in the syntax table works, alone and combined, and a
  transaction must match every term.
- Text matching ignores case and accents.
- Amounts are compared exactly, never through floats, including
  postings at different exponents (`42.17` against `42170` at
  exponent 3) and a near miss that `approx` lets through but the
  exact check rejects.
- `from:` and `to:` pick the side by the posting's sign. A transfer
  from checking to savings matches `from:checking` and `to:savings`,
  but not `to:checking`.
- Search covers the whole ledger, every loaded year, and can be
  limited to the account currently open.
- Payee and account renames are picked up without a refold, because
  names are resolved when the search runs.
- The parser has unit tests for every term kind, quoting, the
  whitespace after `:`/`<`, unknown keywords, and malformed input
  (`< abc`, `date:2025-13`), each of which falls back to bare words.
- `search()` is tested against in-memory SQLite.
- No schema change and no `PROJECTION_VERSION` bump. If one turns out
  to be needed (see below), bump the version; don't migrate.

## Notes

Defaults proposed above, to be confirmed:

- **AND only.** Repeating a keyword (`to:groceries to:dining`) means
  both must match, which is rarely what you want. OR within a keyword
  (or a `,` list: `to:groceries,dining`) and negation
  (`-memo:reimbursed`) are left for later. Space them so they don't
  break the syntax above.
- **Reversed and replaced entries.** Show them, marked as reversed,
  rather than hiding them: when you search, you often want the
  mistake you corrected. Possibly collapse them the way
  `register(…, collapse)` does.
- **Raw imported text.** The bank's original description (for
  example `SQ *BLUE BOTTLE COFFEE 88`) isn't in the projection, so a
  payee that has since been renamed can't be found by it. Keeping
  that text would mean a new column and a `PROJECTION_VERSION` bump.
  Out of scope here; open an issue if people miss it.
- **Performance.** Check the query against the seeded 10k-entry space
  from 0039. If the scan is slow on a phone, add an index or cache
  the folded memo.
- **No FTS5.** Decided against it: it matches words rather than
  substrings, it needs an index kept in sync with edits, and a scan
  is already fast enough at this size.

## Resolution

2026-11-27. The syntax, matching, and resolving names are in
`src/core/search-query.ts`: `parseQuery`, `resolveTerms`, and
`matches`, with unit tests. `Projection.search(terms, { account,
limit })` narrows the candidates in SQL and checks each one with
`matches`, returning the newest 200 by default and whether there are
more. It registers `search_fold` (`foldText`) as a SQL function.

The search field is in the register view. While it has a query, its
results replace the register: date, payee and memo, from and to
accounts, and the total, or with "Only this account" checked, that
account's amount. "Show" switches to the result's account (the open
one if the result touches it, else its first balance-sheet account)
and marks the line, turning on "Show reversals" if the line was
collapsed away.

Changes from the design above:

- Names resolve inside the projection, from the State documents it
  already holds, so the page makes one call instead of passing ID
  sets in. The page still parses the query, so 0062 can add terms.
- Account filters are `t.id IN (SELECT txn …)`, not a correlated
  `EXISTS`. SQLite answered the `EXISTS` through `postings_account`,
  once per transaction, which took 9.4 s on 10k entries. Against
  10k entries in Node, a text search takes about 50 ms and
  `< 1.00 to:groceries`, which leaves every entry as a candidate,
  about 210 ms.
- A keyword or operator with no value yet (`from:`, `<`) is skipped
  rather than searched as a word, so results don't empty out while
  the value is being typed.

Not done: the UI was only typechecked and built, not tried in a
browser. 0039 should time search on a phone too.
