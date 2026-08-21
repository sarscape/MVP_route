import { FormEvent, useMemo, useState } from "react";
import { RouteMap } from "./components/RouteMap";
import {
  DEFAULT_FROM,
  DEFAULT_TO,
  geocodeAddress,
  samePoint,
  suggestPlaces,
} from "./lib/geo";
import { buildRoutePlan } from "./lib/routing";
import type { ModeId, RoutePlan, RoutePoint } from "./types";

const MODE_META: Record<ModeId, { icon: string; color: string }> = {
  walk: { icon: "↟", color: "var(--walk)" },
  transit: { icon: "▰", color: "var(--transit)" },
  scooter: { icon: "⌁", color: "var(--scooter)" },
};

type FieldName = "from" | "to";
type Status = "idle" | "geocoding" | "routing";

type PlaceFieldProps = {
  id: string;
  marker: string;
  label: string;
  value: string;
  point: RoutePoint | null;
  error?: string | undefined;
  active: boolean;
  onFocus: () => void;
  onChange: (value: string) => void;
  onSelect: (point: RoutePoint) => void;
};

function PlaceField({
  id,
  marker,
  label,
  value,
  point,
  error,
  active,
  onFocus,
  onChange,
  onSelect,
}: PlaceFieldProps) {
  const suggestions = useMemo(() => suggestPlaces(value), [value]);
  const listId = `${id}-suggestions`;

  return (
    <div className="place-field">
      <label htmlFor={id}>{label}</label>
      <div className={`input-shell ${error ? "has-error" : ""}`}>
        <span className={`point-marker marker-${marker.toLowerCase()}`} aria-hidden="true">
          <span>{marker}</span>
        </span>
        <input
          id={id}
          value={value}
          onFocus={onFocus}
          onChange={(event) => onChange(event.target.value)}
          placeholder={marker === "А" ? "Откуда" : "Куда"}
          autoComplete="off"
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
          aria-controls={active && suggestions.length ? listId : undefined}
          aria-expanded={active && suggestions.length > 0}
          role="combobox"
        />
        {point && value.trim() === point.label ? (
          <span className="resolved-dot" title="Точка выбрана" aria-label="Точка выбрана">
            ✓
          </span>
        ) : null}
      </div>
      <div id={`${id}-hint`} className="field-hint">
        {point && value.trim() === point.label
          ? "Точка выбрана"
          : "Выберите подсказку или введите полный адрес"}
      </div>
      {error ? (
        <div id={`${id}-error`} className="field-error" role="alert">
          {error}
        </div>
      ) : null}
      {active && suggestions.length > 0 ? (
        <div className="suggestions" id={listId} role="listbox" aria-label={`Подсказки: ${label}`}>
          {suggestions.map((suggestion) => (
            <button
              key={`${suggestion.lat}-${suggestion.lng}`}
              type="button"
              role="option"
              aria-selected={point?.label === suggestion.label}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(suggestion)}
            >
              <span className="suggestion-pin" aria-hidden="true">⌖</span>
              <span>
                <strong>{suggestion.label}</strong>
                <small>Москва · локальная подсказка</small>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function LoadingLabel({ status }: { status: Status }) {
  if (status === "geocoding") return <>Ищем точки…</>;
  if (status === "routing") return <>Строим варианты…</>;
  return <>Построить маршрут <span aria-hidden="true">→</span></>;
}

function messageFrom(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

export function App() {
  const [fromDraft, setFromDraft] = useState(DEFAULT_FROM.label);
  const [toDraft, setToDraft] = useState(DEFAULT_TO.label);
  const [fromPoint, setFromPoint] = useState<RoutePoint | null>(DEFAULT_FROM);
  const [toPoint, setToPoint] = useState<RoutePoint | null>(DEFAULT_TO);
  const [activeField, setActiveField] = useState<FieldName | null>(null);
  const [errors, setErrors] = useState<Partial<Record<FieldName | "global", string>>>({});
  const [status, setStatus] = useState<Status>("idle");
  const [plan, setPlan] = useState<RoutePlan | null>(null);
  const [activeMode, setActiveMode] = useState<ModeId>("scooter");
  const [overview, setOverview] = useState(true);
  const [fitSignal, setFitSignal] = useState(0);

  const busy = status !== "idle";

  function changeDraft(field: FieldName, value: string) {
    setErrors((current) => {
      const next = { ...current };
      delete next[field];
      delete next.global;
      return next;
    });
    setActiveField(field);
    if (field === "from") {
      setFromDraft(value);
      if (value !== fromPoint?.label) setFromPoint(null);
    } else {
      setToDraft(value);
      if (value !== toPoint?.label) setToPoint(null);
    }
  }

  function selectPoint(field: FieldName, point: RoutePoint) {
    if (field === "from") {
      setFromDraft(point.label);
      setFromPoint(point);
    } else {
      setToDraft(point.label);
      setToPoint(point);
    }
    setErrors((current) => {
      const next = { ...current };
      delete next[field];
      delete next.global;
      return next;
    });
    setActiveField(null);
  }

  function swapPoints() {
    setFromDraft(toDraft);
    setToDraft(fromDraft);
    setFromPoint(toPoint);
    setToPoint(fromPoint);
    setErrors({});
    if (plan) {
      setPlan(null);
      setFitSignal((value) => value + 1);
    }
  }

  async function resolveDraft(draft: string, point: RoutePoint | null) {
    const trimmed = draft.trim();
    if (point && trimmed === point.label) return point;
    return geocodeAddress(trimmed);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setActiveField(null);

    const nextErrors: Partial<Record<FieldName | "global", string>> = {};
    if (!fromDraft.trim()) nextErrors.from = "Укажите начальную точку";
    if (!toDraft.trim()) nextErrors.to = "Укажите конечную точку";
    if (Object.keys(nextErrors).length) {
      setErrors(nextErrors);
      return;
    }

    setStatus("geocoding");
    setErrors({});

    let resolvedFrom: RoutePoint;
    try {
      resolvedFrom = await resolveDraft(fromDraft, fromPoint);
      setFromPoint(resolvedFrom);
      setFromDraft(resolvedFrom.label);
    } catch (error) {
      setErrors({ from: messageFrom(error, "Не удалось найти начальную точку") });
      setStatus("idle");
      return;
    }

    let resolvedTo: RoutePoint;
    try {
      resolvedTo = await resolveDraft(toDraft, toPoint);
      setToPoint(resolvedTo);
      setToDraft(resolvedTo.label);
    } catch (error) {
      setErrors({ to: messageFrom(error, "Не удалось найти конечную точку") });
      setStatus("idle");
      return;
    }

    try {
      if (samePoint(resolvedFrom, resolvedTo)) {
        setPlan(null);
        setErrors({ global: "Точки А и Б совпадают. Выберите разные места." });
        setFitSignal((value) => value + 1);
        return;
      }

      setStatus("routing");
      const nextPlan = await buildRoutePlan(resolvedFrom, resolvedTo);
      setPlan(nextPlan);
      setActiveMode("scooter");
      setOverview(true);
      setFitSignal((value) => value + 1);
    } catch (error) {
      setErrors({ global: messageFrom(error, "Не удалось построить маршрут") });
    } finally {
      setStatus("idle");
    }
  }

  return (
    <main className="page-shell">
      <header className="topbar">
        <a className="brand" href="#top" aria-label="Быстрый маршрут — наверх">
          <span className="brand-mark" aria-hidden="true">↗</span>
          <span>Быстрый маршрут</span>
        </a>
        <span className="demo-pill"><i aria-hidden="true" /> MVP · Москва</span>
      </header>

      <section className="hero" id="top">
        <div>
          <p className="eyebrow">Город без лишних пересадок</p>
          <h1>Сравните путь.<br /><em>Выберите свой ритм.</em></h1>
          <p className="hero-copy">
            Задайте две точки — сервис покажет варианты пешком, на общественном транспорте
            и на прокатном самокате.
          </p>
        </div>
        <div className="hero-note" aria-label="Статус данных">
          <strong>Без регистрации</strong>
          <span>Геометрия — OpenStreetMap/OSRM. Время и стоимость — оценки.</span>
        </div>
      </section>

      <section className="workspace" aria-label="Построение маршрута">
        <div className="control-panel">
          <form onSubmit={submit} noValidate>
            <div className="panel-heading">
              <span>01</span>
              <div>
                <p>Маршрут</p>
                <h2>Откуда и куда?</h2>
              </div>
            </div>

            <div className="fields-wrap">
              <div className="points-line" aria-hidden="true" />
              <PlaceField
                id="route-from"
                marker="А"
                label="Начальная точка"
                value={fromDraft}
                point={fromPoint}
                error={errors.from}
                active={activeField === "from"}
                onFocus={() => setActiveField("from")}
                onChange={(value) => changeDraft("from", value)}
                onSelect={(point) => selectPoint("from", point)}
              />

              <button className="swap-button" type="button" onClick={swapPoints} aria-label="Поменять точки местами">
                ⇅
              </button>

              <PlaceField
                id="route-to"
                marker="Б"
                label="Конечная точка"
                value={toDraft}
                point={toPoint}
                error={errors.to}
                active={activeField === "to"}
                onFocus={() => setActiveField("to")}
                onChange={(value) => changeDraft("to", value)}
                onSelect={(point) => selectPoint("to", point)}
              />
            </div>

            {errors.global ? <div className="global-error" role="alert">{errors.global}</div> : null}

            <button className="build-button" type="submit" disabled={busy}>
              <LoadingLabel status={status} />
            </button>
            <p className="submit-note">Поиск адресов выполняется только после нажатия кнопки.</p>
          </form>

          <section className="results" aria-live="polite" aria-busy={busy}>
            <div className="results-heading">
              <div>
                <span>02</span>
                <h2>Варианты</h2>
              </div>
              {plan ? <small>{plan.from.label} → {plan.to.label}</small> : null}
            </div>

            {!plan ? (
              <div className="empty-results">
                <span aria-hidden="true">⌁</span>
                <p>Постройте маршрут — здесь появятся три способа добраться.</p>
              </div>
            ) : (
              <>
                {plan.usedFallback ? (
                  <div className="fallback-notice">
                    Сервис маршрутов ответил не полностью. Показаны безопасные оценочные линии.
                  </div>
                ) : null}
                <div className="route-cards">
                  {plan.options.map((option) => {
                    const active = option.id === activeMode;
                    return (
                      <button
                        className={`route-card ${active ? "is-active" : ""}`}
                        style={{ "--mode-color": MODE_META[option.id].color } as React.CSSProperties}
                        type="button"
                        key={option.id}
                        onClick={() => {
                          setActiveMode(option.id);
                          setOverview(false);
                          setFitSignal((value) => value + 1);
                        }}
                        aria-pressed={active}
                      >
                        <span className="mode-icon" aria-hidden="true">{MODE_META[option.id].icon}</span>
                        <span className="mode-copy">
                          <span className="mode-title-row">
                            <strong>{option.title}</strong>
                            <small>{option.statusLabel}</small>
                          </span>
                          <span className="mode-metrics">
                            <b>{option.durationMin} мин</b>
                            <span>{option.distanceKm.toFixed(1)} км</span>
                            <span>{option.costLabel}</span>
                          </span>
                          <span className="mode-detail">{option.detail}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                <button
                  className="overview-button"
                  type="button"
                  aria-pressed={overview}
                  onClick={() => {
                    setOverview(true);
                    setFitSignal((value) => value + 1);
                  }}
                >
                  Показать все линии на карте
                </button>
              </>
            )}
          </section>
        </div>

        <div className="map-panel">
          <div className="map-toolbar">
            <div>
              <span>03</span>
              <strong>Карта маршрута</strong>
            </div>
            <p><i aria-hidden="true" /> {plan ? (overview ? "Все варианты" : plan.options.find((item) => item.id === activeMode)?.title) : "Ожидает маршрут"}</p>
          </div>
          <RouteMap plan={plan} activeMode={activeMode} overview={overview} fitSignal={fitSignal} />
          <div className="map-disclaimer">
            <strong>Важно</strong>
            <span>Сервис не бронирует самокат и не подтверждает его наличие. Транспортный вариант не учитывает live-расписание.</span>
          </div>
        </div>
      </section>

      <footer>
        <span>Быстрый маршрут · MVP</span>
        <span>Данные карты © OpenStreetMap contributors · Routing by OSRM</span>
      </footer>
    </main>
  );
}
