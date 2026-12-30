import { CommandHandler, type Command } from '@event-driven-io/emmett';
import { eventStore } from '../../../common/eventStore';
import type { OrdersEvents } from '../OrdersEvents';

export type SetReservationHoldCommand = Command<
  'SetReservationHold',
  { orderId: string; held: boolean },
  { correlation_id?: string; causation_id?: string }
>;

export type SetReservationHoldState = { held: boolean };

export const initialState = (): SetReservationHoldState => ({ held: false });

export const evolve = (state: SetReservationHoldState, event: OrdersEvents): SetReservationHoldState => {
  switch (event.type) {
    case 'ReservationHoldSet':
      return { held: event.data.held };
    default:
      return state;
  }
};

export const decide = (command: SetReservationHoldCommand, state: SetReservationHoldState): OrdersEvents[] => {
  if (state.held === command.data.held) return [];

  return [
    {
      type: 'ReservationHoldSet',
      data: { orderId: command.data.orderId, held: command.data.held },
      metadata: {
        correlation_id: command.metadata?.correlation_id,
        causation_id: command.metadata?.causation_id,
      },
    },
  ];
};

const handle = CommandHandler<SetReservationHoldState, OrdersEvents>({ evolve, initialState });

export const handleSetReservationHold = async (
  id: string,
  command: SetReservationHoldCommand,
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
