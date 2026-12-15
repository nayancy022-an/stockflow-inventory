
import { Prisma, OrderStatus } from '@prisma/client';
import crypto from 'node:crypto';
import { prisma } from '../../config/prisma';
import { HttpError } from '../../utils/httpError';
import type { CreateOrderInput, ListOrdersQuery } from './orders.schema';

// Allowed order status transitions.
const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['FULFILLED', 'CANCELLED'],
  FULFILLED: [],
  CANCELLED: [],
};

const ORDER_INCLUDE = {
  items: true,
} satisfies Prisma.OrderInclude;

export const ordersService = {
  /**
   * Creates an order and adjusts inventory atomically.
   * Supports idempotency to prevent duplicate orders.
   */
  async create(
    userId: number,
    input: CreateOrderInput,
    idempotencyKey?: string,
  ) {
    const requestHash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ userId, input }))
      .digest('hex');

    // Check whether this request was already processed.
    if (idempotencyKey) {
      const existing = await prisma.order.findUnique({
        where: { idempotencyKey },
        include: ORDER_INCLUDE,
      });

      if (existing) {
        if (existing.idempotencyHash !== requestHash) {
          throw HttpError.conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used with a different request',
          );
        }

        return existing;
      }
    }

    try {
      return await prisma.$transaction(
        async (tx) => {
          const productIds = [
            ...new Set(input.items.map((item) => item.productId)),
          ];

          const products = await tx.product.findMany({
            where: { id: { in: productIds } },
          });

          const byId = new Map(products.map((product) => [product.id, product]));

          const requestedByProduct = new Map<number, number>();

          // Aggregate duplicate product lines.
          for (const item of input.items) {
            requestedByProduct.set(
              item.productId,
              (requestedByProduct.get(item.productId) ?? 0) + item.quantity,
            );
          }

          // Validate products and available stock.
          for (const productId of productIds) {
            const product = byId.get(productId);

            if (!product || !product.isActive) {
              throw HttpError.badRequest(`Product ${productId} not found`);
            }

            const requested = requestedByProduct.get(productId)!;

            if (
              input.type === 'SALE' &&
              product.quantityInStock < requested
            ) {
              throw HttpError.conflict(
                'INSUFFICIENT_STOCK',
                `Not enough stock for "${product.name}"`,
                {
                  productId,
                  available: product.quantityInStock,
                  requested,
                },
              );
            }
          }

          // Update inventory with conditional updates.
          for (const productId of productIds) {
            const quantity = requestedByProduct.get(productId)!;

            const result =
              input.type === 'SALE'
                ? await tx.product.updateMany({
                    where: {
                      id: productId,
                      isActive: true,
                      quantityInStock: { gte: quantity },
                    },
                    data: {
                      quantityInStock: { decrement: quantity },
                    },
                  })
                : await tx.product.updateMany({
                    where: {
                      id: productId,
                      isActive: true,
                    },
                    data: {
                      quantityInStock: { increment: quantity },
                    },
                  });

            if (result.count !== 1) {
              const latest = await tx.product.findUnique({
                where: { id: productId },
              });

              throw HttpError.conflict(
                'INSUFFICIENT_STOCK',
                `Stock changed while processing "${latest?.name ?? productId}"`,
                {
                  productId,
                  available: latest?.quantityInStock ?? 0,
                  requested: quantity,
                },
              );
            }
          }

          // Calculate order total.
          const totalAmount = input.items.reduce((sum, item) => {
            const product = byId.get(item.productId)!;
            const price =
              input.type === 'SALE'
                ? product.unitPrice
                : product.costPrice;

            return sum + Number(price) * item.quantity;
          }, 0);

          // Create order and its items.
          const order = await tx.order.create({
            data: {
              orderNumber: `${
                input.type === 'SALE' ? 'SO' : 'PO'
              }-${crypto.randomUUID()}`,

              ...(idempotencyKey
                ? {
                    idempotencyKey,
                    idempotencyHash: requestHash,
                  }
                : {}),

              type: input.type,
              status: 'CONFIRMED',
              supplierId: input.supplierId,
              customerName: input.customerName,
              totalAmount,
              createdById: userId,

              items: {
                create: input.items.map((item) => {
                  const product = byId.get(item.productId)!;

                  const price =
                    input.type === 'SALE'
                      ? product.unitPrice
                      : product.costPrice;

                  return {
                    productId: item.productId,
                    quantity: item.quantity,
                    unitPrice: price,
                    lineTotal: Number(price) * item.quantity,
                  };
                }),
              },
            },
            include: ORDER_INCLUDE,
          });

          // Record inventory movements.
          for (const item of input.items) {
            const delta =
              input.type === 'SALE'
                ? -item.quantity
                : item.quantity;

            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                changeQty: delta,
                reason: input.type,
                referenceOrderId: order.id,
                createdById: userId,
              },
            });
          }

          // Generate low-stock notifications.
          if (input.type === 'SALE') {
            for (const productId of productIds) {
              const product = await tx.product.findUnique({
                where: { id: productId },
              });

              if (
                product &&
                product.quantityInStock <= product.reorderLevel
              ) {
                await tx.notification.create({
                  data: {
                    type: 'LOW_STOCK',
                    message: `"${product.name}" is low on stock (${product.quantityInStock} left)`,
                  },
                });
              }
            }
          }

          return order;
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        },
      );
    } catch (error) {
      // Handle concurrent duplicate requests.
      if (
        idempotencyKey &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await prisma.order.findUnique({
          where: { idempotencyKey },
          include: ORDER_INCLUDE,
        });

        if (existing && existing.idempotencyHash === requestHash) {
          return existing;
        }

        if (existing) {
          throw HttpError.conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used with a different request',
          );
        }
      }

      throw error;
    }
  },

  // List orders with filtering and pagination.
  async list(q: ListOrdersQuery) {
    const where: Prisma.OrderWhereInput = {
      ...(q.type ? { type: q.type } : {}),
      ...(q.status ? { status: q.status } : {}),
    };

    const [total, data] = await Promise.all([
      prisma.order.count({ where }),

      prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.limit,
        take: q.limit,
        include: {
          createdBy: {
            select: { id: true, name: true },
          },
          _count: {
            select: { items: true },
          },
        },
      }),
    ]);

    return {
      data,
      pagination: {
        page: q.page,
        limit: q.limit,
        total,
        totalPages: Math.ceil(total / q.limit),
      },
    };
  },

  // Get one order with its products and supplier.
  async getById(id: number) {
    const order = await prisma.order.findUnique({
      where: { id },
      include: {
        items: {
          include: { product: true },
        },
        createdBy: {
          select: { id: true, name: true },
        },
        supplier: true,
      },
    });

    if (!order) {
      throw HttpError.notFound('Order not found');
    }

    return order;
  },

  /**
   * Update order status and reverse stock on cancellation.
   */
  async updateStatus(
    id: number,
    next: OrderStatus,
    userId: number,
  ) {
    return prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id },
        include: { items: true },
      });

      if (!order) {
        throw HttpError.notFound('Order not found');
      }

      if (!TRANSITIONS[order.status].includes(next)) {
        throw HttpError.conflict(
          'INVALID_TRANSITION',
          `Cannot change status from ${order.status} to ${next}`,
        );
      }

      // Atomically claim the status transition.
      const transition = await tx.order.updateMany({
        where: {
          id,
          status: order.status,
        },
        data: {
          status: next,
        },
      });

      if (transition.count !== 1) {
        throw HttpError.conflict(
          'ORDER_STATUS_CHANGED',
          'Order status changed while this request was being processed',
        );
      }

      // Reverse inventory movements on cancellation.
      if (next === 'CANCELLED') {
        for (const item of order.items) {
          const restore =
            order.type === 'SALE'
              ? item.quantity
              : -item.quantity;

          if (restore < 0) {
            const updated = await tx.product.updateMany({
              where: {
                id: item.productId,
                quantityInStock: { gte: -restore },
              },
              data: {
                quantityInStock: { decrement: -restore },
              },
            });

            if (updated.count !== 1) {
              throw HttpError.conflict(
                'CANNOT_REVERSE_PURCHASE',
                'Cannot cancel this purchase because some received stock has already been consumed',
                {
                  productId: item.productId,
                  requiredToRemove: -restore,
                },
              );
            }
          } else {
            await tx.product.update({
              where: { id: item.productId },
              data: {
                quantityInStock: { increment: restore },
              },
            });
          }

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              changeQty: restore,
              reason:
                order.type === 'SALE'
                  ? 'RETURN'
                  : 'ADJUSTMENT',
              referenceOrderId: order.id,
              createdById: userId,
            },
          });
        }
      }

      return tx.order.findUniqueOrThrow({
        where: { id },
      });
    });
  },
};
