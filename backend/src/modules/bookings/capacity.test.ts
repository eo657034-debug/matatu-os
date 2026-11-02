import assert from "node:assert/strict";
import test from "node:test";
import { calculateSegmentLoad, journeysOverlap } from "./capacity.js";

const stages = [
  { id: "stage-1", sequence: 1 }, // Nairobi CBD
  { id: "stage-2", sequence: 2 }, // Roysambu
  { id: "stage-3", sequence: 3 }, // Ruiru
  { id: "stage-4", sequence: 4 }  // Thika Town
];

test("journeysOverlap correctly detects segment overlaps", () => {
  // Disjoint intervals: [1, 2) and [2, 4) do not overlap
  assert.equal(journeysOverlap(1, 2, 2, 4), false);
  assert.equal(journeysOverlap(2, 4, 1, 2), false);

  // Overlapping intervals: [1, 3) and [2, 4) overlap on [2, 3)
  assert.equal(journeysOverlap(1, 3, 2, 4), true);

  // Contained intervals: [1, 4) contains [2, 3)
  assert.equal(journeysOverlap(1, 4, 2, 3), true);

  // Exact same interval
  assert.equal(journeysOverlap(2, 3, 2, 3), true);
});

test("calculates capacity per segment and allows booking vacated seats", () => {
  const capacity = 14;

  // 14 seats booked from CBD (stage 1) to Roysambu (stage 2)
  const activeBookings = [
    { seats: 14, fromStageId: "stage-1", toStageId: "stage-2" }
  ];

  // For the entire trip, segment 1->2 has 0 seats, but segments 2->3 and 3->4 have 14 seats available!
  const overall = calculateSegmentLoad({
    stages,
    capacity,
    activeBookings
  });

  assert.equal(overall.segmentLoads.length, 3);
  const seg0 = overall.segmentLoads[0];
  const seg1 = overall.segmentLoads[1];
  const seg2 = overall.segmentLoads[2];
  assert.ok(seg0 && seg1 && seg2);

  assert.equal(seg0.reservedSeats, 14);
  assert.equal(seg0.availableSeats, 0);

  assert.equal(seg1.reservedSeats, 0);
  assert.equal(seg1.availableSeats, 14);

  assert.equal(seg2.reservedSeats, 0);
  assert.equal(seg2.availableSeats, 14);

  // Candidate query: Passenger wants Roysambu (stage 2) to Thika (stage 4)
  const candidateRoysambuToThika = calculateSegmentLoad({
    stages,
    capacity,
    activeBookings,
    candidateFromStageId: "stage-2",
    candidateToStageId: "stage-4"
  });

  // Must have 14 seats available, not 0!
  assert.equal(candidateRoysambuToThika.minAvailableAcrossJourney, 14);
  assert.equal(candidateRoysambuToThika.maxReservedAcrossJourney, 0);

  // Candidate query: Passenger wants CBD (stage 1) to Ruiru (stage 3)
  const candidateCbdToRuiru = calculateSegmentLoad({
    stages,
    capacity,
    activeBookings,
    candidateFromStageId: "stage-1",
    candidateToStageId: "stage-3"
  });

  // CBD to Roysambu is full, so 0 seats available for CBD -> Ruiru
  assert.equal(candidateCbdToRuiru.minAvailableAcrossJourney, 0);
  assert.equal(candidateCbdToRuiru.maxReservedAcrossJourney, 14);
});

test("handles multiple partial overlapping bookings across a 14-seater matatu", () => {
  const capacity = 14;

  const activeBookings = [
    // 5 seats CBD -> Roysambu [1, 2)
    { seats: 5, fromStageId: "stage-1", toStageId: "stage-2" },
    // 8 seats CBD -> Thika [1, 4)
    { seats: 8, fromStageId: "stage-1", toStageId: "stage-4" },
    // 4 seats Roysambu -> Ruiru [2, 3)
    { seats: 4, fromStageId: "stage-2", toStageId: "stage-3" }
  ];

  // Segment 1->2 load: 5 + 8 = 13 seats (1 available)
  // Segment 2->3 load: 8 + 4 = 12 seats (2 available)
  // Segment 3->4 load: 8 seats (6 available)
  const load = calculateSegmentLoad({ stages, capacity, activeBookings });

  const load0 = load.segmentLoads[0];
  const load1 = load.segmentLoads[1];
  const load2 = load.segmentLoads[2];
  assert.ok(load0 && load1 && load2);

  assert.equal(load0.reservedSeats, 13);
  assert.equal(load0.availableSeats, 1);

  assert.equal(load1.reservedSeats, 12);
  assert.equal(load1.availableSeats, 2);

  assert.equal(load2.reservedSeats, 8);
  assert.equal(load2.availableSeats, 6);

  // Passenger requesting 2 seats from Ruiru (3) to Thika (4): should succeed (6 seats available)
  const ruiruToThika = calculateSegmentLoad({
    stages,
    capacity,
    activeBookings,
    candidateFromStageId: "stage-3",
    candidateToStageId: "stage-4"
  });
  assert.equal(ruiruToThika.minAvailableAcrossJourney, 6);

  // Passenger requesting 2 seats from CBD (1) to Roysambu (2): only 1 seat available
  const cbdToRoysambu = calculateSegmentLoad({
    stages,
    capacity,
    activeBookings,
    candidateFromStageId: "stage-1",
    candidateToStageId: "stage-2"
  });
  assert.equal(cbdToRoysambu.minAvailableAcrossJourney, 1);
});
