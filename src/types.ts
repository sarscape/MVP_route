export type RoutePoint = {
  label: string;
  lat: number;
  lng: number;
};

export type ModeId = "walk" | "transit" | "scooter";
export type DataStatus = "live-geometry" | "estimate" | "demo";

export type RouteOption = {
  id: ModeId;
  title: string;
  durationMin: number;
  distanceKm: number;
  costLabel: string;
  status: DataStatus;
  statusLabel: string;
  path: Array<[number, number]>;
  detail: string;
};

export type RoutePlan = {
  from: RoutePoint;
  to: RoutePoint;
  options: RouteOption[];
  usedFallback: boolean;
};
