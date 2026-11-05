import assert from "node:assert/strict";
import test from "node:test";
import { seatAvailability, chooseSeatNumbers, validateSeatNumbers } from "./seats.js";

const stages = [
  { id: "stage-1", sequence: 1 },
  { id: "stage-2", sequence: 2 },
  { id: "stage-3", sequence: 3 },
  { id: "stage-4", sequence: 4 }
];

test("seat availability respects segment overlap", () => {
  const availability = seatAvailability({
    capacity: 4,
    stages,
    bookings: [
      { fromStageId: "stage-1", toStageId: "stage-2", seats: 1, seatNumbers: [1] },
      { fromStageId: "stage-2", toStageId: "stage-4", seats: 1, seatNumbers: [2] }
    ],
    fromStageId: "stage-1",
    toStageId: "stage-2"
  });

  assert.deepEqual(availability.availableSeatNumbers, [2, 3, 4]);
  assert.deepEqual(availability.occupiedSeatNumbers, [1]);
  assert.equal(availability.availableSeats, 3);
  assert.equal(availability.unassignedSeats, 0);
});

test("seats freed at a later stage become available for that segment", () => {
  const availability = seatAvailability({
    capacity: 2,
    stages,
    bookings: [{ fromStageId: "stage-1", toStageId: "stage-2", seats: 2, seatNumbers: [1, 2] }],
    fromStageId: "stage-2",
    toStageId: "stage-4"
  });

  assert.deepEqual(availability.availableSeatNumbers, [1, 2]);
  assert.equal(availability.availableSeats, 2);
});

test("bookings without seat numbers reduce availability and are counted as unassigned", () => {
  const availability = seatAvailability({
    capacity: 14,
    stages,
    bookings: [{ fromStageId: "stage-1", toStageId: "stage-4", seats: 3, seatNumbers: [] }],
    fromStageId: "stage-1",
    toStageId: "stage-4"
  });

  assert.equal(availability.availableSeats, 11);
  assert.equal(availability.unassignedSeats, 3);
  assert.equal(availability.availableSeatNumbers.length, 14);
});

test("auto-assignment returns the lowest free seat numbers", () => {
  const availability = seatAvailability({
    capacity: 5,
    stages,
    bookings: [{ fromStageId: "stage-1", toStageId: "stage-4", seats: 1, seatNumbers: [2] }],
    fromStageId: "stage-1",
    toStageId: "stage-4"
  });

  assert.deepEqual(chooseSeatNumbers(availability.availableSeatNumbers, 3), [1, 3, 4]);
});

test("seat selection rejects duplicates, out-of-range numbers, and taken seats", () => {
  assert.equal(validateSeatNumbers([1, 1], 4, [1, 2, 3, 4]), "Seat numbers must be unique within a booking");
  assert.equal(validateSeatNumbers([0], 4, [1, 2, 3, 4]), "Seat numbers must be between 1 and 4");
  assert.equal(validateSeatNumbers([5], 4, [1, 2, 3, 4]), "Seat numbers must be between 1 and 4");
  assert.equal(validateSeatNumbers([2], 4, [1, 3, 4]), "One or more selected seats are already taken for this journey");
  assert.equal(validateSeatNumbers([2, 3], 4, [1, 2, 3, 4]), null);
});

test("an invalid or reversed candidate segment has no availability", () => {
  const availability = seatAvailability({
    capacity: 14,
    stages,
    bookings: [],
    fromStageId: "stage-4",
    toStageId: "stage-1"
  });

  assert.deepEqual(availability.availableSeatNumbers, []);
  assert.equal(availability.availableSeats, 0);
});
