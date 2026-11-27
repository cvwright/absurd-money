# Items and Upkeep

An item is anything the household spends on over time: a house, a car,
a water heater, the dog, a family member's medical care. The ledger
already records what each expense cost, when, to whom, and (with
receipts) the invoice. What it lacks is *who or what* an entry was for.
Adding that answers "when did we last change the brakes on the Honda?"
or "what did the vet cost last year?" from the register. For things
that wear out, it also turns "when will we replace the water heater?"
into a budgeting question, which is why this belongs in the books rather
than in a separate maintenance app.

The data-model context is [ACCOUNTING.md](ACCOUNTING.md). This document
is the items design; the field-by-field schemas go in
[SCHEMAS.md](SCHEMAS.md) when it is built (0059).

## Scope

An item is a label with optional dates and, for things that wear out,
an optional expected replacement. It is not an account, and its value
is never tracked: no asset account for the house or car, no
depreciation, no appraisals.

Items cover people and pets as well as things, so nothing in the model
or the UI may assume an item is an object that wears out. Every field
but the name is optional, and the language stays neutral: an item has a
start and an end, never "acquired" or "retired", "born" or "died". The
UI shows an item with an end date as inactive, without saying why.

Upkeep with no money attached (a DIY oil change, an odometer reading, a
vaccination record) is deferred; see "Later: per-item logs".

## Items are one State document

`ledger/items` holds every item, keyed by a random `item_` ID, never
derived from the name, like accounts and payees:

```json
{
  "v": 1,
  "rev": 3,
  "items": {
    "item_Qw7rT2mK9vXb4NpL1sZd": {
      "name": "Water heater", "start": "2019-06-02",
      "life_months": 144,
      "replace_cost": {"amount": "180000", "exp": 2, "cur": "USD"},
      "envelope": "env_Hh4kP8wN2cRt6YvB0mQx"
    },
    "item_Zp3nB6yH1cWq8KtM5vRf": {
      "name": "Honda Civic", "start": "2021-03-15", "end": "2031-08-01"
    },
    "item_Mc5vL9qT3xNb7KwR2hYp": {"name": "Biscuit"}
  }
}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string | yes | Non-empty. |
| `start` | date | no | When the item began: bought, installed, adopted. |
| `end` | date | no | When it stopped being active. Not before `start`. |
| `life_months` | positive integer | no | Expected time from `start` to replacement. Only for things that wear out. |
| `replace_cost` | amount | no | Expected cost of the replacement. |
| `envelope` | `EnvelopeId` | no | The envelope that saves toward the replacement. |
| `replaces` | `ItemId` | no | The item this one took over from. |

The list is small and edited a few times a year, which is what a single
State document suits. An item is never removed, because entries cite it
forever; an item that is no longer active gets an `end` date instead.
Replacing the water heater ends the old item and adds a new one with
`replaces`, so "when did we replace it?" is the old item's `end` date
and the entries that name it.

## Entries name items

An entry may name any number of items: `"items": ["item_…", …]`. One
invoice can cover both cars, and a plumber can fix the water heater and
a sink in one visit. Items attach to the entry, not to a split. A split
names an account, and an item is orthogonal to the chart.

`items` is editable like `payee`: a `ledger.edit` replaces the whole
list, and the latest edit wins. It is allowed on locked and reversed
entries, since it changes no balance. Most links will be added after the
fact, by edit, which keeps the entry form simple. An entry may name an
item whose dates don't cover the entry's date; the dates are
descriptive, not a constraint.

`items` is an optional field of `ledger.entry` and `ledger.edit` v1.
Nothing has been deployed yet, so v1 is amended in place rather than
bumped; once real data exists, adding a field means a new `v`, since
strict decoding treats an unknown field as invalid.

Rule 1 of the per-year sharing constraints in
[ACCOUNTING.md](ACCOUNTING.md) holds: an entry cites item IDs that
resolve against `ledger/items` in State, so a segment reader can see
what an entry was for.

## Forecasts feed envelopes

An item with `start`, `life_months`, and `replace_cost` has an expected
replacement date and a cost to save toward. Items without them simply
have no forecast. If an item names an `envelope`, it becomes a sinking
fund, and several items may share one envelope ("Home: replacements").
The client suggests that envelope's monthly schedule amount as the sum
of each active item's straight-line contribution,
`replace_cost / life_months`. That figure is a suggestion only. The user
accepts it as a `ledger/budget` schedule entry, so the budget still
holds only facts and intent the user wrote, and editing an item never
silently changes the budget.

The replacement itself is ordinary spending from that envelope,
provided the expense account it posts to has the envelope as its
`spent_from`.

An items view lists what comes due in the next N months, by expected
date, with each item's history of entries. Expected dates are estimates
and only displayed. Reminders are this in-app list, not push
notifications: a push needs a server that knows due dates, and this one
sees only ciphertext.

## Later: per-item logs

Upkeep that moves no money cannot be a `ledger.entry`, which must
balance, and a zero-amount entry would be a hack. When this is built
(0061), each item may get its own log topic for dated, non-monetary
records like odometer readings, DIY work, warranty claims, and
vaccinations. Open points for then:

- Topic IDs must be lowercase, so a per-item topic name is a label
  encoded as lowercase base32, not a raw `item_` ID. The number of log
  topics reveals roughly how many items have logs.
- Log topics are not per-year segments, so they fall outside per-year
  sharing, like `recon` and `budget`.
- Mileage-based schedules ("every 5,000 miles") would read odometer
  readings from the log. They are out of scope until then.
