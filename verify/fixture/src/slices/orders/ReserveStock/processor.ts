import type { SQLiteReactorOptions } from '@event-driven-io/emmett-sqlite';
import type { OrderPlaced } from '../OrdersEvents';
import { reservationStream } from './reservationStream';
import { handleReserveStock, type ReserveStockCommand } from './ReserveStockCommand';

export const processor: SQLiteReactorOptions<OrderPlaced> = {
  processorId: 'reservestock-automation',
  canHandle: ['OrderPlaced'],
  eachMessage: async (message) => {
    const command: ReserveStockCommand = {
      type: 'ReserveStock',
      data: { orderId: message.data.orderId, sku: message.data.sku },
      metadata: {
        correlation_id: message.metadata.correlation_id,
        causation_id: message.metadata.messageId,
      },
    };

    await handleReserveStock(reservationStream(message.data.orderId), command);
  },
};
