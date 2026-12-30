// Reservations live in their own stream, so the automation never competes with requests for the order's stream.
export const reservationStream = (orderId: string) => `reservation-${orderId}`;
