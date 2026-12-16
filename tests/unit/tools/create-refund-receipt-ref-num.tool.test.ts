import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { mockQuickbooksClient, mockQuickbooksClientClass, mockQuickBooksInstance, resetAllMocks } from '../../mocks/quickbooks.mock';

// create_refund_receipt takes a reference no. (Steve, 2026-12-16; gd-qbo-worker DECISIONS 174): a card refund booked from
// Square carries Square's refund id in Ref No. (PaymentRefNum), as the worker's payments carry Square's payment id.
// QuickBooks keeps 21 characters; the schema refuses more, as update_payment's does.
jest.unstable_mockModule('../../../src/clients/quickbooks-client', () => ({
  quickbooksClient: mockQuickbooksClient,
  QuickbooksClient: mockQuickbooksClientClass,
}));

const { CreateRefundReceiptTool } = await import('../../../src/tools/create-refund-receipt.tool');

const run = async (params: unknown): Promise<any> => CreateRefundReceiptTool.handler({ params } as any, {} as any);
const text = (r: any) => r.content.map((c: any) => c.text).join('\n');
const base = {
  customer_ref: '8000',
  line_items: [{ item_ref: '31', qty: 1, unit_price: 454.25, tax_code_ref: '7', description: 'Flea Treatment' }],
  payment_method_ref: '21',
  deposit_to_account_ref: '7',
  txn_date: '2026-12-14',
  private_note: 'as discussed · Invoice #40001',
  global_tax_calculation: 'TaxInclusive',
};
const sent = () => (mockQuickBooksInstance.createRefundReceipt as jest.Mock).mock.calls.map((c: any) => c[0]);

describe('create_refund_receipt: payment_ref_num (Ref No.)', () => {
  beforeEach(() => {
    resetAllMocks();
    (mockQuickbooksClientClass.getInstance as any).mockResolvedValue(mockQuickBooksInstance);
    (mockQuickBooksInstance.createRefundReceipt as jest.Mock).mockImplementation((p: any, cb: any) => cb(null, { Id: '128200', ...p }));
  });

  it('takes 1 to 21 characters, and nothing longer', () => {
    const ok = (payment_ref_num: unknown) => CreateRefundReceiptTool.schema.safeParse({ ...base, payment_ref_num }).success;
    expect(ok('MvpyExampleRefundId01')).toBe(true);
    expect(ok('a')).toBe(true);
    expect(ok(undefined)).toBe(true);
    expect(ok('MvpyExampleRefundId012')).toBe(false);
    expect(ok('')).toBe(false);
  });

  it('is sent as PaymentRefNum, beside the rest of the receipt', async () => {
    const r = await run({ ...base, payment_ref_num: 'MvpyExampleRefundId01' });
    expect(text(r)).toMatch(/^Refund receipt created successfully:/);
    expect(sent()[0]).toMatchObject({ CustomerRef: { value: '8000' }, PaymentRefNum: 'MvpyExampleRefundId01', PaymentMethodRef: { value: '21' },
      DepositToAccountRef: { value: '7' }, TxnDate: '2026-12-14', PrivateNote: 'as discussed · Invoice #40001', GlobalTaxCalculation: 'TaxInclusive' });
  });

  it('left out, no PaymentRefNum is sent at all', async () => {
    await run(base);
    expect(Object.keys(sent()[0])).not.toContain('PaymentRefNum');
  });

  it('QuickBooks refusing the receipt comes back as the tool\'s error text', async () => {
    (mockQuickBooksInstance.createRefundReceipt as jest.Mock).mockImplementation((_p: any, cb: any) => cb({ Fault: { Error: [{ Message: 'Invalid Reference Id' }] } }, null));
    expect(text(await run({ ...base, payment_ref_num: 'MvpyExampleRefundId01' }))).toMatch(/^Error creating refund receipt: .*Invalid Reference Id/);
  });
});
