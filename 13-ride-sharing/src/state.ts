// The ride state machine in one place. The SQL takes the allowed source states from here, so the
// table and the database cannot drift apart.
export type Status = 'requested' | 'offered' | 'accepted' | 'picked_up' | 'completed' | 'cancelled';
export type Action = 'offer' | 'release' | 'accept' | 'pickup' | 'complete' | 'cancel';

export const TRANSITIONS: Record<Action, { from: Status[]; to: Status }> = {
  offer: { from: ['requested'], to: 'offered' },
  release: { from: ['offered'], to: 'requested' }, // decline or timeout: back to the queue
  accept: { from: ['offered'], to: 'accepted' },
  pickup: { from: ['accepted'], to: 'picked_up' },
  complete: { from: ['picked_up'], to: 'completed' },
  cancel: { from: ['requested', 'offered', 'accepted'], to: 'cancelled' }, // not once the rider is in the car
};

export const OPEN: Status[] = ['requested', 'offered'];
/** A driver in one of these states is busy. The unique partial index uses the same list. */
export const ACTIVE: Status[] = ['accepted', 'picked_up'];

export const canApply = (action: Action, status: Status) => TRANSITIONS[action].from.includes(status);
