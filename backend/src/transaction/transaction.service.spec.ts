import { TransactionService } from './transaction.service.js';

describe('TransactionService checkout', () => {
  it('returns the stored receipt for a retry with the same idempotency key without charging stock twice', async () => {
    let committedTransaction: any = null;
    const product = {
      id: 'product-1',
      name: 'Test item',
      sku: 'TEST-1',
      stock: 8,
      minStock: 1,
      baseUnit: 'pcs',
      sellingPrice: 10,
      wholesalePrice: null,
      units: [],
    };

    const tx = {
      tenantFeature: { findMany: jest.fn().mockResolvedValue([]) },
      customer: { findFirst: jest.fn() },
      product: {
        findMany: jest.fn().mockResolvedValue([product]),
        update: jest.fn().mockResolvedValue({}),
      },
      tenant: { findUnique: jest.fn().mockResolvedValue({ taxRate: 0 }) },
      transaction: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }) => {
          committedTransaction = {
            ...data,
            id: 'transaction-1',
            items: data.items.create.map((item: any) => ({ ...item, product: { id: product.id, name: product.name, sku: product.sku } })),
            payments: data.payments.create,
          };
          return committedTransaction;
        }),
      },
      inventoryLog: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };

    const prisma = {
      $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) => callback(tx) as any),
      transaction: {
        findUnique: jest.fn(async ({ where }: any) => {
          if (where.idempotencyKey) {
            return committedTransaction?.idempotencyKey === where.idempotencyKey ? committedTransaction : null;
          }
          return committedTransaction?.id === where.id ? committedTransaction : null;
        }),
      },
      product: { findMany: jest.fn().mockRejectedValue(new Error('Low-stock lookup unavailable')) },
    };
    const notifications = {
      notifyTransaction: jest.fn(),
      notifyDataChanged: jest.fn(),
      notifyPayment: jest.fn(),
      notifyLowStock: jest.fn(),
    };
    const accounting = { generateSaleJournal: jest.fn().mockResolvedValue(undefined) };
    const whatsapp = { enqueueNotification: jest.fn().mockResolvedValue(undefined) };
    const service = new TransactionService(prisma as any, notifications as any, accounting as any, whatsapp as any);
    const request = {
      items: [{ productId: product.id, quantity: 1 }],
      paymentMethod: 'Cash',
      amountPaid: 12,
      idempotencyKey: 'a1342aab-1737-4ec7-9f9a-419a974fc674',
    };

    const firstResult = await service.checkout('cashier-1', 'tenant-1', request as any);
    const retryResult = await service.checkout('cashier-1', 'tenant-1', request as any);

    expect(retryResult).toBe(firstResult);
    expect(firstResult.total).toBe(10);
    expect(firstResult.amountPaid).toBe(12);
    expect(firstResult.changeDue).toBe(2);
    expect(firstResult.paymentMethod).toBe('Cash');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.transaction.create).toHaveBeenCalledTimes(1);
    expect(tx.product.update).toHaveBeenCalledTimes(1);
    expect(tx.inventoryLog.createMany).toHaveBeenCalledTimes(1);
  });
});
