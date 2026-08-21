import type { ModeId, RouteOption, RoutePlan, RoutePoint } from "../types";

type LatLng = Pick<RoutePoint, "lat" | "lng">;

/** Profiles used only to obtain a line which follows the street network. */
export type GeometryProfile = "foot" | "car" | "bike";

/**
 * An injectable geometry source keeps the planning maths testable without the
 * network. Production callers normally use the default FOSSGIS source.
 */
export type GeometryProvider = (
  profile: GeometryProfile,
  from: RoutePoint,
  to: RoutePoint,
) => Promise<Array<[number, number]> | null>;

export type BuildRoutePlanOptions = {
  geometryProvider?: GeometryProvider;
};

const EARTH_RADIUS_KM = 6_371.0088;
const PUBLIC_REQUEST_INTERVAL_MS = 1_100;
const PUBLIC_REQUEST_TIMEOUT_MS = 5_000;

const GEOMETRY_ENDPOINTS: Record<GeometryProfile, string> = {
  foot: "https://routing.openstreetmap.de/routed-foot/route/v1/driving",
  car: "https://routing.openstreetmap.de/routed-car/route/v1/driving",
  bike: "https://routing.openstreetmap.de/routed-bike/route/v1/driving",
};

let publicRequestTail: Promise<void> = Promise.resolve();
let nextPublicRequestAt = 0;

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Great-circle distance between two coordinates, in kilometres. */
export function haversineKm(from: LatLng, to: LatLng): number {
  return haversineDistanceKm(from.lat, from.lng, to.lat, to.lng);
}

/** Numeric form of {@link haversineKm}, convenient for polyline calculations. */
export function haversineDistanceKm(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
): number {
  const latDelta = toRadians(toLat - fromLat);
  const lngDelta = toRadians(toLng - fromLng);
  const fromLatRad = toRadians(fromLat);
  const toLatRad = toRadians(toLat);
  const haversine =
    Math.sin(latDelta / 2) ** 2 +
    Math.cos(fromLatRad) * Math.cos(toLatRad) * Math.sin(lngDelta / 2) ** 2;

  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

/** Length of a Leaflet-style [latitude, longitude] polyline. */
export function pathDistanceKm(path: ReadonlyArray<readonly [number, number]>): number {
  let distance = 0;
  for (let index = 1; index < path.length; index += 1) {
    const previous = path[index - 1];
    const current = path[index];
    if (previous && current) {
      distance += haversineDistanceKm(previous[0], previous[1], current[0], current[1]);
    }
  }
  return distance;
}

/**
 * Produces a deterministic fallback line. `bend = 0` is straight; positive
 * and negative values bow to opposite sides so the three choices remain
 * distinguishable when the routing service is unavailable.
 */
export function createFallbackPath(
  from: RoutePoint,
  to: RoutePoint,
  bend = 0,
  segments = 16,
): Array<[number, number]> {
  const segmentCount = Math.max(1, Math.floor(segments));
  const middleLat = (from.lat + to.lat) / 2;
  const longitudeKm = Math.max(0.01, 111.32 * Math.cos(toRadians(middleLat)));
  const deltaXKm = (to.lng - from.lng) * longitudeKm;
  const deltaYKm = (to.lat - from.lat) * 110.574;
  const directDistanceKm = Math.hypot(deltaXKm, deltaYKm);

  let controlLat = middleLat;
  let controlLng = (from.lng + to.lng) / 2;

  if (directDistanceKm > 0 && bend !== 0) {
    const offsetKm = Math.min(2.5, Math.max(0.03, directDistanceKm * Math.abs(bend)));
    const direction = Math.sign(bend);
    const perpendicularX = (-deltaYKm / directDistanceKm) * offsetKm * direction;
    const perpendicularY = (deltaXKm / directDistanceKm) * offsetKm * direction;
    controlLat += perpendicularY / 110.574;
    controlLng += perpendicularX / longitudeKm;
  }

  const result: Array<[number, number]> = [];
  for (let index = 0; index <= segmentCount; index += 1) {
    const t = index / segmentCount;
    const inverse = 1 - t;
    const lat = inverse * inverse * from.lat + 2 * inverse * t * controlLat + t * t * to.lat;
    const lng = inverse * inverse * from.lng + 2 * inverse * t * controlLng + t * t * to.lng;
    result.push([lat, lng]);
  }

  return result;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, milliseconds));
}

/**
 * Serialises every request to the shared public service and spaces request
 * starts by at least 1.1 seconds, including requests from concurrent plans.
 */
async function withPublicRateLimit<T>(request: () => Promise<T>): Promise<T> {
  const previous = publicRequestTail;
  let release: (() => void) | undefined;
  publicRequestTail = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous;
  try {
    const pauseMs = Math.max(0, nextPublicRequestAt - Date.now());
    if (pauseMs > 0) {
      await wait(pauseMs);
    }
    nextPublicRequestAt = Date.now() + PUBLIC_REQUEST_INTERVAL_MS;
    return await request();
  } finally {
    release?.();
  }
}

type OsrmGeometry = {
  coordinates?: unknown;
  type?: unknown;
};

type OsrmResponse = {
  code?: unknown;
  routes?: Array<{ geometry?: OsrmGeometry }>;
};

function parseGeometry(payload: OsrmResponse): Array<[number, number]> | null {
  const geometry = payload.routes?.[0]?.geometry;
  if (payload.code !== "Ok" || geometry?.type !== "LineString" || !Array.isArray(geometry.coordinates)) {
    return null;
  }

  const path: Array<[number, number]> = [];
  for (const coordinate of geometry.coordinates) {
    if (
      !Array.isArray(coordinate) ||
      coordinate.length < 2 ||
      typeof coordinate[0] !== "number" ||
      typeof coordinate[1] !== "number" ||
      !Number.isFinite(coordinate[0]) ||
      !Number.isFinite(coordinate[1]) ||
      coordinate[0] < -180 ||
      coordinate[0] > 180 ||
      coordinate[1] < -90 ||
      coordinate[1] > 90
    ) {
      return null;
    }
    // GeoJSON is [longitude, latitude]; Leaflet expects [latitude, longitude].
    path.push([coordinate[1], coordinate[0]]);
  }

  return path.length >= 2 ? path : null;
}

async function fetchPublicGeometry(
  profile: GeometryProfile,
  from: RoutePoint,
  to: RoutePoint,
): Promise<Array<[number, number]> | null> {
  return withPublicRateLimit(async () => {
    const controller = new AbortController();
    const timeout = globalThis.setTimeout(() => controller.abort(), PUBLIC_REQUEST_TIMEOUT_MS);
    const coordinates = `${from.lng},${from.lat};${to.lng},${to.lat}`;
    const query = new URLSearchParams({
      alternatives: "false",
      annotations: "false",
      geometries: "geojson",
      overview: "full",
      steps: "false",
    });

    try {
      // This endpoint is used only for geometry. Its duration is deliberately
      // ignored because all user-facing times below are labelled estimates.
      const response = await fetch(`${GEOMETRY_ENDPOINTS[profile]}/${coordinates}?${query}`, {
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      return parseGeometry((await response.json()) as OsrmResponse);
    } catch {
      return null;
    } finally {
      globalThis.clearTimeout(timeout);
    }
  });
}

function validatePoint(point: RoutePoint, name: string): void {
  if (!point || !point.label.trim()) {
    throw new TypeError(`${name}: укажите название точки`);
  }
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) {
    throw new TypeError(`${name}: координаты должны быть числами`);
  }
  if (point.lat < -90 || point.lat > 90 || point.lng < -180 || point.lng > 180) {
    throw new RangeError(`${name}: координаты вне допустимого диапазона`);
  }
}

function roundDistance(distanceKm: number): number {
  return Math.round(distanceKm * 10) / 10;
}

function estimatedDuration(distanceKm: number, speedKmH: number, fixedMinutes: number): number {
  if (distanceKm < 0.01) {
    return 0;
  }
  return Math.max(1, Math.ceil((distanceKm / speedKmH) * 60 + fixedMinutes));
}

function statusFor(hasLiveGeometry: boolean): Pick<RouteOption, "status" | "statusLabel"> {
  return hasLiveGeometry
    ? {
        status: "live-geometry",
        statusLabel: "Геометрия OSRM · время и цена — оценка",
      }
    : {
        status: "estimate",
        statusLabel: "Приблизительный маршрут · время и цена — оценка",
      };
}

function buildOption(
  id: ModeId,
  title: string,
  path: Array<[number, number]>,
  hasLiveGeometry: boolean,
): RouteOption {
  const rawDistanceKm = pathDistanceKm(path);
  const distanceKm = roundDistance(rawDistanceKm);
  const status = statusFor(hasLiveGeometry);

  if (id === "walk") {
    return {
      id,
      title,
      distanceKm,
      durationMin: estimatedDuration(rawDistanceKm, 4.8, 0),
      costLabel: "Бесплатно",
      ...status,
      path,
      detail:
        "Время — оценка при средней скорости 4,8 км/ч. Погода, переходы и доступность тротуаров не учтены.",
    };
  }

  if (id === "transit") {
    return {
      id,
      title,
      distanceKm,
      durationMin: estimatedDuration(rawDistanceKm, 22, 12),
      costLabel: "≈ 75 ₽ · оценка",
      ...status,
      path,
      detail:
        "Оценка включает 8 минут ожидания и 4 минуты на подход. Это не маршрут по живому расписанию: остановки, пересадки и прибытия не проверяются.",
    };
  }

  const durationMin = estimatedDuration(rawDistanceKm, 15, 3);
  const estimatedCost = Math.max(90, Math.ceil((45 + durationMin * 7) / 10) * 10);
  return {
    id,
    title,
    distanceKm,
    durationMin,
    costLabel: `≈ ${estimatedCost} ₽ · оценка`,
    ...status,
    path,
    detail:
      "Время включает 3 минуты на начало аренды и среднюю скорость 15 км/ч. Наличие, заряд и доступность прокатных самокатов не проверяются.",
  };
}

const FALLBACK_BENDS: Record<ModeId, number> = {
  walk: 0,
  transit: 0.12,
  scooter: -0.09,
};

const PROFILE_BY_MODE: Record<ModeId, GeometryProfile> = {
  walk: "foot",
  transit: "car",
  scooter: "bike",
};

const TITLE_BY_MODE: Record<ModeId, string> = {
  walk: "Пешком",
  transit: "Общественный транспорт",
  scooter: "Прокатный самокат",
};

/**
 * Builds all three comparable options. Geometry lookups are intentionally
 * awaited one by one; any timeout, malformed response or provider failure is
 * replaced with a deterministic local polyline.
 */
export async function buildRoutePlan(
  from: RoutePoint,
  to: RoutePoint,
  options: BuildRoutePlanOptions = {},
): Promise<RoutePlan> {
  validatePoint(from, "Точка А");
  validatePoint(to, "Точка Б");

  const provider = options.geometryProvider ?? fetchPublicGeometry;
  const modes: ModeId[] = ["walk", "transit", "scooter"];
  const routeOptions: RouteOption[] = [];
  let usedFallback = false;

  // Do not turn this into Promise.all: the public service requires sequential,
  // rate-limited requests and custom providers benefit from the same ordering.
  for (const mode of modes) {
    let livePath: Array<[number, number]> | null = null;
    try {
      livePath = await provider(PROFILE_BY_MODE[mode], from, to);
      if (livePath && !isValidPath(livePath)) {
        livePath = null;
      }
    } catch {
      livePath = null;
    }

    const hasLiveGeometry = livePath !== null;
    const path = livePath ?? createFallbackPath(from, to, FALLBACK_BENDS[mode]);
    usedFallback ||= !hasLiveGeometry;
    routeOptions.push(buildOption(mode, TITLE_BY_MODE[mode], path, hasLiveGeometry));
  }

  return { from, to, options: routeOptions, usedFallback };
}

function isValidPath(path: Array<[number, number]>): boolean {
  return (
    path.length >= 2 &&
    path.every(
      ([lat, lng]) =>
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        lat >= -90 &&
        lat <= 90 &&
        lng >= -180 &&
        lng <= 180,
    )
  );
}
