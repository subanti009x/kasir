import { Injectable, BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { CheckoutDto } from './dto/transaction.dto.js';
import { NotificationGateway } from '../notification/notification.gateway.js';
import { AccountingService } from '../accounting/accounting.service.js';
import { WhatsappService } from '../whatsapp/whatsapp.service.js';

@Injectable()
export class TransactionService {
  private readonly logger = new Logger(TransactionService.name);

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationGateway,
    private accounting: AccountingService,
    private whatsapp: WhatsappService,
  ) {}

  async checkout(userId: string, tenantId: string, dto: CheckoutDto) {
    const include = {
      items: { include: { product: { select: { id: true, name: true, sku: true } } } },
      payments: true,
      cashier: { select: { id: true, name: true } },
      customer: { select: { id: true, name: true } },
    };

    if (dto.idempotencyKey) {
      const existing = await this.prisma.transaction.findUnique({
        where: { idempotencyKey: dto.idempotencyKey },
        include,
      });
      if (existing) return existing;
    }

    let transaction: any;
    try {
      transaction = await this.prisma.$transaction(async (tx) => {
        let subtotal = 0;
        const validatedItems: { productId: string; quantity: number; unitName: string; conversionFactor: number; unitPrice: number; subtotal: number }[] = [];
        const reservedStock = new Map<string, number>();

        const enabledFeatures = await tx.tenantFeature.findMany({
          where: {
            tenantId,
            enabled: true,
            feature: {
              isActive: true,
              code: { in: ['WHOLESALE_PRICING', 'MULTI_UNIT'] },
            },
          },
          select: { feature: { select: { code: true } } },
        });
        const featureCodes = new Set(enabledFeatures.map((assignment) => assignment.feature.code));
        let wholesaleCustomerActive = false;

        if (dto.customerId) {
          const customer = await tx.customer.findFirst({
            where: { id: dto.customerId, tenantId },
            select: { isWholesale: true },
          });
          if (!customer) {
            throw new BadRequestException('Customer not found in this tenant');
          }
          wholesaleCustomerActive = featureCodes.has('WHOLESALE_PRICING') && customer.isWholesale;
        }

        // Fetch products in one query instead of one round-trip per cart line.
        const products = await tx.product.findMany({
          where: {
            id: { in: [...new Set(dto.items.map((item) => item.productId))] },
            tenantId,
            status: 'ACTIVE',
          },
          include: { units: true },
        });
        const productsById = new Map(products.map((product) => [product.id, product]));

        for (const item of dto.items) {
          const product = productsById.get(item.productId);
          if (!product) {
            throw new BadRequestException(`Product ${item.productId} not found or inactive`);
          }
          let unitName = product.baseUnit;
          let conversionFactor = 1;
          let generalPrice = product.sellingPrice;
          let wholesalePrice = product.wholesalePrice;
          if (item.unitId) {
            if (!featureCodes.has('MULTI_UNIT')) {
              throw new BadRequestException('Multi-satuan belum diaktifkan untuk toko ini');
            }
            const unit = product.units.find((candidate) => candidate.id === item.unitId);
            if (!unit) throw new BadRequestException(`Unit ${item.unitId} is not valid for ${product.name}`);
            unitName = unit.name;
            conversionFactor = unit.conversionFactor;
            generalPrice = unit.sellingPrice;
            wholesalePrice = unit.wholesalePrice;
          }

          const stockRequired = item.quantity * conversionFactor;
          const alreadyReserved = reservedStock.get(product.id) || 0;
          if (product.stock - alreadyReserved < stockRequired) {
            throw new BadRequestException(`Insufficient stock for ${product.name}. Available: ${product.stock}`);
          }
          reservedStock.set(product.id, alreadyReserved + stockRequired);

          const unitPrice = wholesaleCustomerActive && wholesalePrice != null ? wholesalePrice : generalPrice;
          const itemSubtotal = unitPrice * item.quantity;
          subtotal += itemSubtotal;
          validatedItems.push({
            productId: item.productId,
            quantity: item.quantity,
            unitName,
            conversionFactor,
            unitPrice,
            subtotal: itemSubtotal,
          });
        }

        let discount = 0;
        if (dto.discount && dto.discount > 0) {
          discount = dto.discountType === 'PERCENTAGE'
            ? subtotal * (dto.discount / 100)
            : dto.discount;
        }

        const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
        const taxRate = tenant?.taxRate || 0;
        const taxableAmount = subtotal - discount;
        const tax = taxableAmount * (taxRate / 100);
        const total = taxableAmount + tax;

        const payments = dto.payments?.length
          ? dto.payments
          : [{ method: dto.paymentMethod, amount: dto.amountPaid || total }];
        const amountPaid = payments.reduce((sum, payment) => sum + payment.amount, 0);
        if (amountPaid < total) {
          throw new BadRequestException('Payment amount is less than transaction total');
        }
        const changeDue = Math.max(amountPaid - total, 0);
        const paymentMethod = payments.length > 1 ? 'Split Payment' : payments[0].method;

        const txCount = await tx.transaction.count({ where: { tenantId } });
        const receiptId = `REC-${Date.now().toString(36).toUpperCase()}-${(txCount + 1).toString().padStart(5, '0')}`;

        const createdTransaction = await tx.transaction.create({
          data: {
            tenantId,
            cashierId: userId,
            customerId: dto.customerId || null,
            receiptId,
            idempotencyKey: dto.idempotencyKey || null,
            subtotal,
            discount,
            discountType: dto.discountType,
            tax,
            total,
            paymentMethod,
            amountPaid,
            changeDue,
            status: 'COMPLETED',
            note: dto.note,
            items: {
              create: validatedItems.map((item) => ({
                productId: item.productId,
                quantity: item.quantity,
                unitName: item.unitName,
                conversionFactor: item.conversionFactor,
                unitPrice: item.unitPrice,
                subtotal: item.subtotal,
              })),
            },
            payments: {
              create: payments.map((payment) => ({
                method: payment.method,
                amount: payment.amount,
                reference: payment.reference,
              })),
            },
          },
          include,
        });

        for (const [productId, quantity] of reservedStock) {
          await tx.product.update({
            where: { id: productId },
            data: { stock: { decrement: quantity } },
          });
        }

        await tx.inventoryLog.createMany({
          data: [...reservedStock].map(([productId, quantity]) => ({
            type: 'STOCK_OUT',
            quantity: -quantity,
            note: `Sale ${receiptId}`,
            reference: createdTransaction.id,
            productId,
            tenantId,
          })),
        });

        return createdTransaction;
      }, {
        maxWait: 10000,
        timeout: 45000,
      });
    } catch (error) {
      // If the connection drops around commit, resolve a retry using the same key.
      if (dto.idempotencyKey) {
        const committed = await this.prisma.transaction.findUnique({
          where: { idempotencyKey: dto.idempotencyKey },
          include,
        }).catch(() => null);
        if (committed) return committed;
      }
      throw error;
    }

    // The database commit is authoritative; optional side effects must not make
    // a completed payment look like a failed checkout to the cashier.
    try {
      this.notifications.notifyTransaction(tenantId, {
        id: transaction.id,
        receiptId: transaction.receiptId,
        total: transaction.total,
        paymentMethod: transaction.paymentMethod,
      });
      this.notifications.notifyDataChanged(tenantId, 'transactions');
      this.notifications.notifyPayment(tenantId, {
        receiptId: transaction.receiptId,
        method: transaction.paymentMethod,
        amount: transaction.amountPaid,
      });

      const lowStockItems = await this.prisma.product.findMany({
        where: {
          tenantId,
          id: { in: transaction.items.map((item: any) => item.productId) },
          status: 'ACTIVE',
        },
        select: { id: true, name: true, stock: true, minStock: true },
      });
      lowStockItems
        .filter((product) => product.stock <= product.minStock)
        .forEach((product) => this.notifications.notifyLowStock(tenantId, product));
    } catch {
      this.logger.warn(`Post-checkout notifications failed for committed transaction ${transaction.id}.`);
    }

    this.generateSaleAccounting(tenantId, transaction);
    this.whatsapp.enqueueNotification(tenantId, 'CHECKOUT_SUCCESS', transaction);

    return transaction;
  }

  /**
   * After a successful checkout, generate accounting journal entries.
   * Called separately to avoid blocking the transaction response.
   */
  private async generateSaleAccounting(tenantId: string, transaction: any) {
    try {
      // Fetch items with purchase prices for COGS calculation
      const fullTransaction = await this.prisma.transaction.findUnique({
        where: { id: transaction.id },
        include: {
          items: { include: { product: { select: { purchasePrice: true } } } },
        },
      });
      if (fullTransaction) {
        await this.accounting.generateSaleJournal(tenantId, fullTransaction);
      }
    } catch (error) {
      console.error('Failed to generate sale journal entry:', error);
    }
  }

  async findAll(tenantId: string, page = 1, limit = 20, startDate?: string, endDate?: string) {
    const where: any = { tenantId };

    if (startDate || endDate) {
      where.createdAt = {};
      if (startDate) where.createdAt.gte = new Date(startDate);
      if (endDate) where.createdAt.lte = new Date(endDate + 'T23:59:59.999Z');
    }

    const [data, total] = await Promise.all([
      this.prisma.transaction.findMany({
        where,
        include: {
          cashier: { select: { id: true, name: true } },
          customer: { select: { id: true, name: true } },
          items: { include: { product: { select: { id: true, name: true, sku: true } } } },
          whatsappLogs: { select: { id: true, status: true, event: true, sentAt: true, errorMessage: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.transaction.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findOne(id: string, tenantId: string) {
    const transaction = await this.prisma.transaction.findFirst({
      where: { id, tenantId },
      include: {
        cashier: { select: { id: true, name: true } },
        customer: true,
        payments: true,
        items: { include: { product: true } },
        whatsappLogs: { select: { id: true, status: true, event: true, sentAt: true, errorMessage: true, recipientPhone: true, recipientName: true }, orderBy: { createdAt: 'desc' } },
      },
    });
    if (!transaction) throw new NotFoundException('Transaction not found');
    return transaction;
  }

  async refund(id: string, tenantId: string) {
    const transaction = await this.findOne(id, tenantId);
    if (transaction.status === 'REFUNDED') {
      throw new BadRequestException('Transaction already refunded');
    }

    const refunded = await this.prisma.$transaction(async (tx) => {
      // Restore stock
      for (const item of transaction.items) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity * item.conversionFactor } },
        });
        await tx.inventoryLog.create({
          data: {
            type: 'STOCK_IN',
            quantity: item.quantity * item.conversionFactor,
            note: `Refund ${transaction.receiptId}`,
            reference: transaction.id,
            productId: item.productId,
            tenantId,
          },
        });
      }

      return tx.transaction.update({
        where: { id },
        data: { status: 'REFUNDED' },
      });
    });
    this.notifications.sendToTenant(tenantId, 'transaction-refunded', {
      type: 'TRANSACTION_REFUNDED',
      message: `Transaction ${transaction.receiptId} refunded`,
      transactionId: transaction.id,
      timestamp: new Date().toISOString(),
    });
    this.notifications.notifyDataChanged(tenantId, 'transactions');
    this.notifications.notifyDataChanged(tenantId, 'products');
    this.notifications.notifyDataChanged(tenantId, 'inventory');

    // Generate refund journal entry (fire-and-forget)
    try {
      await this.accounting.generateRefundJournal(tenantId, transaction);
    } catch (error) {
      console.error('Failed to generate refund journal entry:', error);
    }

    // Send WhatsApp refund notification to member (fire-and-forget)
    this.whatsapp.enqueueNotification(tenantId, 'REFUND_SUCCESS', transaction);

    return refunded;
  }

  async delete(id: string, tenantId: string) {
    const deleted = await this.prisma.$transaction(async (tx) => {
      const transaction = await tx.transaction.findFirst({
        where: { id, tenantId },
        include: {
          items: { include: { product: { select: { purchasePrice: true } } } },
        },
      });

      if (!transaction) throw new NotFoundException('Transaction not found');
      if (!['COMPLETED', 'REFUNDED', 'VOIDED'].includes(transaction.status)) {
        throw new BadRequestException('Transaction cannot be deleted in its current status');
      }

      if (transaction.status === 'COMPLETED') {
        for (const item of transaction.items) {
          const quantity = item.quantity * item.conversionFactor;
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: quantity } },
          });
          await tx.inventoryLog.create({
            data: {
              type: 'STOCK_IN',
              quantity,
              note: `Transaksi ${transaction.receiptId} dihapus oleh pemilik`,
              reference: transaction.id,
              productId: item.productId,
              tenantId,
            },
          });
        }

        // Reverse the original sale journal when it exists. Copying its lines
        // keeps the reversal exact, including the original COGS calculation.
        const saleJournal = await tx.journalEntry.findFirst({
          where: { tenantId, referenceType: 'SALE', referenceId: transaction.id },
          include: { lines: true },
        });
        const existingVoidJournal = await tx.journalEntry.findFirst({
          where: { tenantId, referenceType: 'VOID', referenceId: transaction.id },
          select: { id: true },
        });
        if (saleJournal && !existingVoidJournal) {
          await tx.journalEntry.create({
            data: {
              tenantId,
              entryDate: transaction.createdAt,
              description: `Penghapusan transaksi ${transaction.receiptId}`,
              referenceType: 'VOID',
              referenceId: transaction.id,
              lines: {
                create: saleJournal.lines.map((line) => ({
                  accountCategory: line.accountCategory,
                  debit: line.credit,
                  credit: line.debit,
                  label: line.label,
                })),
              },
            },
          });
        }
      }

      // Keep WhatsApp delivery history without leaving a relation to a deleted sale.
      await tx.whatsappLog.updateMany({ where: { transactionId: id }, data: { transactionId: null } });
      await tx.transaction.delete({ where: { id } });
      return { id: transaction.id, receiptId: transaction.receiptId, status: transaction.status };
    });

    this.notifications.sendToTenant(tenantId, 'transaction-deleted', {
      type: 'TRANSACTION_DELETED',
      message: `Transaction ${deleted.receiptId} deleted by owner`,
      transactionId: deleted.id,
      timestamp: new Date().toISOString(),
    });
    this.notifications.notifyDataChanged(tenantId, 'transactions');
    this.notifications.notifyDataChanged(tenantId, 'products');
    this.notifications.notifyDataChanged(tenantId, 'inventory');
    this.notifications.notifyDataChanged(tenantId, 'accounting');

    return { id: deleted.id, receiptId: deleted.receiptId, message: 'Transaction deleted successfully' };
  }
}
