/**
 * Register search (0058): the query syntax, resolving names to IDs, and deciding exactly
 * whether a transaction matches. The projection narrows the candidates in SQL and then
 * asks `matches` here, so everything that must be exact (amounts, signs, the text fold)
 * is decided in one place. The syntax is in issues/0058-register-search.md.
 *
 * A query is a list of terms, and a transaction must match every one. Parsing never
 * fails: anything that doesn't parse as a keyword, operator, or range is a bare word.
 */

import { add, cmpDecimal, parseDecimal, type Amount, type Decimal } from './amount.js';
import { accountPath, type Chart } from './chart.js';
import { ParseError } from './errors.js';
import { isIsoDate, type AccountId, type PayeeId } from './ids.js';
import type { PayeesDoc } from './messages.js';
import { payeeName } from './payees.js';

/** Keywords whose value is matched against names or text. */
export type NameField = 'from' | 'to' | 'account' | 'payee' | 'memo';

export interface Bound {
  readonly value: Decimal;
  readonly inclusive: boolean;
}

export type SearchTerm =
  /** A bare word or quoted phrase, folded. `amount` is set when it also reads as a number. */
  | { readonly kind: 'text'; readonly text: string; readonly amount?: Decimal }
  /** `from:`, `to:`, `account:`, `payee:`, or `memo:`, with the value folded. */
  | { readonly kind: NameField; readonly text: string }
  /** An absolute amount between the bounds. A missing bound is open. */
  | { readonly kind: 'amount'; readonly min?: Bound; readonly max?: Bound }
  /** A date between the bounds, inclusive, as ISO strings. */
  | { readonly kind: 'date'; readonly min?: string; readonly max?: string };

// --- Folding --------------------------------------------------------------------------

const COMBINING = /\p{M}/gu;
const WS = /\s+/gu;

/**
 * Text as search compares it: compatibility forms decomposed, accents dropped, lowercase,
 * and each run of whitespace one space. The projection registers the same function in
 * SQLite, so SQL and JS agree. Not pinned: nothing is stored folded.
 */
export function foldText(s: string): string {
  return s.normalize('NFKD').replace(COMBINING, '').toLowerCase().replace(WS, ' ').trim();
}

// --- Parsing --------------------------------------------------------------------------

const NAME_KEYS: readonly NameField[] = ['from', 'to', 'account', 'payee', 'memo'];
const DATE_KEYS = ['date', 'after', 'before'] as const;
type DateKey = (typeof DATE_KEYS)[number];
type Key = NameField | DateKey;
const KEYS: readonly string[] = [...NAME_KEYS, ...DATE_KEYS];

const OPS = ['<=', '>=', '<', '>', '='] as const;
type Op = (typeof OPS)[number];

type Token =
  | { readonly kind: 'key'; readonly key: Key; readonly raw: string }
  | { readonly kind: 'op'; readonly op: Op }
  | { readonly kind: 'word'; readonly text: string; readonly quoted: boolean };

const isSpace = (ch: string) => /\s/u.test(ch);

/**
 * Splits the query into keywords (`from:`), operators (`<`), and words. A keyword or an
 * operator is split off the front of a word, so its value may follow with or without a
 * space. A double quote starts a phrase that runs to the next quote or the end.
 */
function tokenize(q: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < q.length) {
    if (isSpace(q[i])) {
      i++;
      continue;
    }
    if (q[i] === '"') {
      const end = q.indexOf('"', i + 1);
      const stop = end === -1 ? q.length : end;
      out.push({ kind: 'word', text: q.slice(i + 1, stop), quoted: true });
      i = stop + 1;
      continue;
    }
    const op = OPS.find((o) => q.startsWith(o, i));
    if (op) {
      out.push({ kind: 'op', op });
      i += op.length;
      continue;
    }
    let j = i;
    while (j < q.length && !isSpace(q[j]) && q[j] !== '"') j++;
    const word = q.slice(i, j);
    const colon = word.indexOf(':');
    const key = colon > 0 ? word.slice(0, colon).toLowerCase() : '';
    if (KEYS.includes(key)) {
      out.push({ kind: 'key', key: key as Key, raw: word.slice(0, colon + 1) });
      i += colon + 1;
      continue;
    }
    out.push({ kind: 'word', text: word, quoted: false });
    i = j;
  }
  return out;
}

/** The number a word reads as, by absolute value, or undefined. */
function numberOf(text: string): Decimal | undefined {
  try {
    const d = parseDecimal(text, { decimal: '.', minExp: 0 });
    return { amount: d.amount < 0n ? -d.amount : d.amount, exp: d.exp };
  } catch (err) {
    if (err instanceof ParseError) return undefined;
    throw err;
  }
}

const RANGE_RE = /^([^.]*(?:\.[^.]+)?)\.\.(.*)$/;

/** `50..300`, `50..`, or `..300`, inclusive. */
function rangeOf(text: string): SearchTerm | undefined {
  const m = RANGE_RE.exec(text);
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  const lo = m[1] === '' ? undefined : numberOf(m[1]);
  const hi = m[2] === '' ? undefined : numberOf(m[2]);
  if ((m[1] !== '' && !lo) || (m[2] !== '' && !hi)) return undefined;
  return {
    kind: 'amount',
    ...(lo && { min: { value: lo, inclusive: true } }),
    ...(hi && { max: { value: hi, inclusive: true } }),
  };
}

function amountTerm(op: Op, value: Decimal): SearchTerm {
  switch (op) {
    case '<': return { kind: 'amount', max: { value, inclusive: false } };
    case '<=': return { kind: 'amount', max: { value, inclusive: true } };
    case '>': return { kind: 'amount', min: { value, inclusive: false } };
    case '>=': return { kind: 'amount', min: { value, inclusive: true } };
    case '=': return { kind: 'amount', min: { value, inclusive: true }, max: { value, inclusive: true } };
  }
}

const pad2 = (n: number) => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number) => `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
const PERIOD_RE = /^([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?$/;

/** The first and last day of a year, month, or day, or undefined if it isn't one. */
function periodOf(text: string): { first: string; last: string } | undefined {
  const m = PERIOD_RE.exec(text);
  if (!m) return undefined;
  const y = Number(m[1]);
  if (m[2] === undefined) return { first: iso(y, 1, 1), last: iso(y, 12, 31) };
  const mo = Number(m[2]);
  if (m[3] === undefined) {
    if (mo < 1 || mo > 12) return undefined;
    let last = 31;
    while (!isIsoDate(iso(y, mo, last))) last--;
    return { first: iso(y, mo, 1), last: iso(y, mo, last) };
  }
  const day = iso(y, mo, Number(m[3]));
  return isIsoDate(day) ? { first: day, last: day } : undefined;
}

/** The day after `d`. Past 9999-12-31 it is a string later than every date. */
function dayAfter(d: string): string {
  const [y, m, day] = d.split('-').map(Number);
  if (isIsoDate(iso(y, m, day + 1))) return iso(y, m, day + 1);
  if (m < 12) return iso(y, m + 1, 1);
  return y < 9999 ? iso(y + 1, 1, 1) : '9999-99-99';
}

/** The day before `d`. Before 0000-01-01 it is a string earlier than every date. */
function dayBefore(d: string): string {
  const [y, m, day] = d.split('-').map(Number);
  if (day > 1) return iso(y, m, day - 1);
  if (m > 1) {
    let last = 31;
    while (!isIsoDate(iso(y, m - 1, last))) last--;
    return iso(y, m - 1, last);
  }
  return y > 0 ? iso(y - 1, 12, 31) : '';
}

function dateTerm(key: DateKey, text: string): SearchTerm | undefined {
  const p = periodOf(text);
  if (!p) return undefined;
  switch (key) {
    case 'date': return { kind: 'date', min: p.first, max: p.last };
    case 'after': return { kind: 'date', min: dayAfter(p.last) };
    case 'before': return { kind: 'date', max: dayBefore(p.first) };
  }
}

function textTerm(raw: string, quoted: boolean): SearchTerm | undefined {
  const text = foldText(raw);
  if (text === '') return undefined;
  const amount = quoted ? undefined : numberOf(raw);
  return { kind: 'text', text, ...(amount && { amount }) };
}

/** Parses a query. Never throws; see the module comment. */
export function parseQuery(q: string): SearchTerm[] {
  const tokens = tokenize(q);
  const terms: SearchTerm[] = [];
  const push = (t: SearchTerm | undefined) => {
    if (t) terms.push(t);
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const next = tokens[i + 1];
    const value = next?.kind === 'word' ? next : undefined;
    if (t.kind === 'word') {
      push((!t.quoted && rangeOf(t.text)) || textTerm(t.text, t.quoted));
      continue;
    }
    // A keyword or operator with nothing after it is still being typed: skip it.
    if (!value) continue;
    i++;
    if (t.kind === 'op') {
      const n = value.quoted ? undefined : numberOf(value.text);
      push(n ? amountTerm(t.op, n) : textTerm(value.text, value.quoted));
    } else if ((NAME_KEYS as readonly string[]).includes(t.key)) {
      const text = foldText(value.text);
      if (text !== '') terms.push({ kind: t.key as NameField, text });
    } else {
      push(dateTerm(t.key as DateKey, value.text) ?? textTerm(t.raw + value.text, false));
    }
  }
  return terms;
}

// --- Resolving names ------------------------------------------------------------------

/** The payees and accounts a term's text names. Empty for terms that name neither. */
export interface Resolved {
  readonly payees: ReadonlySet<PayeeId>;
  readonly accounts: ReadonlySet<AccountId>;
}

const NONE: Resolved = { payees: new Set(), accounts: new Set() };

/**
 * For each term, the payees and accounts whose names contain its text. An account's name
 * is its full path joined with `:`, so `food` finds `Expenses:Food:Groceries`; ` › `,
 * as the app shows paths, works in the query too. A payee is found by the name it shows,
 * so a payee merged away matches by the name it was merged into.
 */
export function resolveTerms(terms: readonly SearchTerm[], chart: Chart, payees: PayeesDoc | undefined): Resolved[] {
  const accountNames = [...chart.keys()].map((id) => [id, foldText(accountPath(chart, id).join(':'))] as const);
  const payeeNames = (Object.keys(payees?.payees ?? {}) as PayeeId[]).map((id) => [id, foldText(payeeName(payees, id))] as const);
  const accountsMatching = (text: string) => {
    const needle = text.replace(/ ?› ?/gu, ':');
    return new Set(accountNames.filter(([, name]) => name.includes(needle)).map(([id]) => id));
  };
  const payeesMatching = (text: string) => new Set(payeeNames.filter(([, name]) => name.includes(text)).map(([id]) => id));
  return terms.map((t) => {
    switch (t.kind) {
      case 'text': return { payees: payeesMatching(t.text), accounts: accountsMatching(t.text) };
      case 'from':
      case 'to':
      case 'account': return { payees: new Set(), accounts: accountsMatching(t.text) };
      case 'payee': return { payees: payeesMatching(t.text), accounts: new Set() };
      default: return NONE;
    }
  });
}

// --- Matching -------------------------------------------------------------------------

export interface SearchPosting {
  readonly account: AccountId;
  readonly amount: Amount;
}

/** A transaction as search sees it: its effective fields, after edits. */
export interface SearchTxn {
  readonly date: string;
  readonly payee?: PayeeId;
  readonly memo?: string;
  readonly postings: readonly SearchPosting[];
}

const abs = (d: Decimal): Decimal => (d.amount < 0n ? { ...d, amount: -d.amount } : d);

/** Whether `d`, by absolute value, is within an amount term's bounds. */
export function inRange(d: Decimal, t: { readonly min?: Bound; readonly max?: Bound }): boolean {
  const a = abs(d);
  if (t.min) {
    const c = cmpDecimal(a, t.min.value);
    if (c < 0 || (c === 0 && !t.min.inclusive)) return false;
  }
  if (t.max) {
    const c = cmpDecimal(a, t.max.value);
    if (c > 0 || (c === 0 && !t.max.inclusive)) return false;
  }
  return true;
}

/** The sum of a transaction's positive postings, per commodity: how much it moved. */
export function totals(postings: readonly SearchPosting[]): Amount[] {
  const out = new Map<string, Amount>();
  for (const { amount } of postings) {
    if (amount.amount <= 0n) continue;
    const prev = out.get(amount.cur);
    out.set(amount.cur, prev ? add(prev, amount) : amount);
  }
  return [...out.values()];
}

const sideOk = (kind: 'from' | 'to' | 'account', p: SearchPosting) =>
  kind === 'account' || (kind === 'from' ? p.amount.amount < 0n : p.amount.amount > 0n);

/**
 * Whether `txn` matches every term. `resolved` is `resolveTerms` of the same terms, and
 * `scope` limits the search to one account's postings.
 *
 * An amount term compares against the postings that `from:`, `to:`, `account:`, or the
 * scope pick out, if any do; otherwise against the transaction's totals. A bare number
 * matches the totals or any single posting. Every comparison is by absolute value, in
 * each posting's own commodity.
 */
export function matches(
  terms: readonly SearchTerm[],
  resolved: readonly Resolved[],
  txn: SearchTxn,
  scope?: AccountId,
): boolean {
  const { postings } = txn;
  if (scope !== undefined && !postings.some((p) => p.account === scope)) return false;

  const picks: ((p: SearchPosting) => boolean)[] = [];
  if (scope !== undefined) picks.push((p) => p.account === scope);
  terms.forEach((t, i) => {
    const kind = t.kind;
    if (kind === 'from' || kind === 'to' || kind === 'account') {
      picks.push((p) => resolved[i].accounts.has(p.account) && sideOk(kind, p));
    }
  });
  const compared = picks.length > 0 ? postings.filter((p) => picks.some((f) => f(p))).map((p) => p.amount) : totals(postings);

  const memo = foldText(txn.memo ?? '');
  return terms.every((t, i) => {
    const r = resolved[i];
    switch (t.kind) {
      case 'text': {
        if (memo.includes(t.text)) return true;
        if (txn.payee !== undefined && r.payees.has(txn.payee)) return true;
        if (postings.some((p) => r.accounts.has(p.account))) return true;
        const n = t.amount;
        if (!n) return false;
        const exactly = { min: { value: n, inclusive: true }, max: { value: n, inclusive: true } };
        return totals(postings).some((a) => inRange(a, exactly)) || postings.some((p) => inRange(p.amount, exactly));
      }
      case 'from':
      case 'to':
      case 'account': {
        const kind = t.kind;
        return postings.some((p) => r.accounts.has(p.account) && sideOk(kind, p));
      }
      case 'payee':
        return txn.payee !== undefined && r.payees.has(txn.payee);
      case 'memo':
        return memo.includes(t.text);
      case 'amount':
        return compared.some((a) => inRange(a, t));
      case 'date':
        return (t.min === undefined || txn.date >= t.min) && (t.max === undefined || txn.date <= t.max);
    }
  });
}
