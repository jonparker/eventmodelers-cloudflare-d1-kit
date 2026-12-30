import type { Event } from '@event-driven-io/emmett';

type CommonMeta = {
  correlation_id?: string;
  causation_id?: string;
  userId?: string;
};

export type OrderPlaced = Event<'OrderPlaced', { orderId: string; sku: string }, CommonMeta>;
export type ItemAdded = Event<'ItemAdded', { orderId: string; itemId: string }, CommonMeta>;
export type ReservationHoldSet = Event<
  'ReservationHoldSet',
  { orderId: string; held: boolean },
  CommonMeta
>;
export type StockReserved = Event<'StockReserved', { orderId: string; sku: string }, CommonMeta>;

export type OrdersEvents = OrderPlaced | ItemAdded | ReservationHoldSet | StockReserved;
