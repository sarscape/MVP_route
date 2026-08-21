import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoutePoint } from "../types";

function responseWith(label: string, lat: string, lon: string): Response {
  return {
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue([{ display_name: label, lat, lon }]),
  } as unknown as Response;
}

function createStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => Array.from(values.keys())[index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("suggestPlaces", () => {
  it("returns ranked Moscow places without touching the network", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { suggestPlaces } = await import("./geo");

    expect(suggestPlaces("  ПАРК  ", 2)[0]).toMatchObject({
      label: "Парк Горького",
      lat: expect.any(Number),
      lng: expect.any(Number),
    });
    expect(suggestPlaces("третьяковка")).toHaveLength(1);
    expect(suggestPlaces(" ")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("samePoint", () => {
  it("treats points within about 30 metres as equal", async () => {
    const { samePoint } = await import("./geo");
    const origin: RoutePoint = { label: "A", lat: 55.75, lng: 37.62 };

    expect(samePoint(origin, { label: "near", lat: 55.7502, lng: 37.62 })).toBe(true);
    expect(samePoint(origin, { label: "far", lat: 55.7504, lng: 37.62 })).toBe(false);
  });
});

describe("geocodeAddress", () => {
  it("uses a Moscow-biased Russian Nominatim request and persists the result", async () => {
    const storage = createStorage();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      responseWith("Тверская улица, 10, Москва, Россия", "55.7657", "37.6038"),
    );
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("fetch", fetchMock);

    const firstModule = await import("./geo");
    const first = await firstModule.geocodeAddress("Тверская улица, 10");
    expect(first).toEqual({
      label: "Тверская улица, 10, Москва, Россия",
      lat: 55.7657,
      lng: 37.6038,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const requestedUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(requestedUrl.origin).toBe("https://nominatim.openstreetmap.org");
    expect(requestedUrl.searchParams.get("accept-language")).toBe("ru");
    expect(requestedUrl.searchParams.get("countrycodes")).toBe("ru");
    expect(requestedUrl.searchParams.get("viewbox")).toBeTruthy();
    expect(storage.length).toBe(1);

    vi.resetModules();
    const secondModule = await import("./geo");
    await expect(secondModule.geocodeAddress("  тверская   улица, 10 ")).resolves.toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates equal in-flight lookups", async () => {
    let resolveResponse: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveResponse = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { geocodeAddress } = await import("./geo");

    const first = geocodeAddress("Арбат, 20");
    const second = geocodeAddress("  арбат, 20 ");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveResponse?.(responseWith("Арбат, 20, Москва, Россия", "55.7512", "37.5896"));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { label: "Арбат, 20, Москва, Россия", lat: 55.7512, lng: 37.5896 },
      { label: "Арбат, 20, Москва, Россия", lat: 55.7512, lng: 37.5896 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("starts sequential requests at least 1100 ms apart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-21T12:00:00Z"));
    const starts: number[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      starts.push(Date.now());
      return responseWith("Найденный адрес", "55.75", "37.62");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { geocodeAddress } = await import("./geo");

    const first = geocodeAddress("Петровка, 1");
    await vi.advanceTimersByTimeAsync(0);
    await first;

    const second = geocodeAddress("Петровка, 2");
    await vi.advanceTimersByTimeAsync(1_099);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await second;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(1_100);
  });

  it("turns an empty Nominatim result into a user-facing error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue([]),
      } as unknown as Response),
    );
    const { geocodeAddress } = await import("./geo");

    await expect(geocodeAddress("несуществующее место 12345")).rejects.toThrow(
      "не найден. Уточните улицу, номер дома и город.",
    );
  });
});
