import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { mockQuickbooksClient, mockQuickbooksClientClass, mockQuickBooksInstance, resetAllMocks } from '../../mocks/quickbooks.mock';

// update_payment applies a payment to a journal entry (Steve, 2026-12-16; gd-qbo-worker DECISIONS 174): a customer charged
// twice holds the extra charge as an unapplied payment (a credit on the account); when the card is refunded, a journal
// entry debits the customer's receivable and credits Undeposited Funds, and the payment's credit is applied to that
// journal entry. A JournalEntry line counts like an invoice line (it is a charge on the customer). Guarded: the journal
// entry is read first, and it must debit THIS payment's customer by at least what the lines apply to it.
jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
  QuickbooksClient: mockQuickbooksClientClass,
}));

const { UpdatePaymentTool } = await import('../../../src/tools/update-payment.tool');

const run = async (params: unknown): Promise<any> => UpdatePaymentTool.handler({ params } as any, {} as any);
const text = (r: any) => r.content.map((c: any) => c.text).join('\n');
const jeLine = (amount: number, txnId = '128100') => ({ amount, linked_txn: [{ txn_id: txnId, txn_type: 'JournalEntry' }] });
// The charged-twice payment: $74.75, on no invoice, all of it unapplied, deposited with its payout.
const unapplied = {
  Id: '127950', SyncToken: '0', TxnDate: '2026-12-09', TotalAmt: 74.75, UnappliedAmt: 74.75, CustomerRef: { value: '8000', name: 'Pat Example' },
  DepositToAccountRef: { value: '7' }, PaymentMethodRef: { value: '21' }, PaymentRefNum: 'qPatExampleChargeId00', Line: [],
  LinkedTxn: [{ TxnId: '127990', TxnType: 'Deposit' }],
};
const debit = (amount: number, customer = '8000') => ({
  Id: '0', Amount: amount, DetailType: 'JournalEntryLineDetail',
  JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: '84', name: 'Accounts Receivable (A/R)' }, Entity: { Type: 'Customer', EntityRef: { value: customer } } },
});
const credit = (amount: number) => ({
  Id: '1', Amount: amount, DetailType: 'JournalEntryLineDetail',
  JournalEntryLineDetail: { PostingType: 'Credit', AccountRef: { value: '7', name: 'Undeposited Funds' } },
});
const je = (lines: any[], id = '128100') => ({ Id: id, SyncToken: '0', TxnDate: '2026-12-14', Line: lines });
const reads = (payment: any) => (mockQuickBooksInstance.getPayment as jest.Mock).mockImplementation((_id: any, cb: any) => cb(null, payment));
const readsJe = (...entries: any[]) => (mockQuickBooksInstance.getJournalEntry as jest.Mock).mockImplementation((id: any, cb: any) => {
  const found = entries.find((e) => e && String(e.Id) === String(id));
  return found ? cb(null, found) : cb({ Fault: { Error: [{ Message: 'Object Not Found' }] } }, null);
});
const sends = () => (mockQuickBooksInstance.updatePayment as jest.Mock).mockImplementation((p: any, cb: any) => cb(null, { ...unapplied, SyncToken: '1', UnappliedAmt: 0, Line: p.Line }));
const sent = () => (mockQuickBooksInstance.updatePayment as jest.Mock).mock.calls.map((c: any) => c[0]);

describe('update_payment: a line may link a JournalEntry (a refunded double charge)', () => {
  beforeEach(() => {
    resetAllMocks();
    (mockQuickbooksClientClass.getInstance as any).mockResolvedValue(mockQuickBooksInstance);
  });

  it('the schema says which links a line takes: Invoice, CreditMemo or JournalEntry, nothing else', () => {
    const ok = (txn_type: string) => UpdatePaymentTool.schema.safeParse({ id: '1', sync_token: '0', line: [{ amount: 1, linked_txn: [{ txn_id: '9', txn_type }] }] }).success;
    expect(['Invoice', 'CreditMemo', 'JournalEntry'].map(ok)).toStrictEqual([true, true, true]);
    expect(['Expense', 'Deposit', 'journalentry', ''].map(ok)).toStrictEqual([false, false, false, false]);
  });

  it('the credit is applied to the journal entry: payment read, journal entry read, then the full object with the new Line', async () => {
    reads(unapplied);
    readsJe(je([debit(74.75), credit(74.75)]));
    sends();
    const r = await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] });
    expect(text(r)).toMatch(/^Payment updated successfully:/);
    expect((mockQuickBooksInstance.getJournalEntry as jest.Mock).mock.calls.map((c: any) => c[0])).toStrictEqual(['128100']);
    expect(sent()).toStrictEqual([{
      Id: '127950', SyncToken: '0', sparse: false, CustomerRef: { value: '8000' }, TotalAmt: 74.75, TxnDate: '2026-12-09', DepositToAccountRef: { value: '7' },
      PaymentMethodRef: { value: '21' }, PaymentRefNum: 'qPatExampleChargeId00',
      Line: [{ Amount: 74.75, LinkedTxn: [{ TxnId: '128100', TxnType: 'JournalEntry' }] }],
    }]);
  });

  it('a journal entry counts like an invoice: with an invoice line, both must fit in the total', async () => {
    reads({ ...unapplied, TotalAmt: 100, UnappliedAmt: 25.25, Line: [{ Amount: 74.75, LinkedTxn: [{ TxnId: '124600', TxnType: 'Invoice' }] }] });
    readsJe(je([debit(25.25), credit(25.25)]));
    sends();
    const invoice = { amount: 74.75, linked_txn: [{ txn_id: '124600', txn_type: 'Invoice' }] };
    expect(text(await run({ id: '127950', sync_token: '0', line: [invoice, jeLine(25.25)] }))).toMatch(/^Payment updated successfully:/);
    expect(sent()[0].Line).toStrictEqual([
      { Amount: 74.75, LinkedTxn: [{ TxnId: '124600', TxnType: 'Invoice' }] },
      { Amount: 25.25, LinkedTxn: [{ TxnId: '128100', TxnType: 'JournalEntry' }] },
    ]);
    resetAllMocks();
    (mockQuickbooksClientClass.getInstance as any).mockResolvedValue(mockQuickBooksInstance);
    reads({ ...unapplied, TotalAmt: 100 });
    readsJe(je([debit(25.26), credit(25.26)]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [invoice, jeLine(25.26)] }))).toMatch(/would apply \$100\.01.*total is \$100\.00; nothing was changed/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('a journal entry that debits ANOTHER customer is refused, and nothing is sent', async () => {
    reads(unapplied);
    readsJe(je([debit(74.75, '9999'), credit(74.75)]));
    const r = await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] });
    expect(text(r)).toMatch(/^Error updating payment: payment 127950: journal entry 128100 debits customer 8000 by \$0\.00, less than the \$74\.75 applied to it; nothing was changed$/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('a journal entry whose debit to the customer is smaller than what is applied to it is refused', async () => {
    reads(unapplied);
    readsJe(je([debit(50), credit(50)]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/debits customer 8000 by \$50\.00, less than the \$74\.75 applied to it/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('only DEBIT lines with the customer count: a credit line naming the customer does not', async () => {
    reads(unapplied);
    const creditToCustomer = { ...credit(74.75), JournalEntryLineDetail: { ...credit(74.75).JournalEntryLineDetail, Entity: { Type: 'Customer', EntityRef: { value: '8000' } } } };
    readsJe(je([creditToCustomer, { ...debit(74.75), JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: '7' } } }]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/debits customer 8000 by \$0\.00/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('two lines on the same journal entry add up against its debit; a journal entry read once', async () => {
    reads({ ...unapplied, TotalAmt: 100, UnappliedAmt: 100 });
    readsJe(je([debit(60), debit(40), credit(100)]));
    sends();
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(70), jeLine(30)] }))).toMatch(/^Payment updated successfully:/);
    expect((mockQuickBooksInstance.getJournalEntry as jest.Mock).mock.calls).toHaveLength(1);
    resetAllMocks();
    (mockQuickbooksClientClass.getInstance as any).mockResolvedValue(mockQuickBooksInstance);
    reads({ ...unapplied, TotalAmt: 100, UnappliedAmt: 100 });
    readsJe(je([debit(60), credit(60)]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(70), jeLine(30)] }))).toMatch(/by \$60\.00, less than the \$100\.00 applied to it/);
  });

  it('with customer_ref in the same call, the journal entry must debit the NEW customer', async () => {
    reads(unapplied);
    readsJe(je([debit(74.75, '8001'), credit(74.75)]));
    sends();
    expect(text(await run({ id: '127950', sync_token: '0', customer_ref: '8001', line: [jeLine(74.75)] }))).toMatch(/^Payment updated successfully:/);
  });

  it('a journal entry that cannot be read is refused: a payment is never applied to it blind', async () => {
    reads(unapplied);
    readsJe();
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75, '404')] }))).toMatch(/^Error updating payment: payment 127950: journal entry 404 could not be read: .*Object Not Found.*; nothing was changed$/);
    (mockQuickBooksInstance.getJournalEntry as jest.Mock).mockImplementation((_id: any, cb: any) => cb(null, null));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/journal entry 128100 could not be read: QuickBooks returned nothing; nothing was changed$/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('a payment with no customer cannot take a journal-entry line (whose receivable would it be?)', async () => {
    reads({ ...unapplied, CustomerRef: undefined });
    readsJe(je([debit(74.75), credit(74.75)]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/payment 127950 has no customer, so it cannot be applied to journal entry 128100; nothing was changed/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('a journal entry and an invoice on ONE line are refused, like an invoice and a credit memo', async () => {
    reads(unapplied);
    const both = { amount: 1, linked_txn: [{ txn_id: '124600', txn_type: 'Invoice' }, { txn_id: '128100', txn_type: 'JournalEntry' }] };
    expect(text(await run({ id: '127950', sync_token: '0', line: [both] }))).toMatch(/give each its own line; nothing was changed/);
    expect(mockQuickBooksInstance.getJournalEntry).not.toHaveBeenCalled();
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });

  it('a journal entry line with no line detail, or a debit with no entity, counts as nothing', async () => {
    reads(unapplied);
    readsJe(je([{ Id: '0', Amount: 74.75 }, { ...debit(74.75), JournalEntryLineDetail: { PostingType: 'Debit', AccountRef: { value: '84' }, Entity: {} } }]));
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/by \$0\.00, less than/);
    readsJe({ Id: '128100' });
    expect(text(await run({ id: '127950', sync_token: '0', line: [jeLine(74.75)] }))).toMatch(/by \$0\.00, less than/);
    expect(mockQuickBooksInstance.updatePayment).not.toHaveBeenCalled();
  });
});
