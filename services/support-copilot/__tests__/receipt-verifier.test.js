const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyReceiptRead, validDocument } = require('../lib/receipt-verifier');

// Synthetic, check-digit-valid documents.
const CNPJ = '11222333000181';
const CPF = '52998224725';
const REF = 'E12345678202601010000ABCdef12345';
const image = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rv-')), 'r.jpg');
fs.writeFileSync(image, 'x');
const answer = (payee_document, transaction_id) => async () => JSON.stringify({ payee_document, transaction_id });

test('accepts only documents whose check digits hold', () => {
  assert.equal(validDocument('11.222.333/0001-81'), CNPJ);
  assert.equal(validDocument(CPF), CPF);
  assert.equal(validDocument('11222333000182'), undefined);
  assert.equal(validDocument('11111111111'), undefined);
});

test('fills a missing document and replaces a misread PIX id', async () => {
  const out = await verifyReceiptRead({ amountCents: 1, receiptRef: `${REF}9` }, image, { run: answer(CNPJ, REF) });
  assert.equal(out.payeeDocument, CNPJ);
  assert.equal(out.receiptRef, REF);
  assert.equal(out.amountCents, 1);
});

test('two valid documents that disagree leave the payee unread', async () => {
  const out = await verifyReceiptRead({ payeeDocument: CPF }, image, { run: answer(CNPJ, null) });
  assert.equal(out.payeeDocument, undefined);
});

test('keeps the first reading when the second read fails or is off', async () => {
  const first = { payeeDocument: CPF, receiptRef: REF };
  assert.deepEqual(await verifyReceiptRead(first, image, { run: async () => { throw new Error('quota'); } }), first);
  process.env.RECEIPT_VERIFIER = 'off';
  try {
    assert.deepEqual(await verifyReceiptRead(first, image, { run: answer(CNPJ, null) }), first);
  } finally {
    delete process.env.RECEIPT_VERIFIER;
  }
});
