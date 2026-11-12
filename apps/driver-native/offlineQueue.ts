import AsyncStorage from "@react-native-async-storage/async-storage";

export interface QueuedBreadcrumb {
  clientEventId: string;
  latitude: number;
  longitude: number;
  accuracyM?: number;
  recordedAt: string;
}

export interface DutyContext {
  saccoId: string;
  tripId: string;
}

const DUTY_KEY = "matatu-gps:duty";
const queueKey = (tripId: string) => `matatu-gps:queue:${tripId}`;

const MAX_PER_TRIP = 500;
const BATCH_SIZE = 100;

// AsyncStorage has no transactions, and the background task shares the store with
// the foreground app. Chain every write so an append can never be clobbered.
let writeChain: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const run = writeChain.then(work, work);
  writeChain = run.catch(() => undefined);
  return run;
}

async function readQueue(tripId: string): Promise<QueuedBreadcrumb[]> {
  try {
    const raw = await AsyncStorage.getItem(queueKey(tripId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is QueuedBreadcrumb =>
      typeof item === "object" && item !== null &&
      typeof (item as QueuedBreadcrumb).clientEventId === "string" &&
      typeof (item as QueuedBreadcrumb).latitude === "number" &&
      typeof (item as QueuedBreadcrumb).longitude === "number" &&
      typeof (item as QueuedBreadcrumb).recordedAt === "string"
    );
  } catch {
    return [];
  }
}

export async function saveDuty(duty: DutyContext): Promise<void> {
  try {
    await AsyncStorage.setItem(DUTY_KEY, JSON.stringify(duty));
  } catch {
    // Without storage the queue still works for the life of this process.
  }
}

export async function loadDuty(): Promise<DutyContext | null> {
  try {
    const raw = await AsyncStorage.getItem(DUTY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DutyContext>;
    if (typeof parsed?.saccoId !== "string" || typeof parsed?.tripId !== "string") return null;
    if (!parsed.saccoId || !parsed.tripId) return null;
    return { saccoId: parsed.saccoId, tripId: parsed.tripId };
  } catch {
    return null;
  }
}

export async function clearDuty(): Promise<void> {
  try {
    await AsyncStorage.removeItem(DUTY_KEY);
  } catch {
    // Nothing to clean up.
  }
}

export async function enqueueBreadcrumb(tripId: string, breadcrumb: QueuedBreadcrumb): Promise<void> {
  await serial(async () => {
    const queue = await readQueue(tripId);
    if (queue.some(item => item.clientEventId === breadcrumb.clientEventId)) return;
    queue.push(breadcrumb);
    const bounded = queue.length > MAX_PER_TRIP ? queue.slice(queue.length - MAX_PER_TRIP) : queue;
    await AsyncStorage.setItem(queueKey(tripId), JSON.stringify(bounded));
  }).catch(() => undefined);
}

export async function listQueued(tripId: string, limit = BATCH_SIZE): Promise<QueuedBreadcrumb[]> {
  return (await readQueue(tripId)).slice(0, limit);
}

export async function countQueued(tripId: string): Promise<number> {
  return (await readQueue(tripId)).length;
}

export async function removeQueued(tripId: string, clientEventIds: string[]): Promise<void> {
  if (!clientEventIds.length) return;
  await serial(async () => {
    const drop = new Set(clientEventIds);
    const remaining = (await readQueue(tripId)).filter(item => !drop.has(item.clientEventId));
    if (remaining.length) await AsyncStorage.setItem(queueKey(tripId), JSON.stringify(remaining));
    else await AsyncStorage.removeItem(queueKey(tripId));
  }).catch(() => undefined);
}

export async function purgeTripQueue(tripId: string): Promise<void> {
  await serial(async () => {
    await AsyncStorage.removeItem(queueKey(tripId));
  }).catch(() => undefined);
}

/**
 * Uploads saved points in bounded batches. `send` must throw when the upload
 * fails so the remaining points stay stored until the next attempt.
 */
export async function flushQueue(tripId: string, send: (items: QueuedBreadcrumb[]) => Promise<void>): Promise<{ sent: number; remaining: number }> {
  let sent = 0;
  for (let batch = 0; batch < 5; batch += 1) {
    const items = await listQueued(tripId);
    if (!items.length) break;
    try {
      await send(items);
    } catch {
      break;
    }
    await removeQueued(tripId, items.map(item => item.clientEventId));
    sent += items.length;
    if (items.length < BATCH_SIZE) break;
  }
  return { sent, remaining: await countQueued(tripId) };
}
