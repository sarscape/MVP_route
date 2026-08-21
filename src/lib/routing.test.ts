import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RoutePoint } from "../types";
import {
  buildRoutePlan,
  createFallbackPath,
  haversineDistanceKm,
  haversineKm,
  pathDistanceKm,
  type GeometryProfile,
} from "./routing";

const from: RoutePoint = { label: "Парк Горького", lat: 55.7298, lng: 37.6019 };
const to: RoutePoint = { label: "ВДНХ", lat: 55.8298, lng: 37.633 };

describe("routing maths", () => {
  it("calculates a known great-circle distance", () => {
    expect(haversineDistanceKm(0, 0, 0, 1)).toBeCloseTo(111.195, 2);
    expect(haversineKm(from, from)).toBe(0);
  });

  it("creates deterministic straight and curved fallback polylines", () => {
    const straight = createFallbackPath(from, to, 0, 8);
    const curved = createFallbackPath(from, to, 0.12, 8);

    expect(straight).toHaveLength(9);
    expect(straight[0]).toEqual([from.lat, from.lng]);
    expect(straight.at(-1)).toEqual([to.lat, to.lng]);
    expect(curved).toEqual(createFallbackPath(from, to, 0.12, 8));
    expect(curved[4]).not.toEqual(straight[4]);
    expect(pathDistanceKm(curved)).toBeGreaterThanOrEqual(haversineKm(from, to));
  });
});

describe("buildRoutePlan", () => {
  const networkGuard = vi.fn(() => {
    throw new Error("A unit test attempted a real network request");
  });

  beforeEach(() => {
    networkGuard.mockClear();
    vi.stubGlobal("fetch", networkGuard);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds three options in a stable, sequential profile order", async () => {
    const requested: GeometryProfile[] = [];
    let activeProviders = 0;
    let maximumConcurrentProviders = 0;

    const plan = await buildRoutePlan(from, to, {
      geometryProvider: async (profile, start, finish) => {
        requested.push(profile);
        activeProviders += 1;
        maximumConcurrentProviders = Math.max(maximumConcurrentProviders, activeProviders);
        await Promise.resolve();
        activeProviders -= 1;
        const bend = profile === "foot" ? 0.02 : profile === "car" ? 0.08 : -0.05;
        return createFallbackPath(start, finish, bend, 6);
      },
    });

    expect(requested).toEqual(["foot", "car", "bike"]);
    expect(maximumConcurrentProviders).toBe(1);
    expect(plan.options.map(({ id }) => id)).toEqual(["walk", "transit", "scooter"]);
    expect(plan.options.every(({ status }) => status === "live-geometry")).toBe(true);
    expect(plan.usedFallback).toBe(false);
    expect(networkGuard).not.toHaveBeenCalled();
  });

  it("labels time, fares, transit data and scooter availability honestly", async () => {
    const plan = await buildRoutePlan(from, to, {
      geometryProvider: async (_profile, start, finish) => createFallbackPath(start, finish),
    });

    const [walk, transit, scooter] = plan.options;
    expect(walk?.statusLabel).toContain("время и цена — оценка");
    expect(walk?.costLabel).toBe("Бесплатно");
    expect(transit?.costLabel).toContain("оценка");
    expect(transit?.detail).toMatch(/не маршрут по живому расписанию/i);
    expect(scooter?.costLabel).toContain("оценка");
    expect(scooter?.detail).toMatch(/наличие.+не проверяются/i);
    expect(plan.options.every(({ durationMin }) => durationMin > 0)).toBe(true);
  });

  it("falls back deterministically after null, error or malformed geometry", async () => {
    const provider = vi.fn(async (profile: GeometryProfile) => {
      if (profile === "foot") return null;
      if (profile === "car") throw new Error("routing service unavailable");
      return [
        [95, 0],
        [0, 0],
      ] as Array<[number, number]>;
    });

    const first = await buildRoutePlan(from, to, { geometryProvider: provider });
    const second = await buildRoutePlan(from, to, { geometryProvider: provider });

    expect(first.usedFallback).toBe(true);
    expect(first.options.every(({ status }) => status === "estimate")).toBe(true);
    expect(first.options.map(({ path }) => path)).toEqual(second.options.map(({ path }) => path));
    expect(first.options[0]?.path).toEqual(createFallbackPath(from, to, 0));
    expect(first.options[1]?.path).not.toEqual(first.options[2]?.path);
    expect(networkGuard).not.toHaveBeenCalled();
  });

  it("marks a plan as fallback when only one geometry source fails", async () => {
    const plan = await buildRoutePlan(from, to, {
      geometryProvider: async (profile, start, finish) =>
        profile === "car" ? null : createFallbackPath(start, finish, 0.04),
    });

    expect(plan.usedFallback).toBe(true);
    expect(plan.options.map(({ status }) => status)).toEqual([
      "live-geometry",
      "estimate",
      "live-geometry",
    ]);
  });

  it("rejects invalid points before invoking a provider", async () => {
    const provider = vi.fn(async () => createFallbackPath(from, to));

    await expect(
      buildRoutePlan({ label: "", lat: Number.NaN, lng: 37 }, to, {
        geometryProvider: provider,
      }),
    ).rejects.toThrow(/Точка А/);
    await expect(
      buildRoutePlan({ label: "Север", lat: 91, lng: 37 }, to, {
        geometryProvider: provider,
      }),
    ).rejects.toThrow(/диапазона/);
    expect(provider).not.toHaveBeenCalled();
  });
});
