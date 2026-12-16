import { QuickbooksClient } from "../clients/quickbooks-client.js";
import { ToolResponse } from "../types/tool-response.js";
import { formatError } from "../helpers/format-error.js";

export interface UpdatePaymentInput {
  id: string;
  sync_token: string;
  customer_ref?: string;
  total_amt?: number;
  payment_method_ref?: string;
  private_note?: string;
  /**
   * The payment's date, YYYY-MM-DD (gd-qbo-worker DECISIONS 160: an e-transfer dated the day Interac's email says it was
   * received). Refused, with nothing read or sent, when it is not a real date.
   */
  txn_date?: string;
  /** Move the payment to another deposit-to account; refused when it is already in a bank deposit. */
  deposit_to_account?: string;
  /**
   * The reference no. (PaymentRefNum), e.g. an e-transfer's reference (gd-qbo-worker DECISIONS 156: an old-sync payment
   * kept it only in its memo). QuickBooks keeps 21 characters; the schema refuses more.
   */
  payment_ref_num?: string;
  /** The payment's full Line array (a sparse update replaces it whole); guarded against applying more than the total. */
  line?: { amount: number; linked_txn: { txn_id: string; txn_type: string }[] }[];
}

const cents = (v: unknown) => Math.round(Number(v) * 100);
const dollars = (c: number) => `${c < 0 ? '-' : ''}$${(Math.abs(c) / 100).toFixed(2)}`;

const LINKABLE = new Set(['Invoice', 'CreditMemo', 'JournalEntry']);

/**
 * Why these lines may not replace the payment's (null = they may). What a payment applies is its invoice and
 * journal-entry lines minus its credit-memo lines (QuickBooks: UnappliedAmt = TotalAmt - that); it may not exceed the
 * total, nor go below zero. A JournalEntry line is a charge on the customer, like an invoice (gd-qbo-worker DECISIONS
 * 174: a refunded double charge); journalEntryProblem checks the entry itself.
 */
export function lineProblem(line: NonNullable<UpdatePaymentInput['line']>, totalCents: number): string | null {
  let applied = 0;
  for (const l of line) {
    for (const t of l.linked_txn) {
      if (!LINKABLE.has(t.txn_type)) {
        return `a line may link an Invoice, CreditMemo or JournalEntry only (got ${t.txn_type} ${t.txn_id})`;
      }
    }
    const types = new Set(l.linked_txn.map((t) => t.txn_type));
    if (types.size > 1) return `a line links ${[...types].join(' and ')} together; give each its own line`;
    applied += types.has('CreditMemo') ? -cents(l.amount) : cents(l.amount);
  }
  if (!Number.isFinite(totalCents)) return 'the payment\'s total could not be read';
  if (applied > totalCents) return `the lines would apply ${dollars(applied)}, but the payment's total is ${dollars(totalCents)}`;
  if (applied < 0) return `the lines apply less than nothing (${dollars(applied)})`;
  return null;
}

/** What the lines apply to each journal entry they link, in cents (one line links one type: lineProblem). */
export function journalEntryCents(line: NonNullable<UpdatePaymentInput['line']>): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of line) {
    for (const t of l.linked_txn) {
      if (t.txn_type === 'JournalEntry') out.set(String(t.txn_id), (out.get(String(t.txn_id)) ?? 0) + cents(l.amount));
    }
  }
  return out;
}

/**
 * Why a payment of this customer may not be applied to this journal entry (null = it may): its Debit lines naming the
 * customer must come to at least what is applied to it. A credit line naming the customer, or a debit naming no one,
 * is no charge on the customer.
 */
export function journalEntryProblem(entry: any, id: string, customerId: string, appliedCents: number): string | null {
  const debited = (entry.Line ?? [])
    .filter((l: any) => l?.JournalEntryLineDetail?.PostingType === 'Debit'
      && String(l.JournalEntryLineDetail.Entity?.EntityRef?.value ?? '') === customerId)
    .reduce((sum: number, l: any) => sum + cents(l.Amount), 0);
  if (debited >= appliedCents) return null;
  return `journal entry ${id} debits customer ${customerId} by ${dollars(debited)}, less than the ${dollars(appliedCents)} applied to it`;
}

/** A real calendar date written YYYY-MM-DD (2026-02-30 is not one). */
export function isRealDate(s: string): boolean {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** A reference as QuickBooks takes it back: its value only (a name it returned is not ours to send). */
const refOf = (r: any) => (r?.value !== undefined && r?.value !== null && String(r.value) !== '' ? { value: String(r.value) } : undefined);

/**
 * The full object a payment update sends (DECISIONS 149): `current` as read, with the change merged in. Its writable
 * fields only -- Id and SyncToken from the read, CustomerRef, TotalAmt, TxnDate (txn_date, DECISIONS 160), DepositToAccountRef, PaymentMethodRef,
 * PaymentRefNum, PrivateNote, Line -- never the read-only ones (MetaData, domain, the top-level LinkedTxn, each line's
 * LineEx). `sparse: false` is said out loud: node-quickbooks makes an update sparse when the object does not say.
 */
export function fullPaymentUpdate(current: any, data: UpdatePaymentInput): any {
  const line = data.line
    ? data.line.map((l) => ({ Amount: l.amount, LinkedTxn: l.linked_txn.map((t) => ({ TxnId: t.txn_id, TxnType: t.txn_type })) }))
    : (current.Line ?? []).map(({ LineEx: _readOnly, ...l }: any) => l);
  const body: any = {
    Id: String(current.Id),
    SyncToken: String(current.SyncToken),
    sparse: false,
    CustomerRef: data.customer_ref ? { value: data.customer_ref } : refOf(current.CustomerRef),
    TotalAmt: data.total_amt !== undefined ? data.total_amt : current.TotalAmt,
    TxnDate: data.txn_date !== undefined ? data.txn_date : current.TxnDate,
    DepositToAccountRef: data.deposit_to_account ? { value: data.deposit_to_account } : refOf(current.DepositToAccountRef),
    PaymentMethodRef: data.payment_method_ref ? { value: data.payment_method_ref } : refOf(current.PaymentMethodRef),
    PaymentRefNum: data.payment_ref_num !== undefined ? data.payment_ref_num : current.PaymentRefNum,
    PrivateNote: data.private_note ? data.private_note : current.PrivateNote,
    Line: line,
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

export async function updateQuickbooksPayment(data: UpdatePaymentInput): Promise<ToolResponse<any>> {
  if (data.txn_date !== undefined && !isRealDate(data.txn_date)) {
    return { result: null, isError: true, error: `payment ${data.id}: ${data.txn_date} is not a date (YYYY-MM-DD); nothing was changed` };
  }
  try {
    const quickbooks = await QuickbooksClient.getInstance();

    // Always read first (gd-qbo-worker DECISIONS 149): QuickBooks payment updates are not sparse -- a sparse update that
    // changes Line is refused ("Required param missing, need to supply the required value for the API") -- so every
    // change is merged into the full object as read. The read also feeds the guards below.
    const current: any = await new Promise((resolve, reject) => {
      (quickbooks as any).getPayment(data.id, (err: any, payment: any) => (err ? reject(err) : resolve(payment)));
    });
    if (!current) {
      return { result: null, isError: true, error: `payment ${data.id} could not be read; nothing was changed` };
    }
    // The caller's SyncToken is its optimistic lock: a payment changed since it read it is not overwritten.
    if (String(current.SyncToken) !== String(data.sync_token)) {
      return { result: null, isError: true, error: `payment ${data.id} changed since it was read (SyncToken ${current.SyncToken}, not ${data.sync_token}); nothing was changed` };
    }
    if (data.line) {
      const why = lineProblem(data.line, cents(data.total_amt ?? current.TotalAmt));
      if (why) return { result: null, isError: true, error: `payment ${data.id}: ${why}; nothing was changed` };
      // A journal entry is read before the payment is applied to it (DECISIONS 174): it must be this customer's charge.
      const customerId = String(data.customer_ref ?? current.CustomerRef?.value ?? '');
      const refuse = (reason: string) => ({ result: null, isError: true, error: `payment ${data.id}: ${reason}; nothing was changed` });
      for (const [jeId, appliedCents] of journalEntryCents(data.line)) {
        if (!customerId) return refuse(`payment ${data.id} has no customer, so it cannot be applied to journal entry ${jeId}`);
        let entry: any;
        try {
          entry = await new Promise((resolve, reject) => {
            (quickbooks as any).getJournalEntry(jeId, (err: any, je: any) => (err ? reject(err) : resolve(je)));
          });
        } catch (err) {
          return refuse(`journal entry ${jeId} could not be read: ${formatError(err)}`);
        }
        if (!entry) return refuse(`journal entry ${jeId} could not be read: QuickBooks returned nothing`);
        const problem = journalEntryProblem(entry, jeId, customerId, appliedCents);
        if (problem) return refuse(problem);
      }
    }
    if (data.deposit_to_account) {
      const deposit = (current.LinkedTxn ?? []).find((t: any) => t?.TxnType === 'Deposit');
      if (deposit) {
        return {
          result: null,
          isError: true,
          error: `payment ${data.id} is already in deposit ${deposit.TxnId}; its deposit-to account cannot change while it is deposited`,
        };
      }
    }

    const paymentPayload = fullPaymentUpdate(current, data);

    return new Promise((resolve) => {
      (quickbooks as any).updatePayment(paymentPayload, (err: any, updated: any) => {
        if (err) {
          resolve({ result: null, isError: true, error: formatError(err) });
        } else {
          resolve({ result: updated, isError: false, error: null });
        }
      });
    });
  } catch (error) {
    return { result: null, isError: true, error: formatError(error) };
  }
}

