import { updateQuickbooksPayment } from "../handlers/update-quickbooks-payment.handler.js";
import { ToolDefinition } from "../types/tool-definition.js";
import { z } from "zod";

const toolName = "update_payment";
const toolDescription = "Update an existing payment in QuickBooks Online.";

const lineSchema = z.object({
  amount: z.number().positive().describe("Amount to apply to this transaction"),
  linked_txn: z.array(z.object({
    txn_id: z.string().min(1).describe("Transaction ID (e.g. the invoice's)"),
    txn_type: z.enum(["Invoice", "CreditMemo", "JournalEntry"]).describe(
      "Invoice, CreditMemo, or JournalEntry (a journal entry that debits this payment's customer, e.g. a refunded double charge)"
    ),
  })).min(1).describe("Linked transactions"),
});

const toolSchema = z.object({
  id: z.string().min(1).describe("Payment ID"),
  sync_token: z.string().min(1).describe("Sync token for optimistic locking"),
  customer_ref: z.string().optional().describe("Customer ID"),
  total_amt: z.number().optional().describe("Total payment amount"),
  payment_method_ref: z.string().optional().describe("Payment method ID"),
  private_note: z.string().optional().describe("Private note"),
  payment_ref_num: z.string().min(1).max(21).optional().describe(
    "Reference no. for the payment (PaymentRefNum), e.g. an e-transfer reference. QuickBooks keeps 21 characters."
  ),
  txn_date: z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/).optional().describe(
    "The payment's date (TxnDate), YYYY-MM-DD: e.g. the day an Interac e-transfer was received. A date that does not exist (2026-02-30) is refused."
  ),
  deposit_to_account: z.string().min(1).optional().describe(
    "Account ID to move the payment to (DepositToAccountRef), e.g. Undeposited Funds or a bank account. Refused if the payment is already in a bank deposit."
  ),
  line: z.array(lineSchema).min(1).optional().describe(
    "The payment's FULL Line array: which invoices it applies to and how much (it replaces every line). Lines may link an Invoice, a CreditMemo or a JournalEntry. Refused if what the lines apply (invoice and journal-entry lines minus credit-memo lines) would exceed the payment's total, or go below zero, or if a linked journal entry does not debit the payment's customer by at least what is applied to it."
  ),
});

const toolHandler = async ({ params }: any) => {
  const response = await updateQuickbooksPayment(params);
  if (response.isError) {
    return { content: [{ type: "text" as const, text: `Error updating payment: ${response.error}` }] };
  }
  return {
    content: [
      { type: "text" as const, text: `Payment updated successfully:` },
      { type: "text" as const, text: JSON.stringify(response.result, null, 2) },
    ],
  };
};

export const UpdatePaymentTool: ToolDefinition<typeof toolSchema> = {
  name: toolName,
  description: toolDescription,
  schema: toolSchema,
  handler: toolHandler,
};
