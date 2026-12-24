/** Full-context request integrity checks; these do not grant model dispatch authority. */
export { createFullContextReceipt, assertFullContextReceiptCurrent,
  type FullContextReceipt, type FullContextReceiptInput,
  type FullContextLocation, type FullContextRequestBudget } from './src/full-context-receipt.ts';
