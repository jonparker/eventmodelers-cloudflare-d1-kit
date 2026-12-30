import { DeciderSpecification } from '@event-driven-io/emmett';
import { describe, it } from 'vitest';
import { decide, evolve, initialState, type ReserveStockCommand } from './ReserveStockCommand';

const given = DeciderSpecification.for({ decide, evolve, initialState });

const data = { orderId: 'order-1', sku: 'sku-1' };
const command: ReserveStockCommand = { type: 'ReserveStock', data, metadata: {} };

describe('ReserveStock', () => {
  it('reserves stock for an order', () =>
    given([])
      .when(command)
      .then([{ type: 'StockReserved', data, metadata: {} }]));

  it('does nothing when stock is already reserved', () =>
    given([{ type: 'StockReserved', data, metadata: {} }])
      .when(command)
      .thenNothingHappened());
});
