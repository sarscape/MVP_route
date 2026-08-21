import { useEffect, useRef, useState } from "react";
import type { LayerGroup, Map as LeafletMap } from "leaflet";
import type { ModeId, RoutePlan } from "../types";

type Props = {
  plan: RoutePlan | null;
  activeMode: ModeId;
  overview: boolean;
  fitSignal: number;
};

const MODE_COLORS: Record<ModeId, string> = {
  walk: "#202820",
  transit: "#4067d6",
  scooter: "#79a600",
};

function markerHtml(letter: string, color: string) {
  return `<div style="display:grid;place-items:center;width:32px;height:32px;border-radius:50% 50% 50% 8px;transform:rotate(-45deg);background:${color};color:white;box-shadow:0 7px 18px rgba(22,32,20,.3);font:800 12px/1 system-ui"><span style="transform:rotate(45deg)">${letter}</span></div>`;
}

function safeTooltip(text: string) {
  const node = document.createElement("span");
  node.textContent = text;
  return node;
}

export function RouteMap({ plan, activeMode, overview, fitSignal }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletMap | null>(null);
  const layerRef = useRef<LayerGroup | null>(null);
  const leafletRef = useRef<typeof import("leaflet") | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let resizeObserver: ResizeObserver | null = null;

    void (async () => {
      try {
        const L = await import("leaflet");
        if (cancelled || !containerRef.current || mapRef.current) return;

        leafletRef.current = L;
        const map = L.map(containerRef.current, {
          zoomControl: false,
          attributionControl: true,
          preferCanvas: true,
        }).setView([55.751244, 37.618423], 12);

        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
          maxZoom: 19,
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a> · Routing by <a href="https://project-osrm.org/">OSRM</a>',
        }).addTo(map);
        L.control.zoom({ position: "bottomright" }).addTo(map);

        mapRef.current = map;
        layerRef.current = L.layerGroup().addTo(map);
        resizeObserver = new ResizeObserver(() => map.invalidateSize({ debounceMoveend: true }));
        resizeObserver.observe(containerRef.current);
        setReady(true);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      mapRef.current?.remove();
      mapRef.current = null;
      layerRef.current = null;
      leafletRef.current = null;
    };
  }, []);

  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const layer = layerRef.current;
    if (!L || !map || !layer || !ready) return;

    layer.clearLayers();
    if (!plan) {
      map.setView([55.751244, 37.618423], 12);
      return;
    }

    for (const option of plan.options) {
      const active = option.id === activeMode;
      L.polyline(option.path, {
        color: MODE_COLORS[option.id],
        weight: active ? 7 : 4,
        opacity: active ? 0.95 : overview ? 0.34 : 0.1,
        lineCap: "round",
        lineJoin: "round",
        interactive: false,
      }).addTo(layer);
    }

    L.marker([plan.from.lat, plan.from.lng], {
      icon: L.divIcon({
        className: "",
        html: markerHtml("А", "#202820"),
        iconSize: [32, 32],
        iconAnchor: [16, 30],
      }),
      keyboard: true,
      title: `А: ${plan.from.label}`,
    })
      .bindTooltip(safeTooltip(plan.from.label), { direction: "top", offset: [0, -24] })
      .addTo(layer);

    L.marker([plan.to.lat, plan.to.lng], {
      icon: L.divIcon({
        className: "",
        html: markerHtml("Б", "#79a600"),
        iconSize: [32, 32],
        iconAnchor: [16, 30],
      }),
      keyboard: true,
      title: `Б: ${plan.to.label}`,
    })
      .bindTooltip(safeTooltip(plan.to.label), { direction: "top", offset: [0, -24] })
      .addTo(layer);
  }, [activeMode, overview, plan, ready]);

  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!L || !map || !ready) return;

    map.invalidateSize();
    if (!plan) {
      map.setView([55.751244, 37.618423], 12);
      return;
    }

    const paths = overview
      ? plan.options.flatMap((option) => option.path)
      : plan.options.find((option) => option.id === activeMode)?.path ?? [];

    if (paths.length < 2) return;
    map.flyToBounds(L.latLngBounds(paths), {
      paddingTopLeft: [48, 48],
      paddingBottomRight: [48, 72],
      duration: 0.55,
      maxZoom: 16,
    });
  }, [activeMode, fitSignal, overview, plan, ready]);

  return (
    <div className="route-map">
      <div
        ref={containerRef}
        className="route-map__canvas"
        role="region"
        aria-label="Интерактивная карта маршрута"
      />
      {!failed && !plan ? (
        <div className="route-map__empty">Задайте две разные точки и постройте маршрут.</div>
      ) : null}
      {failed ? (
        <div className="route-map__failure" role="status">
          Карта не загрузилась. Адреса и сравнение вариантов всё равно доступны слева.
        </div>
      ) : null}
    </div>
  );
}
