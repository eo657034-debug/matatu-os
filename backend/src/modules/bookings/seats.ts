import { journeysOverlap } from "./capacity.js";

export interface SeatStage {
  id: string;
  sequence: number;
}

export interface SeatBooking {
  fromStageId: string | null;
  toStageId: string | null;
  seats: number;
  seatNumbers: number[];
}

export interface SeatAvailability {
  availableSeatNumbers: number[];
  occupiedSeatNumbers: number[];
  unassignedSeats: number;
  availableSeats: number;
}

function bounds(booking: SeatBooking, stages: SeatStage[]) {
  const first = stages[0];
  const last = stages[stages.length - 1];
  if (!first || !last) return null;
  const sequences = new Map(stages.map((stage) => [stage.id, stage.sequence]));
  return {
    from: booking.fromStageId ? (sequences.get(booking.fromStageId) ?? first.sequence) : first.sequence,
    to: booking.toStageId ? (sequences.get(booking.toStageId) ?? last.sequence) : last.sequence
  };
}

export function seatAvailability(input: {
  capacity: number;
  stages: SeatStage[];
  bookings: SeatBooking[];
  fromStageId: string;
  toStageId: string;
}): SeatAvailability {
  const sortedStages = [...input.stages].sort((first, second) => first.sequence - second.sequence);
  const sequences = new Map(sortedStages.map((stage) => [stage.id, stage.sequence]));
  const candidateFrom = sequences.get(input.fromStageId);
  const candidateTo = sequences.get(input.toStageId);
  if (candidateFrom === undefined || candidateTo === undefined || candidateFrom >= candidateTo) {
    return { availableSeatNumbers: [], occupiedSeatNumbers: [], unassignedSeats: 0, availableSeats: 0 };
  }

  const occupied = new Set<number>();
  let unassignedSeats = 0;
  let reservedOnSegment = 0;
  for (const booking of input.bookings) {
    const bookingBounds = bounds(booking, sortedStages);
    if (!bookingBounds) continue;
    if (!journeysOverlap(candidateFrom, candidateTo, bookingBounds.from, bookingBounds.to)) continue;
    reservedOnSegment += booking.seats;
    if (booking.seatNumbers.length === 0) unassignedSeats += booking.seats;
    for (const seatNumber of booking.seatNumbers) occupied.add(seatNumber);
  }

  const availableSeatNumbers: number[] = [];
  for (let seatNumber = 1; seatNumber <= input.capacity; seatNumber += 1) {
    if (!occupied.has(seatNumber)) availableSeatNumbers.push(seatNumber);
  }

  return {
    availableSeatNumbers,
    occupiedSeatNumbers: [...occupied].sort((first, second) => first - second),
    unassignedSeats,
    availableSeats: Math.max(0, input.capacity - reservedOnSegment)
  };
}

export function chooseSeatNumbers(availableSeatNumbers: number[], count: number): number[] {
  return availableSeatNumbers.slice(0, count);
}

export function validateSeatNumbers(seatNumbers: number[], capacity: number, availableSeatNumbers: number[]): string | null {
  if (new Set(seatNumbers).size !== seatNumbers.length) return "Seat numbers must be unique within a booking";
  if (seatNumbers.some((seatNumber) => !Number.isInteger(seatNumber) || seatNumber < 1 || seatNumber > capacity)) {
    return `Seat numbers must be between 1 and ${capacity}`;
  }
  const available = new Set(availableSeatNumbers);
  if (seatNumbers.some((seatNumber) => !available.has(seatNumber))) return "One or more selected seats are already taken for this journey";
  return null;
}
