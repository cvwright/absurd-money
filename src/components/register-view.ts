/**
 * Register View
 *
 * One account's register: every split posted to it, sorted by entry date and then by
 * chain position, with the running balance. Each line shows the effective payee, memo,
 * and other accounts, after edits. Amounts and balances are signed the way the chart
 * shows the account's type. The lines come from the projection's `register` query, and
 * are queried again whenever the projection changes.
 *
 * Picking another account fires `account-selected`, so the app keeps the choice across
 * pages.
 *
 * An entry and its reversal on the same date show as one line with their net, and a
 * replacement entry is marked as the corrected line (see `Projection.register`). "Show
 * reversals" lists every line as posted instead. Any entry not yet reversed can be
 * reversed from here: the dialog shows the inverse splits, with the effective accounts,
 * and posts a `ledger.reversal` dated per the routing rule unless the user changes it
 * (0014). "Reverse and re-enter", or "Re-enter" on a reversed entry with no replacement
 * yet, fires `re-enter` for the app to open the entry form as its replacement (0042).
 * "Edit" opens the edit dialog for an entry's memo, payee, receipts, and categories (0015).
 * A line cleared by a statement reconciliation is marked, and reversing one warns that
 * the reversal changes a reconciled balance (0018).
 *
 * The search field finds transactions across the whole ledger, or in this account only,
 * by memo, payee, account, amount, and date (0058; the syntax is `parseQuery`). While it
 * has a query, its results replace the register. "Show" opens a result in a register,
 * this account's if it is one of the result's, and marks the line.
 */

import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { add, type Amount } from '@/core/amount.js';
import { accountLabel, accountPath, chartOf, isNominal, type Chart } from '@/core/chart.js';
import type { EditTarget } from '@/core/edit.js';
import { isIsoDate, yearOf, type AccountId, type MsgId } from '@/core/ids.js';
import { ACCOUNT_TYPES, type AccountsDoc, type AccountType, type PayeesDoc } from '@/core/messages.js';
import { payeeName } from '@/core/payees.js';
import { defaultReversalDate, inverseSplits, reversalOf } from '@/core/reversal.js';
import { parseQuery, totals } from '@/core/search-query.js';
import type { ProjectionClient } from '@/projection/client.js';
import type { RegisterLine, SearchHit, SearchResult } from '@/projection/projection.js';
import type { LedgerSpace } from '@/services/ledger-space.js';
import { today } from './dates.js';
import type { EditDialog } from './edit-dialog.js';
import './edit-dialog.js';
import type { ReEnter } from './entry-view.js';
import { comparePaths, errorMessage, formatAmount, shownAs } from './forms.js';

const TYPE_LABELS: Record<AccountType, string> = {
  asset: 'Assets',
  liability: 'Liabilities',
  equity: 'Equity',
  income: 'Income',
  expense: 'Expenses',
};

const KIND_TAGS: Record<RegisterLine['kind'], string> = {
  entry: '',
  reversal: 'Reversal',
  lotadjust: 'Lot adjustment',
};

/** Every account, by type, sorted by path, closed ones included. */
function optionsOf(chart: Chart): [AccountType, { id: AccountId; label: string }[]][] {
  return ACCOUNT_TYPES.map((type) => [
    type,
    [...chart]
      .filter(([, a]) => a.type === type)
      .map(([id]) => ({ id, path: accountPath(chart, id) }))
      .sort((x, y) => comparePaths(x.path, y.path))
      .map(({ id, path }) => ({ id, label: path.join(' › ') })),
  ]);
}

/** How long typing pauses before the search runs. */
const SEARCH_DELAY_MS = 150;

const SEARCH_HINT = 'Search memo, payee, and accounts. Narrow with from:, to:, account:, payee:, memo:, '
  + 'date:2025-03, after:, before:, < 300, > 50, or 50..300.';

/** Amounts with their commodity, for lists that may mix them. */
const withCur = (xs: readonly Amount[]) => xs.map((a) => `${formatAmount(a)} ${a.cur}`).join(', ');

/** The accounts a transaction takes money out of and puts it into, each once. */
function sides(h: SearchHit): { from: AccountId[]; to: AccountId[] } {
  const from: AccountId[] = [];
  const to: AccountId[] = [];
  for (const p of h.postings) {
    const list = p.amount.amount < 0n ? from : to;
    if (!list.includes(p.account)) list.push(p.account);
  }
  return { from, to };
}

/** The reversal being drafted in the dialog. */
interface Draft {
  target: EditTarget;
  date: string;
  memo: string;
  /** The entry's own memo and payee name, for re-entering it. */
  entryMemo?: string;
  entryPayee?: string;
  /** A statement reconciliation clears the entry on this account. */
  reconciled: boolean;
}

@customElement('register-view')
export class RegisterView extends LitElement {
  static styles = css`
    :host {
      display: block;
    }

    h2 {
      margin: 0;
    }

    select {
      font: inherit;
      padding: var(--spacing-xs) var(--spacing-sm);
      background-color: var(--color-bg-highlight);
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      color: var(--color-text-primary);
      outline: none;
      max-width: 100%;
    }

    select:focus {
      border-color: var(--color-accent);
    }

    .search {
      font: inherit;
      padding: var(--spacing-xs) var(--spacing-sm);
      background-color: var(--color-bg-highlight);
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      color: var(--color-text-primary);
      outline: none;
      flex: 1 1 16em;
      min-width: 0;
    }

    .search:focus {
      border-color: var(--color-accent);
    }

    .more {
      color: var(--color-text-subdued);
      font-size: var(--font-size-sm);
      padding: var(--spacing-sm);
    }

    tr.focused td {
      background-color: var(--color-bg-highlight);
    }

    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: var(--spacing-md);
      margin-bottom: var(--spacing-md);
    }

    .error {
      color: var(--color-error);
      margin-bottom: var(--spacing-md);
    }

    .empty {
      color: var(--color-text-subdued);
      font-size: var(--font-size-sm);
      padding: var(--spacing-xs) var(--spacing-sm);
    }

    .scroll {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-sm);
    }

    th {
      text-align: left;
      font-weight: 600;
      color: var(--color-text-secondary);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      font-size: var(--font-size-xs);
      padding: var(--spacing-xs) var(--spacing-sm);
      border-bottom: 1px solid var(--color-bg-highlight);
    }

    td {
      padding: var(--spacing-xs) var(--spacing-sm);
      vertical-align: top;
    }

    tbody tr:hover {
      background-color: var(--color-bg-secondary);
    }

    .date,
    .num {
      font-family: var(--font-family-mono);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    th.num,
    td.num {
      text-align: right;
    }

    .desc {
      min-width: 10em;
    }

    .memo,
    .tag {
      color: var(--color-text-subdued);
    }

    .tag {
      font-size: var(--font-size-xs);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      margin-left: var(--spacing-xs);
    }

    .reversed .num.amount {
      text-decoration: line-through;
      color: var(--color-text-subdued);
    }

    .collapsed td {
      color: var(--color-text-subdued);
    }

    button {
      font: inherit;
      border: none;
      cursor: pointer;
      background: none;
      color: inherit;
    }

    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--spacing-md);
    }

    .controls label {
      display: flex;
      align-items: center;
      gap: var(--spacing-xs);
      font-size: var(--font-size-sm);
      color: var(--color-text-secondary);
    }

    .actions {
      white-space: nowrap;
    }

    .action {
      color: var(--color-text-subdued);
      font-size: var(--font-size-xs);
      visibility: hidden;
    }

    tbody tr:hover .action,
    .action:focus {
      visibility: visible;
    }

    .action:hover {
      color: var(--color-accent);
    }

    @media (hover: none) {
      .action {
        visibility: visible;
      }
    }

    dialog {
      background-color: var(--color-bg-elevated);
      color: var(--color-text-primary);
      border: none;
      border-radius: var(--radius-lg);
      padding: var(--spacing-lg);
      width: min(520px, calc(100vw - 2 * var(--spacing-md)));
    }

    dialog::backdrop {
      background: rgb(0 0 0 / 50%);
    }

    dialog h3 {
      margin: 0 0 var(--spacing-sm);
    }

    dialog p {
      margin: 0 0 var(--spacing-md);
      color: var(--color-text-secondary);
      font-size: var(--font-size-sm);
    }

    dialog .fields {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-md);
      margin-bottom: var(--spacing-md);
    }

    dialog .fields label {
      display: flex;
      align-items: center;
      gap: var(--spacing-sm);
    }

    dialog .fields .memo {
      flex: 1 1 200px;
    }

    dialog .fields .memo input {
      flex: 1;
    }

    dialog input {
      font: inherit;
      padding: var(--spacing-xs) var(--spacing-sm);
      background-color: var(--color-bg-highlight);
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      color: var(--color-text-primary);
      outline: none;
      min-width: 0;
    }

    dialog input:focus {
      border-color: var(--color-accent);
    }

    dialog table {
      margin-bottom: var(--spacing-md);
    }

    .buttons {
      display: flex;
      justify-content: flex-end;
      gap: var(--spacing-md);
    }

    .primary {
      padding: var(--spacing-xs) var(--spacing-lg);
      background-color: var(--color-accent);
      color: #000;
      font-weight: 600;
      border-radius: var(--radius-full);
    }

    .primary:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }

    .others {
      color: var(--color-text-secondary);
    }

    .negative {
      color: var(--color-negative);
    }

    .cleared {
      color: var(--color-positive);
      padding-left: 0;
      padding-right: 0;
    }
  `;

  @property({ attribute: false }) projection!: ProjectionClient;
  @property({ attribute: false }) ledger!: LedgerSpace;
  @property({ attribute: false }) doc!: AccountsDoc;
  @property({ attribute: false }) account: AccountId | null = null;

  @state() private lines: RegisterLine[] | null = null;
  /** The account `lines` are for. */
  private linesFor: AccountId | null = null;
  @state() private query = '';
  /** Search only this account's transactions. */
  @state() private onlyThisAccount = false;
  @state() private results: SearchResult | null = null;
  /** A search result to find and mark in the register once its lines load. */
  @state() private seek: MsgId | null = null;
  /** The line marked after "Show". */
  @state() private focused: MsgId | null = null;
  @state() private payees: PayeesDoc | undefined;
  @state() private error = '';
  /** List every line as posted, without collapsing reversed pairs. */
  @state() private showReversals = false;
  @state() private draft: Draft | null = null;
  @state() private draftError = '';
  @state() private busy = false;
  @query('dialog') private dialog?: HTMLDialogElement;
  @query('edit-dialog') private editDialog?: EditDialog;

  /** Counts queries, so a slow answer for an account no longer shown is dropped. */
  private generation = 0;
  private searchGeneration = 0;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly onChange = () => {
    void this.load();
    if (this.searching) void this.search();
  };

  connectedCallback() {
    super.connectedCallback();
    this.projection.addEventListener('change', this.onChange);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.projection.removeEventListener('change', this.onChange);
    clearTimeout(this.searchTimer);
  }

  willUpdate(changed: Map<PropertyKey, unknown>) {
    if (changed.has('account') || changed.has('projection') || changed.has('showReversals')) {
      this.lines = null;
      void this.load();
    }
    if (changed.has('account') && !this.seek) this.focused = null;
    if ((changed.has('account') && this.onlyThisAccount) || changed.has('onlyThisAccount')) this.scheduleSearch(0);
  }

  updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('draft') && this.draft && !this.dialog?.open) this.dialog?.showModal();
    this.findSought();
  }

  private get searching(): boolean {
    return this.query.trim() !== '';
  }

  /** The account a search is limited to, if any. */
  private get scope(): AccountId | undefined {
    return this.onlyThisAccount && this.account !== null ? this.account : undefined;
  }

  private onSearchInput(e: Event) {
    this.query = (e.target as HTMLInputElement).value;
    this.focused = null;
    this.scheduleSearch(SEARCH_DELAY_MS);
  }

  private scheduleSearch(delay: number) {
    clearTimeout(this.searchTimer);
    if (!this.searching) {
      this.searchGeneration++;
      this.results = null;
      return;
    }
    this.searchTimer = setTimeout(() => void this.search(), delay);
  }

  private async search() {
    const generation = ++this.searchGeneration;
    const scope = this.scope;
    try {
      const [results, payees] = await Promise.all([
        this.projection.call('search', parseQuery(this.query), scope === undefined ? {} : { account: scope }),
        this.projection.call('doc', 'ledger/payees') as Promise<PayeesDoc | undefined>,
      ]);
      if (generation !== this.searchGeneration) return;
      this.results = results;
      this.payees = payees;
      this.error = '';
    } catch (err) {
      if (generation === this.searchGeneration) this.error = errorMessage(err);
    }
  }

  /** Opens a search result in a register, then marks its line once the lines load. */
  private show(h: SearchHit) {
    const chart = chartOf(this.doc);
    const accounts = h.postings.map((p) => p.account);
    const account = this.account !== null && accounts.includes(this.account)
      ? this.account
      : (accounts.find((id) => chart.has(id) && !isNominal(chart.get(id))) ?? accounts[0]);
    if (account === undefined) return;
    clearTimeout(this.searchTimer);
    this.searchGeneration++;
    this.query = '';
    this.results = null;
    this.seek = h.txn;
    if (account !== this.account) {
      this.dispatchEvent(new CustomEvent<AccountId>('account-selected', { detail: account, bubbles: true }));
    }
  }

  /**
   * Scrolls to the line `seek` names. A line hidden by collapsing (a reversed pair that a
   * replacement stands for) turns "Show reversals" on and tries again.
   */
  private findSought() {
    const txn = this.seek;
    if (txn === null || this.searching || this.lines === null || this.linesFor !== this.account) return;
    const row = this.renderRoot.querySelector<HTMLElement>(`tr[data-txn="${CSS.escape(txn)}"]`);
    if (row) {
      this.seek = null;
      this.focused = txn;
      row.scrollIntoView({ block: 'center' });
    } else if (!this.showReversals) {
      this.showReversals = true;
    } else {
      this.seek = null;
    }
  }

  private async load() {
    const generation = ++this.generation;
    const account = this.account;
    if (account === null) return;
    try {
      const [lines, payees] = await Promise.all([
        this.projection.call('register', account, !this.showReversals),
        this.projection.call('doc', 'ledger/payees') as Promise<PayeesDoc | undefined>,
      ]);
      if (generation !== this.generation) return;
      this.lines = lines;
      this.linesFor = account;
      this.payees = payees;
      this.error = '';
    } catch (err) {
      if (generation === this.generation) this.error = errorMessage(err);
    }
  }

  render() {
    const chart = chartOf(this.doc);
    const account = this.account === null ? undefined : chart.get(this.account);
    return html`
      <div class="toolbar">
        <h2>Register</h2>
        <input class="search" type="search" aria-label="Search transactions" .value=${this.query}
          placeholder="Search, e.g. coffee, from:checking, < 300" title=${SEARCH_HINT}
          @input=${this.onSearchInput} />
        <div class="controls">
          ${this.searching && account
            ? html`<label>
                <input type="checkbox" .checked=${this.onlyThisAccount}
                  @change=${(e: Event) => (this.onlyThisAccount = (e.target as HTMLInputElement).checked)} />
                Only this account
              </label>`
            : nothing}
          <label>
            <input type="checkbox" .checked=${this.showReversals}
              @change=${(e: Event) => (this.showReversals = (e.target as HTMLInputElement).checked)} />
            Show reversals
          </label>
          <select aria-label="Account" @change=${this.pick}>
          <option value="" ?selected=${!account} disabled>Choose an account</option>
          ${optionsOf(chart).map(([type, options]) =>
            options.length === 0
              ? nothing
              : html`<optgroup label=${TYPE_LABELS[type]}>
                  ${options.map((o) => html`<option value=${o.id} ?selected=${o.id === this.account}>${o.label}</option>`)}
                </optgroup>`,
          )}
          </select>
        </div>
      </div>

      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
      ${this.searching
        ? this.renderResults(chart)
        : account
          ? this.renderLines(chart, account.type, account.cur)
          : html`<div class="empty">Choose an account to see its register, or search every account.</div>`}
      ${this.renderDialog(chart)}
      <edit-dialog .ledger=${this.ledger} .doc=${this.doc} .payees=${this.payees}></edit-dialog>
    `;
  }

  private renderLines(chart: Chart, type: AccountType, cur: string) {
    if (this.lines === null) return html`<div class="empty">Loading…</div>`;
    if (this.lines.length === 0) return html`<div class="empty">Nothing posted to this account yet.</div>`;
    return html`
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Description</th>
              <th>Account</th>
              <th class="num">Amount</th>
              <th class="num">Balance ${cur}</th>
              <th class="cleared" aria-label="Reconciled"></th>
              <th aria-label="Actions"></th>
            </tr>
          </thead>
          <tbody>
            ${this.lines.map((l) => this.renderLine(l, chart, type))}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderLine(l: RegisterLine, chart: Chart, type: AccountType) {
    const amount = shownAs(type, l.amount);
    const balance = shownAs(type, l.balance);
    const payee = this.payeeOf(l);
    const tag = l.reversedBy ? 'Reversed' : l.replaces ? 'Corrected' : KIND_TAGS[l.kind];
    const others = l.others.map((id) => accountLabel(chart, id) || id);
    const rowClass = [l.collapsed ? 'collapsed' : l.reversedBy ? 'reversed' : '', l.txn === this.focused ? 'focused' : '']
      .filter(Boolean).join(' ');
    const reversible = l.kind === 'entry' && !l.reversedBy;
    const reenterable = l.kind === 'entry' && l.reversedBy && !l.replacedBy;
    return html`
      <tr class=${rowClass} data-txn=${l.txn} title=${l.collapsed ? 'Reversed the same day; the amount is the net' : ''}>
        <td class="date">${l.date}</td>
        <td class="desc">
          ${payee}${payee && l.memo ? html`<br />` : nothing}${l.memo ? html`<span class="memo">${l.memo}</span>` : nothing}
          ${tag ? html`<span class="tag">${tag}</span>` : nothing}
        </td>
        <td class="others" title=${others.join('\n')}>
          ${others.length === 0 ? '—' : others.length === 1 ? others[0] : `Split: ${others.join(', ')}`}
        </td>
        <td class="num amount ${amount.amount < 0n ? 'negative' : ''}">${formatAmount(amount)}</td>
        <td class="num ${balance.amount < 0n ? 'negative' : ''}">${formatAmount(balance)}</td>
        <td class="cleared">${l.reconciled ? html`<span title="Reconciled" aria-label="Reconciled">✓</span>` : nothing}</td>
        <td class="actions">
          ${l.kind === 'entry'
            ? html`<button class="action" type="button" ?disabled=${this.busy}
                @click=${() => this.startEdit(l.txn)}>Edit</button>`
            : nothing}
          ${reversible
            ? html`<button class="action" type="button" ?disabled=${this.busy}
                @click=${() => this.startReversal(l)}>Reverse</button>`
            : reenterable
              ? html`<button class="action" type="button" ?disabled=${this.busy}
                  @click=${() => this.reenter(l)}>Re-enter</button>`
              : nothing}
        </td>
      </tr>
    `;
  }

  private renderResults(chart: Chart) {
    const r = this.results;
    if (r === null) return html`<div class="empty">Searching…</div>`;
    if (r.hits.length === 0) return html`<div class="empty">No transactions match.</div>`;
    return html`
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>Date</th>
              <th>Description</th>
              <th>From → To</th>
              <th class="num">Amount</th>
              <th aria-label="Actions"></th>
            </tr>
          </thead>
          <tbody>
            ${r.hits.map((h) => this.renderHit(h, chart))}
          </tbody>
        </table>
      </div>
      ${r.more ? html`<div class="more">Showing the newest ${r.hits.length} matches. Narrow the search to see older ones.</div>` : nothing}
    `;
  }

  private renderHit(h: SearchHit, chart: Chart) {
    const payee = h.payee ? payeeName(this.payees, h.payee) : '';
    const tag = h.reversedBy ? 'Reversed' : h.replaces ? 'Corrected' : KIND_TAGS[h.kind];
    const label = (id: AccountId) => accountLabel(chart, id) || id;
    const { from, to } = sides(h);
    const scope = this.scope;
    const type = scope === undefined ? undefined : chart.get(scope)?.type;
    let amounts: Amount[];
    if (scope !== undefined && type !== undefined) {
      const mine = new Map<string, Amount>();
      for (const p of h.postings.filter((q) => q.account === scope)) {
        const prev = mine.get(p.amount.cur);
        mine.set(p.amount.cur, prev ? add(prev, p.amount) : p.amount);
      }
      amounts = [...mine.values()].map((a) => shownAs(type, a));
    } else {
      amounts = totals(h.postings);
    }
    return html`
      <tr class=${h.reversedBy ? 'reversed' : ''}>
        <td class="date">${h.date}</td>
        <td class="desc">
          ${payee}${payee && h.memo ? html`<br />` : nothing}${h.memo ? html`<span class="memo">${h.memo}</span>` : nothing}
          ${tag ? html`<span class="tag">${tag}</span>` : nothing}
        </td>
        <td class="others">${from.map(label).join(', ') || '—'} → ${to.map(label).join(', ') || '—'}</td>
        <td class="num amount ${amounts.some((a) => a.amount < 0n) ? 'negative' : ''}">${withCur(amounts)}</td>
        <td class="actions">
          <button class="action" type="button" @click=${() => this.show(h)}>Show</button>
          ${h.kind === 'entry'
            ? html`<button class="action" type="button" ?disabled=${this.busy}
                @click=${() => this.startEdit(h.txn)}>Edit</button>`
            : nothing}
        </td>
      </tr>
    `;
  }

  private renderDialog(chart: Chart) {
    const d = this.draft;
    return html`
      <dialog @close=${() => (this.draft = null)} aria-labelledby="reverse-title">
        ${d
          ? html`
              <h3 id="reverse-title">Reverse this entry</h3>
              <p>
                Posts the opposite of every split, so the entry no longer counts. Both stay in
                the journal.${d.target.locked || !d.target.segmentOpen
                  ? ' The entry is in a closed period, so the reversal is dated today.'
                  : ''}${d.reconciled
                  ? ' The entry is reconciled against a statement, so the reversal changes this account’s reconciled balance unless a later statement clears it too.'
                  : ''}
              </p>
              ${this.draftError ? html`<div class="error" role="alert">${this.draftError}</div>` : nothing}
              <div class="fields">
                <label>
                  Date
                  <input type="date" required .value=${d.date}
                    @input=${(e: Event) => (this.draft = { ...d, date: (e.target as HTMLInputElement).value })} />
                </label>
                <label class="memo">
                  Memo
                  <input .value=${d.memo} placeholder="Optional"
                    @input=${(e: Event) => (this.draft = { ...d, memo: (e.target as HTMLInputElement).value })} />
                </label>
              </div>
              <table>
                <thead>
                  <tr><th>Account</th><th class="num">Debit</th><th class="num">Credit</th></tr>
                </thead>
                <tbody>
                  ${inverseSplits(d.target).map(
                    (s) => html`<tr>
                      <td>${accountLabel(chart, s.account) || s.account}</td>
                      <td class="num">${s.amount > 0n ? formatAmount(s) : ''}</td>
                      <td class="num">${s.amount < 0n ? formatAmount({ ...s, amount: -s.amount }) : ''}</td>
                    </tr>`,
                  )}
                </tbody>
              </table>
              <div class="buttons">
                <button type="button" @click=${() => this.dialog?.close()}>Cancel</button>
                <button type="button" ?disabled=${this.busy} @click=${() => this.postReversal(true)}>
                  Reverse and re-enter
                </button>
                <button class="primary" type="button" ?disabled=${this.busy} @click=${() => this.postReversal(false)}>
                  Post reversal
                </button>
              </div>
            `
          : nothing}
      </dialog>
    `;
  }

  /** The entry `id` as the projection holds it now, with its effective fields. */
  private async target(id: MsgId): Promise<EditTarget> {
    const target = await this.projection.call('editTarget', id);
    if (!target) throw new Error('That entry is no longer in the local books.');
    return target;
  }

  private async startEdit(txn: MsgId) {
    this.error = '';
    try {
      const target = await this.projection.call('editTarget', txn);
      if (!target) throw new Error('That entry is no longer in the local books.');
      this.editDialog?.open(target);
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  private async startReversal(l: RegisterLine) {
    this.error = '';
    try {
      const target = await this.target(l.txn);
      if (target.reversedBy) throw new Error('That entry has already been reversed.');
      this.draftError = '';
      this.draft = {
        target, date: defaultReversalDate(target, today()), memo: '', entryMemo: l.memo, entryPayee: this.payeeOf(l),
        reconciled: l.reconciled !== undefined,
      };
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  private async reenter(l: RegisterLine) {
    this.error = '';
    try {
      const target = await this.target(l.txn);
      if (target.replacedBy) throw new Error('That entry has already been replaced.');
      this.fireReEnter({
        target, receipts: target.receipts,
        ...(l.memo !== undefined && { memo: l.memo }), ...(l.payee && { payee: this.payeeOf(l) }),
      });
    } catch (err) {
      this.error = errorMessage(err);
    }
  }

  /** The name of a line's effective payee, or empty. */
  private payeeOf(l: RegisterLine): string {
    return l.payee ? payeeName(this.payees, l.payee) : '';
  }

  private fireReEnter(detail: ReEnter) {
    this.dispatchEvent(new CustomEvent<ReEnter>('re-enter', { detail, bubbles: true }));
  }

  private async postReversal(thenReEnter: boolean) {
    const d = this.draft;
    if (!d) return;
    if (!isIsoDate(d.date)) {
      this.draftError = 'Enter the date.';
      return;
    }
    this.busy = true;
    this.draftError = '';
    try {
      const reversal = reversalOf(d.target, { date: d.date, memo: d.memo });
      const segmentOpen = await this.projection.call('segmentOpen', yearOf(d.date));
      const id = await this.ledger.postReversal(reversal, d.target, segmentOpen);
      this.dialog?.close();
      if (thenReEnter) {
        this.fireReEnter({
          target: { ...d.target, reversedBy: id },
          receipts: d.target.receipts,
          ...(d.entryMemo !== undefined && { memo: d.entryMemo }),
          ...(d.entryPayee && { payee: d.entryPayee }),
        });
      }
    } catch (err) {
      this.draftError = errorMessage(err);
    } finally {
      this.busy = false;
    }
  }

  private pick(e: Event) {
    const id = (e.target as HTMLSelectElement).value as AccountId;
    this.dispatchEvent(new CustomEvent<AccountId>('account-selected', { detail: id, bubbles: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'register-view': RegisterView;
  }
}
