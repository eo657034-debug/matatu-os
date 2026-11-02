import assert from "node:assert/strict";
import test from "node:test";
import { classifyB2cResult, parseB2cResult } from "../modules/finance/payouts.js";

test("parseB2cResult extracts identifiers and the transaction amount", () => {
  const parsed = parseB2cResult({
    Result: {
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      TransactionID: "QK12ABC34",
      ConversationID: "AG_20261102_0001",
      OriginatorConversationID: "29114-1234567-1",
      ResultParameters: {
        ResultParameter: [
          { Key: "TransactionAmount", Value: 1250.5 },
          { Key: "TransactionReceipt", Value: "QK12ABC34" }
        ]
      }
    }
  });

  assert.ok(parsed);
  assert.equal(parsed.resultCode, 0);
  assert.equal(parsed.transactionId, "QK12ABC34");
  assert.equal(parsed.conversationId, "AG_20261102_0001");
  assert.equal(parsed.originatorConversationId, "29114-1234567-1");
  assert.equal(parsed.amountMinor, 125050);
});

test("parseB2cResult accepts string result codes and rejects malformed payloads", () => {
  assert.equal(parseB2cResult({ Result: { ResultCode: "1037", ResultDesc: "Timeout" } })?.resultCode, 1037);
  assert.equal(parseB2cResult({ Result: { ResultDesc: "Missing code" } }), null);
  assert.equal(parseB2cResult({}), null);
  assert.equal(parseB2cResult(null), null);
});

test("classifyB2cResult only settles a payout when M-Pesa confirms the exact amount", () => {
  assert.equal(classifyB2cResult({ resultCode: 0, expectedAmountMinor: 50000, receivedAmountMinor: 50000, timedOut: false }), "PAID");
  assert.equal(classifyB2cResult({ resultCode: 1, expectedAmountMinor: 50000, receivedAmountMinor: 50000, timedOut: false }), "FAILED");
  assert.equal(classifyB2cResult({ resultCode: 0, expectedAmountMinor: 50000, receivedAmountMinor: 49900, timedOut: false }), "RECONCILIATION_REQUIRED");
  assert.equal(classifyB2cResult({ resultCode: 0, expectedAmountMinor: 50000, timedOut: false }), "RECONCILIATION_REQUIRED");
  assert.equal(classifyB2cResult({ resultCode: 0, expectedAmountMinor: 50000, receivedAmountMinor: 50000, timedOut: true }), "RECONCILIATION_REQUIRED");
});
