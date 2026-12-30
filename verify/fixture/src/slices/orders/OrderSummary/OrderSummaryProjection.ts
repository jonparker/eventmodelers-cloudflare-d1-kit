import type { ReadEvent } from '@event-driven-io/emmett';
import {
  pongoMultiStreamProjection,
  type SQLiteReadEventMetadata,
} from '@event-driven-io/emmett-sqlite';
import { pongoSchema } from '@event-driven-io/pongo';
import type { ItemAdded, OrderPlaced, StockReserved } from '../OrdersEvents';

export type OrderSummaryReadModel = {
  _id: string;
  orderId: string;
  sku: string;
  itemIds: string[];
  // Counted, not a flag, so the suite can tell a reservation made twice from one made once.
  reservationCount: number;
};

export const orderSummaryCollection =
  pongoSchema.collection<OrderSummaryReadModel>('orderSummary');

type OrderSummaryEvents = OrderPlaced | ItemAdded | StockReserved;

export const evolve = (
  document: OrderSummaryReadModel | null,
  { type, data }: ReadEvent<OrderSummaryEvents, SQLiteReadEventMetadata>,
): OrderSummaryReadModel | null => {
  switch (type) {
    case 'OrderPlaced':
      return {
        _id: data.orderId,
        orderId: data.orderId,
        sku: data.sku,
        itemIds: [],
        reservationCount: 0,
      };
    case 'ItemAdded':
      if (document === null) return null;
      return { ...document, itemIds: [...document.itemIds, data.itemId] };
    case 'StockReserved':
      if (document === null) return null;
      return { ...document, reservationCount: document.reservationCount + 1 };
  }
};

export const orderSummaryProjection = pongoMultiStreamProjection({
  collectionName: orderSummaryCollection.tableName,
  collectionOptions: { definition: orderSummaryCollection },
  getDocumentId: (event) => event.data.orderId,
  evolve,
  canHandle: ['OrderPlaced', 'ItemAdded', 'StockReserved'],
});
