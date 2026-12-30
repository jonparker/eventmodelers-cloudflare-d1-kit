import { CommandHandler, EmmettError, type Command } from '@event-driven-io/emmett';
import { eventStore } from '../../../common/eventStore';
import type { OrdersEvents } from '../OrdersEvents';

export type ReserveStockCommand = Command<
  'ReserveStock',
  { orderId: string; sku: string },
  { correlation_id?: string; causation_id?: string }
>;

export type ReserveStockState = { held: boolean; reserved: boolean };

export const initialState = (): ReserveStockState => ({ held: false, reserved: false });

export const evolve = (state: ReserveStockState, event: OrdersEvents): ReserveStockState => {
  switch (event.type) {
    case 'ReservationHoldSet':
      return { ...state, held: event.data.held };
    case 'StockReserved':
      return { ...state, reserved: true };
    default:
      return state;
  }
};

export const decide = (command: ReserveStockCommand, state: ReserveStockState): OrdersEvents[] => {
  if (state.reserved) return [];
  // Lets the suite make this automation fail on demand, then recover once the hold is released.
  if (state.held) throw new EmmettError({ errorCode: 409, message: 'Reservation is on hold' });

  return [
    {
      type: 'StockReserved',
      data: { orderId: command.data.orderId, sku: command.data.sku },
      metadata: {
        correlation_id: command.metadata?.correlation_id,
        causation_id: command.metadata?.causation_id,
      },
    },
  ];
};

const handle = CommandHandler<ReserveStockState, OrdersEvents>({ evolve, initialState });

export const handleReserveStock = async (
  id: string,
  command: ReserveStockCommand,
  expectedStreamVersion?: bigint,
) => {
  const { nextExpectedStreamVersion, lastEventGlobalPosition } = await handle(
    eventStore,
    id,
    (state) => decide(command, state),
    expectedStreamVersion === undefined ? undefined : { expectedStreamVersion },
  );
  return { nextExpectedStreamVersion, lastEventGlobalPosition };
};
