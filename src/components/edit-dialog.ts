/**
 * Edit Dialog
 *
 * Changes a posted entry's memo, payee, receipts, and the category of its income and
 * expense splits, and posts the difference as one `ledger.edit` (0015). Amounts, dates,
 * and asset, liability, and equity accounts can't be edited; they need a reversal. A
 * locked or reversed entry keeps its categories, but its memo, payee, and receipts can
 * still change.
 *
 * Receipts picked here are encrypted and uploaded when the edit is saved (receipts.ts).
 *
 * The payee is typed by name, as on the entry form; a new name is added to
 * `ledger/payees` when the edit is saved (0036).
 *
 * The register calls `open` with the entry as the projection holds it.
 */

import { LitElement, html, css, nothing } from 'lit';
import { customElement, property, query, state } from 'lit/decorators.js';
import { accountLabel, accountPath, chartOf, isNominal, type Chart } from '@/core/chart.js';
import { canRecategorize, editOf, type EditTarget } from '@/core/edit.js';
import type { AccountId, PayeeId } from '@/core/ids.js';
import { isPostable } from '@/core/manual.js';
import type { AccountsDoc, PayeesDoc } from '@/core/messages.js';
import { cleanPayeeName, findPayee, payeeName } from '@/core/payees.js';
import type { LedgerSpace } from '@/services/ledger-space.js';
import { comparePaths, errorMessage, formatAmount, payeeField } from './forms.js';
import { openReceipt, receiptStyles, receiptsField, uploadReceipts, type Receipt } from './receipts.js';

/** The open income and expense accounts in `cur`, sorted by path, plus `current`. */
function categoriesOf(chart: Chart, cur: string, current: AccountId): { id: AccountId; label: string }[] {
  return [...chart]
    .filter(([id, a]) => id === current || (isNominal(a) && isPostable(a) && a.cur === cur))
    .map(([id]) => ({ id, path: accountPath(chart, id) }))
    .sort((x, y) => comparePaths(x.path, y.path))
    .map(({ id, path }) => ({ id, label: path.join(' › ') }));
}

@customElement('edit-dialog')
export class EditDialog extends LitElement {
  static styles = [receiptStyles, css`
    dialog {
      background-color: var(--color-bg-elevated);
      color: var(--color-text-primary);
      border: none;
      border-radius: var(--radius-lg);
      padding: var(--spacing-lg);
      width: min(560px, calc(100vw - 2 * var(--spacing-md)));
    }

    dialog::backdrop {
      background: rgb(0 0 0 / 50%);
    }

    h3 {
      margin: 0 0 var(--spacing-sm);
    }

    p {
      margin: 0 0 var(--spacing-md);
      color: var(--color-text-secondary);
      font-size: var(--font-size-sm);
    }

    .hint {
      color: var(--color-text-subdued);
      font-size: var(--font-size-sm);
    }

    .error {
      color: var(--color-error);
      margin-bottom: var(--spacing-md);
    }

    .fields {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-md);
      margin-bottom: var(--spacing-md);
    }

    .fields label {
      display: flex;
      align-items: center;
      gap: var(--spacing-sm);
      flex: 1 1 200px;
    }

    .fields input,
    .fields select {
      flex: 1;
    }

    input,
    select {
      font: inherit;
      padding: var(--spacing-xs) var(--spacing-sm);
      background-color: var(--color-bg-highlight);
      border: 1px solid transparent;
      border-radius: var(--radius-sm);
      color: var(--color-text-primary);
      outline: none;
      min-width: 0;
      max-width: 100%;
    }

    input:focus,
    select:focus {
      border-color: var(--color-accent);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-sm);
      margin-bottom: var(--spacing-md);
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
    }

    .num {
      font-family: var(--font-family-mono);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      text-align: right;
    }

    button {
      font: inherit;
      border: none;
      cursor: pointer;
      background: none;
      color: inherit;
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
  `];

  @property({ attribute: false }) ledger!: LedgerSpace;
  @property({ attribute: false }) doc!: AccountsDoc;
  @property({ attribute: false }) payees: PayeesDoc | undefined;

  @state() private target: EditTarget | null = null;
  @state() private memo = '';
  /** The payee's name as typed, and as it was shown when the dialog opened. */
  @state() private payee = '';
  private shownPayee = '';
  @state() private splits = new Map<number, AccountId>();
  @state() private receipts: Receipt[] = [];
  @state() private error = '';
  @state() private busy = false;
  @query('dialog') private dialog?: HTMLDialogElement;

  /** Shows the dialog for `target`, as the projection holds it now. */
  open(target: EditTarget): void {
    this.target = target;
    this.memo = target.memo ?? '';
    this.payee = this.shownPayee = target.payee ? payeeName(this.payees, target.payee) : '';
    this.splits = new Map(target.accounts.map((a, i) => [i, a]));
    this.receipts = target.receipts.map((ref) => ({ ref }));
    this.error = '';
  }

  updated(changed: Map<PropertyKey, unknown>) {
    if (changed.has('target') && this.target && !this.dialog?.open) this.dialog?.showModal();
  }

  render() {
    const t = this.target;
    return html`
      <dialog @close=${() => (this.target = null)} aria-labelledby="edit-title">
        ${t ? this.renderForm(t, chartOf(this.doc)) : nothing}
      </dialog>
    `;
  }

  private renderForm(t: EditTarget, chart: Chart) {
    const frozen = t.locked || t.reversedBy !== undefined;
    return html`
      <h3 id="edit-title">Edit this entry</h3>
      <p>
        Amounts, the date, and asset, liability, and equity accounts can't be changed here;
        reverse the entry and re-enter it instead.${frozen
          ? t.locked
            ? ' The entry is in a closed period, so its categories are fixed too; post an adjusting entry to move them.'
            : ' The entry has been reversed, so its categories are fixed.'
          : ''}
      </p>
      ${this.error ? html`<div class="error" role="alert">${this.error}</div>` : nothing}
      <div class="fields">
        <label>
          Memo
          <input .value=${this.memo} placeholder="None"
            @input=${(e: Event) => (this.memo = (e.target as HTMLInputElement).value)} />
        </label>
        ${payeeField('edit-payees', this.payees, this.payee, (v) => (this.payee = v))}
      </div>
      <table>
        <thead>
          <tr><th>Account</th><th class="num">Amount</th></tr>
        </thead>
        <tbody>
          ${t.splits.map((s, i) => {
            const current = this.splits.get(i) ?? t.accounts[i];
            return html`<tr>
              <td>
                ${canRecategorize(t, chart, i)
                  ? html`<select aria-label=${`Split ${i + 1} account`} @change=${(e: Event) =>
                      (this.splits = new Map(this.splits).set(i, (e.target as HTMLSelectElement).value as AccountId))}>
                      ${categoriesOf(chart, s.cur, t.accounts[i]).map(
                        (o) => html`<option value=${o.id} ?selected=${o.id === current}>${o.label}</option>`,
                      )}
                    </select>`
                  : accountLabel(chart, t.accounts[i]) || t.accounts[i]}
              </td>
              <td class="num">${formatAmount(s)}</td>
            </tr>`;
          })}
        </tbody>
      </table>
      ${receiptsField(this.receipts, this.busy, (rs) => (this.receipts = rs), (r) => void this.view(r))}
      <div class="buttons">
        <button type="button" @click=${() => this.dialog?.close()}>Cancel</button>
        <button class="primary" type="button" ?disabled=${this.busy} @click=${() => void this.save()}>
          ${this.busy ? 'Saving…' : 'Save'}
        </button>
      </div>
    `;
  }

  private async view(r: Receipt) {
    try {
      await openReceipt(this.ledger, r);
    } catch (err) {
      this.error = `Could not open the receipt: ${errorMessage(err)}`;
    }
  }

  /**
   * The payee for the typed name: `null` for none, else the payee of that name, added if
   * there is none. The payee is added even if posting the edit then fails.
   */
  private async payeeId(): Promise<PayeeId | null> {
    const name = cleanPayeeName(this.payee);
    if (name === '') return null;
    return findPayee(this.payees, name) ?? (await this.ledger.addPayee(name));
  }

  private async save() {
    const t = this.target;
    if (!t) return;
    this.busy = true;
    this.error = '';
    try {
      const receipts = await uploadReceipts(this.ledger, this.receipts);
      // Uploaded files stay on the entry's list if posting fails, so a retry doesn't upload them again.
      this.receipts = receipts.map((ref) => ({ ref }));
      const edit = editOf(t, {
        memo: this.memo,
        ...(this.payee !== this.shownPayee && { payee: await this.payeeId() }),
        receipts,
        splits: this.splits,
      });
      if (edit) await this.ledger.postEdits([edit], new Map([[t.id, t]]));
      this.dialog?.close();
    } catch (err) {
      this.error = errorMessage(err);
    } finally {
      this.busy = false;
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'edit-dialog': EditDialog;
  }
}
