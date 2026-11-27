/**
 * Receipts: the picker shared by the entry form and the edit dialog, and opening and
 * uploading the files in it.
 *
 * Picked files are encrypted under a fresh key and uploaded only when the form posts. A
 * receipt is opened by downloading it and showing it from a blob URL. Its type is sniffed
 * from its first bytes and limited to PDF and common images, so a receipt can never be
 * shown as HTML or SVG in the app's origin; anything else downloads.
 */

import { css, html, nothing, type TemplateResult } from 'lit';
import type { BlobRef } from '@/core/ids.js';
import type { LedgerSpace } from '@/services/ledger-space.js';

/** A receipt already uploaded, or a file picked and not yet uploaded. */
export type Receipt = { readonly ref: BlobRef } | { readonly file: File };

const RECEIPT_TYPES = 'application/pdf,image/jpeg,image/png,image/gif,image/webp';

/** The type of a receipt from its first bytes: PDF or an image, else a download. */
export function receiptType(b: Uint8Array): string {
  const at = (offset: number, ...xs: number[]) => xs.every((x, i) => b[offset + i] === x);
  if (at(0, 0x25, 0x50, 0x44, 0x46)) return 'application/pdf';
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return 'application/octet-stream';
}

/** Styles for `receiptsField`, for the host component's `static styles`. */
export const receiptStyles = css`
  .receipts {
    margin-bottom: var(--spacing-md);
  }

  .receipts h4 {
    margin: 0 0 var(--spacing-sm);
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }

  .receipts ul {
    list-style: none;
    margin: 0 0 var(--spacing-sm);
    padding: 0;
    font-size: var(--font-size-sm);
  }

  .receipts li {
    display: flex;
    align-items: center;
    gap: var(--spacing-md);
    padding: var(--spacing-xs) 0;
  }

  .receipts li .name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .receipts .action {
    color: var(--color-text-subdued);
    font-size: var(--font-size-xs);
  }

  .receipts .action:hover {
    color: var(--color-accent);
  }
`;

/**
 * The receipts list with Open and Remove on each, and a picker to add files. `onChange`
 * gets the new list; `onOpen` is called from the click, so it can open a tab.
 */
export function receiptsField(
  receipts: readonly Receipt[],
  busy: boolean,
  onChange: (receipts: Receipt[]) => void,
  onOpen: (r: Receipt) => void,
): TemplateResult {
  return html`<div class="receipts">
    <h4>Receipts</h4>
    ${receipts.length > 0
      ? html`<ul>
          ${receipts.map(
            (r, i) => html`<li>
              <span class="name">${'file' in r ? `${r.file.name} (new)` : `Receipt ${i + 1}`}</span>
              <button class="action" type="button" @click=${() => onOpen(r)}>Open</button>
              <button class="action" type="button" ?disabled=${busy}
                @click=${() => onChange(receipts.filter((x) => x !== r))}>Remove</button>
            </li>`,
          )}
        </ul>`
      : nothing}
    <input type="file" accept=${RECEIPT_TYPES} multiple aria-label="Add receipts" ?disabled=${busy}
      @change=${(e: Event) => {
        const input = e.target as HTMLInputElement;
        onChange([...receipts, ...[...(input.files ?? [])].map((file) => ({ file }))]);
        input.value = '';
      }} />
  </div>`;
}

/**
 * Opens a receipt in a new tab. Call it from the click: the tab is opened before the
 * download, while the click still counts as a user gesture, so a popup blocker lets it
 * through. Throws if the receipt can't be read.
 */
export async function openReceipt(ledger: LedgerSpace, r: Receipt): Promise<void> {
  const w = window.open('', '_blank');
  try {
    const bytes = 'file' in r ? new Uint8Array(await r.file.arrayBuffer()) : await ledger.downloadReceipt(r.ref);
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: receiptType(bytes) }));
    if (w) w.location.href = url;
    else window.location.assign(url);
    // The tab has its own reference once it loads.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch (err) {
    w?.close();
    throw err;
  }
}

/**
 * Uploads the picked files, in order, and returns every receipt as a reference. Files
 * already uploaded keep their reference, so a caller that stores the result and retries
 * after a failed post doesn't upload them again.
 */
export async function uploadReceipts(ledger: LedgerSpace, receipts: readonly Receipt[]): Promise<BlobRef[]> {
  const refs: BlobRef[] = [];
  for (const r of receipts) {
    refs.push('file' in r ? await ledger.uploadReceipt(new Uint8Array(await r.file.arrayBuffer())) : r.ref);
  }
  return refs;
}
