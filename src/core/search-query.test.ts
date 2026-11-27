import { describe, expect, it } from 'vitest';
import { commodity } from './amount.js';
import { chartOf } from './chart.js';
import type { PayeeId } from './ids.js';
import { decodeAccountsDoc, decodePayeesDoc } from './messages.js';
import { foldText, matches, parseQuery, resolveTerms, totals, type SearchTerm, type SearchTxn } from './search-query.js';
import { A, acct, chart } from './testing.js';

const USD = commodity('USD');
const d = (amount: bigint, exp = 2) => ({ amount, exp });
const usd = (amount: bigint, exp = 2) => ({ amount, exp, cur: USD });
const payee = (name: string) => `payee_${name.padEnd(20, 'x').slice(0, 20)}` as PayeeId;

describe('foldText', () => {
  it('ignores case, accents, compatibility forms, and runs of whitespace', () => {
    expect(foldText('  CAFÉ  Crème ')).toBe('cafe creme');
    expect(foldText('ﬁle')).toBe('file');
    expect(foldText('Café')).toBe(foldText('café'));
  });
});

describe('parseQuery', () => {
  it('reads bare words, and numbers as amounts too', () => {
    expect(parseQuery('Coffee 42.17')).toEqual([
      { kind: 'text', text: 'coffee' },
      { kind: 'text', text: '42.17', amount: d(4217n) },
    ]);
    expect(parseQuery('-42.17 $1,000')).toEqual([
      { kind: 'text', text: '-42.17', amount: d(4217n) },
      { kind: 'text', text: '$1,000', amount: d(1000n, 0) },
    ]);
  });

  it('reads quoted phrases, without the number reading', () => {
    expect(parseQuery('"blue  bottle" "42"')).toEqual([
      { kind: 'text', text: 'blue bottle' },
      { kind: 'text', text: '42' },
    ]);
    expect(parseQuery('"unclosed phrase')).toEqual([{ kind: 'text', text: 'unclosed phrase' }]);
  });

  it('reads keywords, with or without a space, quoted, and in any case', () => {
    const want: SearchTerm[] = [{ kind: 'from', text: 'checking' }, { kind: 'to', text: 'blue card' }];
    expect(parseQuery('from:checking to:"Blue Card"')).toEqual(want);
    expect(parseQuery('From: checking TO: "blue card"')).toEqual(want);
    expect(parseQuery('account:visa payee:blue memo:Refund')).toEqual([
      { kind: 'account', text: 'visa' },
      { kind: 'payee', text: 'blue' },
      { kind: 'memo', text: 'refund' },
    ]);
  });

  it('reads comparisons, with or without a space', () => {
    expect(parseQuery('< 300')).toEqual([{ kind: 'amount', max: { value: d(300n, 0), inclusive: false } }]);
    expect(parseQuery('<=300')).toEqual([{ kind: 'amount', max: { value: d(300n, 0), inclusive: true } }]);
    expect(parseQuery('>50')).toEqual([{ kind: 'amount', min: { value: d(50n, 0), inclusive: false } }]);
    expect(parseQuery('>= 50')).toEqual([{ kind: 'amount', min: { value: d(50n, 0), inclusive: true } }]);
    expect(parseQuery('= 42.17')).toEqual([
      { kind: 'amount', min: { value: d(4217n), inclusive: true }, max: { value: d(4217n), inclusive: true } },
    ]);
  });

  it('reads ranges, open at either end', () => {
    const inc = (amount: bigint, exp = 0) => ({ value: d(amount, exp), inclusive: true });
    expect(parseQuery('50..300')).toEqual([{ kind: 'amount', min: inc(50n), max: inc(300n) }]);
    expect(parseQuery('1.5..2.25')).toEqual([{ kind: 'amount', min: inc(15n, 1), max: inc(225n, 2) }]);
    expect(parseQuery('50..')).toEqual([{ kind: 'amount', min: inc(50n) }]);
    expect(parseQuery('..300')).toEqual([{ kind: 'amount', max: inc(300n) }]);
    expect(parseQuery('a..b')).toEqual([{ kind: 'text', text: 'a..b' }]);
  });

  it('reads dates as inclusive bounds', () => {
    expect(parseQuery('date:2024')).toEqual([{ kind: 'date', min: '2024-01-01', max: '2024-12-31' }]);
    expect(parseQuery('date:2024-02')).toEqual([{ kind: 'date', min: '2024-02-01', max: '2024-02-29' }]);
    expect(parseQuery('date: 2025-03-14')).toEqual([{ kind: 'date', min: '2025-03-14', max: '2025-03-14' }]);
    expect(parseQuery('after:2025-01-15')).toEqual([{ kind: 'date', min: '2025-01-16' }]);
    expect(parseQuery('after:2025-02')).toEqual([{ kind: 'date', min: '2025-03-01' }]);
    expect(parseQuery('after:2025-12-31')).toEqual([{ kind: 'date', min: '2026-01-01' }]);
    expect(parseQuery('before:2025-03')).toEqual([{ kind: 'date', max: '2025-02-28' }]);
    expect(parseQuery('before:2025')).toEqual([{ kind: 'date', max: '2024-12-31' }]);
  });

  it('falls back to bare words for malformed input', () => {
    expect(parseQuery('< abc')).toEqual([{ kind: 'text', text: 'abc' }]);
    expect(parseQuery('date:2025-13')).toEqual([{ kind: 'text', text: 'date:2025-13' }]);
    expect(parseQuery('before:2025-02-30')).toEqual([{ kind: 'text', text: 'before:2025-02-30' }]);
    expect(parseQuery('re:lunch Note: x')).toEqual([
      { kind: 'text', text: 're:lunch' },
      { kind: 'text', text: 'note:' },
      { kind: 'text', text: 'x' },
    ]);
  });

  it('skips a keyword or operator still being typed', () => {
    expect(parseQuery('coffee from:')).toEqual([{ kind: 'text', text: 'coffee' }]);
    expect(parseQuery('coffee <')).toEqual([{ kind: 'text', text: 'coffee' }]);
    expect(parseQuery('< to:visa')).toEqual([{ kind: 'to', text: 'visa' }]);
    expect(parseQuery('   ')).toEqual([]);
  });
});

describe('resolveTerms', () => {
  const food = acct('food');
  const groceries = acct('foodGroceries');
  const nested = chartOf(decodeAccountsDoc({
    v: 1,
    rev: 1,
    accounts: {
      [A.checking]: { name: 'Checking', type: 'asset', cur: 'USD', parent: null },
      [food]: { name: 'Food', type: 'expense', cur: 'USD', parent: null },
      [groceries]: { name: 'Épicerie', type: 'expense', cur: 'USD', parent: food },
    },
  }, ''));
  const payees = decodePayeesDoc({
    v: 1,
    rev: 1,
    payees: {
      [payee('bb')]: { name: 'Blue Bottle' },
      [payee('old')]: { name: 'SQ BLUE BOTL', merged_into: payee('bb') },
      [payee('market')]: { name: 'Market' },
    },
  }, '');

  it('matches accounts by full path, ignoring accents', () => {
    const [byParent, byChild, byPath, byShown] = resolveTerms(
      parseQuery('to:food epicerie account:food:epi "Food › Épi"'), nested, payees,
    );
    expect(byParent.accounts).toEqual(new Set([food, groceries]));
    expect(byChild.accounts).toEqual(new Set([groceries]));
    expect(byPath.accounts).toEqual(new Set([groceries]));
    expect(byShown.accounts).toEqual(new Set([groceries]));
  });

  it('matches payees by the name they show, following merges', () => {
    const [blue, mkt] = resolveTerms(parseQuery('payee:blue market'), nested, payees);
    expect(blue.payees).toEqual(new Set([payee('bb'), payee('old')]));
    expect(mkt.payees).toEqual(new Set([payee('market')]));
    expect(mkt.accounts).toEqual(new Set());
  });
});

describe('matches', () => {
  const run = (q: string, txn: SearchTxn, scope?: Parameters<typeof matches>[3]) => {
    const terms = parseQuery(q);
    return matches(terms, resolveTerms(terms, chart, undefined), txn, scope);
  };
  // 84.23 from checking, split between groceries and dining.
  const shop: SearchTxn = {
    date: '2026-09-14',
    memo: 'Café run',
    postings: [
      { account: A.checking, amount: usd(-8423n) },
      { account: A.groceries, amount: usd(6112n) },
      { account: A.dining, amount: usd(2311n) },
    ],
  };
  const transfer: SearchTxn = {
    date: '2026-09-15',
    postings: [{ account: A.checking, amount: usd(-50000n) }, { account: A.visa, amount: usd(50000n) }],
  };

  it('matches bare words against memo and account names', () => {
    expect(run('cafe', shop)).toBe(true);
    expect(run('groceries', shop)).toBe(true);
    expect(run('rent', shop)).toBe(false);
    expect(run('cafe groceries', shop)).toBe(true);
    expect(run('cafe rent', shop)).toBe(false);
  });

  it('matches a bare number against the total or any posting, exactly', () => {
    expect(run('84.23', shop)).toBe(true);
    expect(run('61.12', shop)).toBe(true);
    expect(run('61.120', shop)).toBe(true);
    expect(run('61.13', shop)).toBe(false);
    expect(run('84.2300000001', shop)).toBe(false);
  });

  it('picks the side for from: and to: by sign', () => {
    expect(run('from:checking to:visa', transfer)).toBe(true);
    expect(run('to:checking', transfer)).toBe(false);
    expect(run('from:visa', transfer)).toBe(false);
    expect(run('account:checking account:visa', transfer)).toBe(true);
  });

  it('compares amounts against the totals unless accounts pick postings', () => {
    expect(run('> 80', shop)).toBe(true); // total 84.23
    expect(run('< 30', shop)).toBe(false); // though dining is 23.11
    expect(run('to:dining < 30', shop)).toBe(true);
    expect(run('to:groceries < 30', shop)).toBe(false);
    expect(run('from:checking 84..85', shop)).toBe(true);
    expect(run('< 30', shop, A.dining)).toBe(true);
    expect(run('= 84.23', shop, A.dining)).toBe(false);
  });

  it('honours exclusive and inclusive bounds exactly', () => {
    expect(run('< 84.23', shop)).toBe(false);
    expect(run('<= 84.23', shop)).toBe(true);
    expect(run('>= 84.230', shop)).toBe(true);
    expect(run('> 84.229999999999999999', shop)).toBe(true);
  });

  it('matches dates', () => {
    expect(run('date:2026-09', shop)).toBe(true);
    expect(run('after:2026-09-14', shop)).toBe(false);
    expect(run('before:2026-09-15', shop)).toBe(true);
  });

  it('needs a posting to the scope account', () => {
    expect(run('cafe', shop, A.visa)).toBe(false);
    expect(run('', shop, A.checking)).toBe(true);
  });

  it('totals the positive postings per commodity', () => {
    expect(totals(shop.postings)).toEqual([usd(8423n)]);
    expect(totals([{ account: A.vti, amount: { amount: 3n, exp: 0, cur: commodity('VTI') } }, ...transfer.postings]))
      .toEqual([{ amount: 3n, exp: 0, cur: commodity('VTI') }, usd(50000n)]);
  });
});
