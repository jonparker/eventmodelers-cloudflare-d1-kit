import { CommandHandler, EmmettError, type Command } from '@event-driven-io/emmett';
import { eventStore } from '../../../common/eventStore';
import type { OrdersEvents } from '../OrdersEvents';

export type PlaceOrderCommand = Command<
  'PlaceOrder',
  { orderId: string; sku: string },
  { correlation_id?: string; causation_id?: string }
>;

export type PlaceOrderState = { placed: boolean };

export const initialState = (): PlaceOrderState => ({ placed: false });

export const evolve = (state: PlaceOrderState, event: OrdersEvents): PlaceOrderState => {
  switch (event.type) {
    case 'OrderPlaced':
      return { placed: true };
    default:
      return state;
  }
};

export const decide = (command: PlaceOrderCommand, state: PlaceOrderState): OrdersEvents[] => {
  if (state.placed) throw new EmmettError({ errorCode: 409, message: 'Order was already placed' });

  return [
    {
      type: 'OrderPlaced',
      data: { orderId: command.data.orderId, sku: command.data.sku },
      metadata: {
        correlation_id: command.metadata?.correlation_id,
        causation_id: command.metadata?.causation_id,
      },
    },
  ];
};

const handle = CommandHandler<PlaceOrderState, OrdersEvents>({ evolve, initialState });

export const handlePlaceOrder = async (
  id: string,
  command: PlaceOrderCommand,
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
