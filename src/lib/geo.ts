import type { RoutePoint } from "../types";

type LocalPlace = RoutePoint & {
  aliases: readonly string[];
};

type NominatimResult = {
  display_name?: unknown;
  lat?: unknown;
  lon?: unknown;
};

type CachedPoint = {
  savedAt: number;
  point: RoutePoint;
};

const LOCAL_PLACES: readonly LocalPlace[] = [
  {
    label: "Красная площадь",
    lat: 55.75393,
    lng: 37.620795,
    aliases: ["красная площадь", "кремль", "московский кремль"],
  },
  {
    label: "Пушкинская площадь",
    lat: 55.76517,
    lng: 37.60542,
    aliases: ["пушкинская площадь", "пушкинская", "памятник пушкину"],
  },
  {
    label: "Парк Горького",
    lat: 55.729823,
    lng: 37.601256,
    aliases: ["парк горького", "горького", "цпкио", "парк культуры"],
  },
  {
    label: "ВДНХ",
    lat: 55.829878,
    lng: 37.633058,
    aliases: ["вднх", "выставка достижений народного хозяйства"],
  },
  {
    label: "Парк Сокольники",
    lat: 55.79478,
    lng: 37.67628,
    aliases: ["сокольники", "парк сокольники"],
  },
  {
    label: "Большой театр",
    lat: 55.760133,
    lng: 37.618648,
    aliases: ["большой театр", "театральная площадь"],
  },
  {
    label: "Москва-Сити",
    lat: 55.749012,
    lng: 37.539311,
    aliases: ["москва сити", "москва-сити", "деловой центр", "сити"],
  },
  {
    label: "Киевский вокзал",
    lat: 55.743634,
    lng: 37.565706,
    aliases: ["киевский вокзал", "киевская"],
  },
  {
    label: "Белорусский вокзал",
    lat: 55.776505,
    lng: 37.581403,
    aliases: ["белорусский вокзал", "белорусская"],
  },
  {
    label: "Лужники",
    lat: 55.715747,
    lng: 37.553894,
    aliases: ["лужники", "стадион лужники"],
  },
  {
    label: "Третьяковская галерея",
    lat: 55.741389,
    lng: 37.620864,
    aliases: ["третьяковская галерея", "третьяковка", "лаврушинский переулок"],
  },
  {
    label: "МГУ",
    lat: 55.703269,
    lng: 37.530994,
    aliases: ["мгу", "московский государственный университет", "воробьевы горы"],
  },
] as const;

export const DEFAULT_FROM: RoutePoint = {
  label: "Пушкинская площадь",
  lat: 55.76517,
  lng: 37.60542,
};

export const DEFAULT_TO: RoutePoint = {
  label: "Красная площадь",
  lat: 55.75393,
  lng: 37.620795,
};

const MIN_REQUEST_INTERVAL_MS = 1_100;
const REQUEST_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
const CACHE_PREFIX = "mvp-route:geocode:v1:";
const SAME_POINT_METERS = 30;

const memoryCache = new Map<string, CachedPoint>();
const inFlight = new Map<string, Promise<RoutePoint>>();
let requestQueue: Promise<void> = Promise.resolve();
let lastRequestStartedAt = 0;

function normalize(value: string): string {
  return value
    .trim()
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/g, "е")
    .replace(/[–—-]/g, " ")
    .replace(/\s+/g, " ");
}

function publicPoint(place: LocalPlace): RoutePoint {
  return { label: place.label, lat: place.lat, lng: place.lng };
}

function matchScore(place: LocalPlace, query: string): number {
  const values = [place.label, ...place.aliases].map(normalize);

  if (values.some((value) => value === query)) return 0;
  if (values.some((value) => value.startsWith(query))) return 1;
  if (values.some((value) => value.split(" ").some((word) => word.startsWith(query)))) return 2;
  if (values.some((value) => value.includes(query))) return 3;

  const queryWords = query.split(" ");
  if (values.some((value) => queryWords.every((word) => value.includes(word)))) return 4;
  return Number.POSITIVE_INFINITY;
}

/**
 * Returns only bundled Moscow places. It deliberately performs no network request,
 * so it is safe to call on every input event.
 */
export function suggestPlaces(query: string, limit = 5): RoutePoint[] {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery || limit <= 0) return [];

  return LOCAL_PLACES.map((place, index) => ({
    place,
    index,
    score: matchScore(place, normalizedQuery),
  }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((left, right) => left.score - right.score || left.index - right.index)
    .slice(0, Math.floor(limit))
    .map(({ place }) => publicPoint(place));
}

function exactLocalPlace(query: string): RoutePoint | null {
  const place = LOCAL_PLACES.find((candidate) =>
    [candidate.label, ...candidate.aliases].some((value) => normalize(value) === query),
  );
  return place ? publicPoint(place) : null;
}

function getStorage(): Storage | null {
  try {
    return typeof globalThis.localStorage === "undefined" ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

function isRoutePoint(value: unknown): value is RoutePoint {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RoutePoint>;
  return (
    typeof candidate.label === "string" &&
    typeof candidate.lat === "number" &&
    Number.isFinite(candidate.lat) &&
    candidate.lat >= -90 &&
    candidate.lat <= 90 &&
    typeof candidate.lng === "number" &&
    Number.isFinite(candidate.lng) &&
    candidate.lng >= -180 &&
    candidate.lng <= 180
  );
}

function readCache(key: string): RoutePoint | null {
  const now = Date.now();
  const memoryEntry = memoryCache.get(key);
  if (memoryEntry) {
    if (now - memoryEntry.savedAt <= CACHE_TTL_MS) return { ...memoryEntry.point };
    memoryCache.delete(key);
  }

  const storage = getStorage();
  if (!storage) return null;

  try {
    const raw = storage.getItem(`${CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedPoint>;
    if (
      typeof parsed.savedAt !== "number" ||
      now - parsed.savedAt > CACHE_TTL_MS ||
      !isRoutePoint(parsed.point)
    ) {
      storage.removeItem(`${CACHE_PREFIX}${key}`);
      return null;
    }

    const entry: CachedPoint = { savedAt: parsed.savedAt, point: { ...parsed.point } };
    memoryCache.set(key, entry);
    return { ...entry.point };
  } catch {
    return null;
  }
}

function writeCache(key: string, point: RoutePoint): void {
  const entry: CachedPoint = { savedAt: Date.now(), point: { ...point } };
  memoryCache.set(key, entry);

  try {
    getStorage()?.setItem(`${CACHE_PREFIX}${key}`, JSON.stringify(entry));
  } catch {
    // Storage can be disabled, full, or inaccessible in privacy mode. Memory cache remains useful.
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
}

function enqueueRequest<T>(request: () => Promise<T>): Promise<T> {
  const run = requestQueue.then(async () => {
    const waitMs = Math.max(0, MIN_REQUEST_INTERVAL_MS - (Date.now() - lastRequestStartedAt));
    if (waitMs > 0) await delay(waitMs);
    lastRequestStartedAt = Date.now();
    return request();
  });

  // A failed lookup must not poison the queue for later user attempts.
  requestQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function parseNominatimResult(payload: unknown, fallbackLabel: string): RoutePoint | null {
  if (!Array.isArray(payload) || payload.length === 0) return null;

  for (const rawResult of payload as NominatimResult[]) {
    const lat = typeof rawResult.lat === "string" ? Number(rawResult.lat) : Number.NaN;
    const lng = typeof rawResult.lon === "string" ? Number(rawResult.lon) : Number.NaN;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      continue;
    }

    const displayName = typeof rawResult.display_name === "string" ? rawResult.display_name.trim() : "";
    return { label: displayName || fallbackLabel, lat, lng };
  }

  throw new Error("Сервис поиска адресов вернул некорректный ответ. Попробуйте ещё раз.");
}

async function requestNominatim(query: string): Promise<RoutePoint> {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("q", query);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "5");
  url.searchParams.set("countrycodes", "ru");
  url.searchParams.set("accept-language", "ru");
  // Viewbox is a preference, not a hard boundary: users can still enter an address outside Moscow.
  url.searchParams.set("viewbox", "37.319,55.938,37.945,55.489");
  url.searchParams.set("bounded", "0");

  const controller = new AbortController();
  const timeout = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      if (response.status === 429) {
        throw new Error("Сервис поиска адресов временно перегружен. Попробуйте ещё раз через минуту.");
      }
      throw new Error("Сервис поиска адресов временно недоступен. Попробуйте ещё раз.");
    }

    const point = parseNominatimResult(await response.json(), query);
    if (!point) {
      throw new Error(`Адрес «${query}» не найден. Уточните улицу, номер дома и город.`);
    }
    return point;
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new Error("Поиск адреса занял слишком много времени. Проверьте интернет и попробуйте ещё раз.");
    }
    if (error instanceof Error && error.message.startsWith("Сервис поиска адресов")) throw error;
    if (error instanceof Error && error.message.startsWith("Адрес «")) throw error;
    throw new Error("Не удалось связаться с сервисом поиска адресов. Проверьте интернет и попробуйте ещё раз.");
  } finally {
    globalThis.clearTimeout(timeout);
  }
}

/**
 * Resolves an address only when explicitly called (for example, after a button click).
 * Nominatim requests are deduplicated, strictly sequential, and start at least 1.1 s apart.
 */
export async function geocodeAddress(query: string): Promise<RoutePoint> {
  const cleanQuery = query.trim().replace(/\s+/g, " ");
  const key = normalize(cleanQuery);
  if (!key) throw new Error("Введите адрес или выберите место из списка.");

  const local = exactLocalPlace(key);
  if (local) return local;

  const cached = readCache(key);
  if (cached) return cached;

  const existing = inFlight.get(key);
  if (existing) return existing;

  const lookup = enqueueRequest(() => requestNominatim(cleanQuery))
    .then((point) => {
      writeCache(key, point);
      return { ...point };
    })
    .finally(() => {
      inFlight.delete(key);
    });

  inFlight.set(key, lookup);
  return lookup;
}

function toRadians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** Returns true when both coordinates refer to effectively the same map point (within 30 m). */
export function samePoint(left: RoutePoint, right: RoutePoint): boolean {
  const earthRadiusMeters = 6_371_000;
  const deltaLat = toRadians(right.lat - left.lat);
  const deltaLng = toRadians(right.lng - left.lng);
  const leftLat = toRadians(left.lat);
  const rightLat = toRadians(right.lat);
  const haversine =
    Math.sin(deltaLat / 2) ** 2 +
    Math.cos(leftLat) * Math.cos(rightLat) * Math.sin(deltaLng / 2) ** 2;
  const distance = 2 * earthRadiusMeters * Math.asin(Math.min(1, Math.sqrt(haversine)));
  return distance <= SAME_POINT_METERS;
}
