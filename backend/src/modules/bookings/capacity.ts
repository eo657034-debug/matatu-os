export interface RouteStage {
  id: string;
  sequence: number;
}

export interface ActiveBooking {
  seats: number;
  fromStageId?: string | null;
  toStageId?: string | null;
}

export interface StageSegmentLoad {
  fromSequence: number;
  toSequence: number;
  fromStageId: string;
  toStageId: string;
  reservedSeats: number;
  availableSeats: number;
}

/**
 * Determines whether two stage sequences overlap along a route journey.
 * A journey occupies stages in the half-open interval [fromSeq, toSeq).
 * E.g., from stage 1 to 2 only occupies segment 1->2. At stage 2, the seat is vacated.
 */
export function journeysOverlap(
  aFromSeq: number,
  aToSeq: number,
  bFromSeq: number,
  bToSeq: number
): boolean {
  return aFromSeq < bToSeq && bFromSeq < aToSeq;
}

/**
 * Calculates maximum seat load and available capacity across relevant segments.
 * If candidateFromStageId and candidateToStageId are supplied, calculates the available
 * seats strictly over the segments needed by that candidate journey.
 */
export function calculateSegmentLoad(params: {
  stages: RouteStage[];
  capacity: number;
  activeBookings: ActiveBooking[];
  candidateFromStageId?: string | undefined;
  candidateToStageId?: string | undefined;
}): {
  maxReservedAcrossJourney: number;
  minAvailableAcrossJourney: number;
  segmentLoads: StageSegmentLoad[];
} {
  const { stages, capacity, activeBookings, candidateFromStageId, candidateToStageId } = params;

  // Sort stages by sequence ascending
  const sortedStages = [...stages].sort((a, b) => a.sequence - b.sequence);
  const stageMap = new Map(sortedStages.map((s) => [s.id, s.sequence]));

  // Minimum 2 stages required to have segments
  const firstStage = sortedStages[0];
  const lastStage = sortedStages[sortedStages.length - 1];

  if (sortedStages.length < 2 || !firstStage || !lastStage) {
    const totalReserved = activeBookings.reduce((sum, b) => sum + b.seats, 0);
    return {
      maxReservedAcrossJourney: totalReserved,
      minAvailableAcrossJourney: Math.max(0, capacity - totalReserved),
      segmentLoads: []
    };
  }

  // Pre-calculate segments between consecutive stages
  // Segment index i corresponds to [sortedStages[i], sortedStages[i + 1])
  const segmentLoads: StageSegmentLoad[] = [];
  for (let i = 0; i < sortedStages.length - 1; i++) {
    const fromStage = sortedStages[i];
    const toStage = sortedStages[i + 1];
    if (!fromStage || !toStage) continue;

    let segmentReserved = 0;
    for (const booking of activeBookings) {
      // If booking doesn't specify stages, assume it occupies the entire route
      const bFromSeq = booking.fromStageId ? (stageMap.get(booking.fromStageId) ?? firstStage.sequence) : firstStage.sequence;
      const bToSeq = booking.toStageId ? (stageMap.get(booking.toStageId) ?? lastStage.sequence) : lastStage.sequence;

      if (journeysOverlap(fromStage.sequence, toStage.sequence, bFromSeq, bToSeq)) {
        segmentReserved += booking.seats;
      }
    }

    segmentLoads.push({
      fromSequence: fromStage.sequence,
      toSequence: toStage.sequence,
      fromStageId: fromStage.id,
      toStageId: toStage.id,
      reservedSeats: segmentReserved,
      availableSeats: Math.max(0, capacity - segmentReserved)
    });
  }

  // If candidate journey bounds are provided, evaluate only segments traversed by candidate
  let relevantSegments = segmentLoads;
  if (candidateFromStageId && candidateToStageId) {
    const candFromSeq = stageMap.get(candidateFromStageId);
    const candToSeq = stageMap.get(candidateToStageId);

    if (candFromSeq !== undefined && candToSeq !== undefined && candFromSeq < candToSeq) {
      relevantSegments = segmentLoads.filter((seg) =>
        journeysOverlap(seg.fromSequence, seg.toSequence, candFromSeq, candToSeq)
      );
    }
  }

  const maxReservedAcrossJourney = relevantSegments.length > 0
    ? Math.max(...relevantSegments.map((s) => s.reservedSeats))
    : activeBookings.reduce((sum, b) => sum + b.seats, 0);

  const minAvailableAcrossJourney = Math.max(0, capacity - maxReservedAcrossJourney);

  return {
    maxReservedAcrossJourney,
    minAvailableAcrossJourney,
    segmentLoads
  };
}
