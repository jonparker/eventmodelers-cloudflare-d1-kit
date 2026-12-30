import { CommandHandler, EmmettError, type Command } from '@event-driven-io/emmett';
import { eventStore } from '../../../common/eventStore';
import type { OrdersEvents } from '../OrdersEvents';

export type AddItemCommand = Command<
  'AddItem',
  { orderId: string; itemId: string },
  { correlation_id?: string; causation_id?: string }
>;

export type AddItemState = { placed: boolean; itemCount: number };

export const initialState = (): AddItemState => ({ placed: false, itemCount: 0 });

export const evolve = (state: AddItemState, event: OrdersEvents): AddItemState => {
  switch (event.type) {
    case 'OrderPlaced':
      return { ...state, placed: true };
    case 'ItemAdded':
      return { ...state, itemCount: state.itemCount + 1 };
    default:
      return state;
  }
};

export const decide = (command: AddItemCommand, state: AddItemState): OrdersEvents[] => {
  if (!state.placed) throw new EmmettError({ errorCode: 409, message: 'Order was not placed' });
  // The suite races more requests than this at one order, so a lost update would exceed the limit.
  if (state.itemCount >= 5)
    throw new EmmettError({ errorCode: 409, message: 'An order holds at most 5 items' });

  return [
    {
      type: 'ItemAdded',
      data: { orderId: command.data.orderId, itemId: command.data.itemId },
      metadata: {
        correlation_id: command.metadata?.correlation_id,
        causation_id: command.metadata?.causation_id,
      },
    },
  ];
};

const handle = CommandHandler<AddItemState, OrdersEvents>({ evolve, initialState });

export const handleAddItem = async (
  id: string,
  command: AddItemCommand,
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
