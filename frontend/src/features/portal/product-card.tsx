"use client";

import type { PortalProductView } from "@/lib/portal/overview";
import { days, fmtDate, fmtDateTime, fmtIsoDay, fmtQty } from "./format";
import { TruckTracker } from "./truck";

/** Barra segmentada con las cantidades REALES: entregado · listo para retirar · en producción · faltante. */
function QuantityBar({ product: p }: { product: PortalProductView }) {
  const q = p.quantities;
  const segments = [
    ["delivered", "Entregado", q.delivered],
    ["ready", "Listo para entregar", q.available],
    ["making", "En producción", q.pending ?? 0],
    ["short", "Faltante", q.productionGap ?? 0],
  ] as const;
  const total = segments.reduce((a, s) => a + s[2], 0);
  if (!(total > 0)) return null;
  return (
    <div className="gp-bar" role="img" aria-label={segments.filter((s) => s[2] > 0).map((s) => `${s[1]}: ${fmtQty(s[2], q.unit)}`).join(", ")} data-testid="quantity-bar">
      {segments.map(([key, label, value]) => (value > 0 ? <i key={key} className={`gp-seg ${key}`} style={{ width: `${(value / total) * 100}%` }} title={`${label}: ${fmtQty(value, q.unit)}`} data-testid={`seg-${key}`} /> : null))}
    </div>
  );
}

/** Historial desplegable de parciales: lo que fue quedando listo y lo que ya se retiró, con fechas. */
function PartialHistory({ product: p }: { product: PortalProductView }) {
  const unit = p.quantities.unit;
  const rows = [
    ...(p.availabilityHistory ?? []).map((h) => ({ at: h.at, quantity: h.quantity, label: "Quedó listo", kind: "ready" })),
    ...p.deliveries.map((d) => ({ at: d.deliveredAt, quantity: d.quantity, label: "Entregado", kind: "delivered" })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  if (!rows.length) return null;
  return (
    <details className="gp-history" data-testid="partial-history">
      <summary>Entregas parciales ({rows.length})</summary>
      <ul>
        {rows.map((r, i) => (
          <li key={`${r.kind}-${r.at}-${i}`} data-testid={`history-${r.kind}`}>
            <span>{r.label}</span><b>{fmtQty(r.quantity, unit)}</b><span>{fmtDate(r.at)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** Versión minimalista para la lista de pedidos: solo producto, camión, fechas y las cuatro cantidades. Sin textos explicativos. */
export function LeanProductCard({ product: p, detailHref, hidePill }: { product: PortalProductView; detailHref?: string; hidePill?: boolean }) {
  const q = p.quantities;
  const c = p.commercial;
  const cancelled = c.id === 0;
  const mixed = q.mixedUnits;
  const gap = q.productionGap ?? 0;
  const fig = (v: number | null | undefined) => (mixed ? "—" : fmtQty(v, q.unit));
  const dates: string[] = [];
  if (p.orderedAt) dates.push(`Pedido ${fmtIsoDay(p.orderedAt)}`);
  if (p.deliveredAt) dates.push(`Entregado ${fmtDate(p.deliveredAt)}`);
  else if (p.countdown && c.id >= 3 && c.id <= 4) dates.push(`Estimado ${fmtIsoDay(p.countdown.estimatedDate)}`);
  return (
    <article className="gp-card gp-lean" data-testid="product-card" data-stage={p.stage} data-status={c.key} aria-label={p.product}>
      <div className="gp-card-head">
        <h3>{p.product}</h3>
        {hidePill ? null : <span className={`gp-pill s-${c.key}`} data-testid="stage-pill">{c.label}</span>}
      </div>
      {cancelled ? null : <TruckTracker productId={p.id} stageIndex={c.id - 1} withinPct={p.countdown?.progressPct ?? 0} />}
      {dates.length ? <div className="gp-dates" data-testid="dates">{dates.join(" · ")}</div> : null}
      {cancelled || q.requested == null ? null : (
        <div className="gp-figs" data-testid="facts">
          <div data-testid="fact-requested"><span>Solicitado</span><b>{mixed ? "Varias unidades" : fmtQty(q.requested, q.unit)}</b></div>
          {c.id >= 2 ? (
            <>
              <div data-testid="fact-available" className={!mixed && q.available > 0 ? "is-ready" : ""}><span>Listo para entregar</span><b>{fig(q.available)}</b></div>
              <div data-testid="fact-pending"><span>En producción</span><b>{fig(q.pending)}</b></div>
              <div data-testid="fact-delivered"><span>Entregado</span><b>{fig(q.delivered)}</b></div>
              {!mixed && (q.excess ?? 0) > 0 ? <div data-testid="fact-excess" className="is-excess"><span>Excedente</span><b>{fmtQty(q.excess, q.unit)}</b></div> : null}
              {!mixed && gap > 0 ? <div data-testid="fact-shortfall" className="is-short"><span>Faltante definitivo</span><b>{fmtQty(gap, q.unit)}</b></div> : null}
            </>
          ) : null}
        </div>
      )}
      {cancelled || mixed || !q.requested || c.id < 2 ? null : <QuantityBar product={p} />}
      {cancelled || mixed ? null : <PartialHistory product={p} />}
      {detailHref ? <a className="gp-more" href={detailHref} data-testid="ver-detalles">Ver detalles</a> : null}
    </article>
  );
}

export function ProductCard({ product: p, detailHref, compact = false }: { product: PortalProductView; detailHref?: string; compact?: boolean }) {
  const q = p.quantities;
  const c = p.commercial;
  const cancelled = c.id === 0;
  const showEta = p.countdown && c.id >= 3 && c.id <= 4;
  const hasFigures = c.id >= 3;
  return (
    <article className="gp-card" data-testid="product-card" data-stage={p.stage} data-status={c.key} aria-label={p.product}>
      <div className="gp-card-head">
        <div>
          <h3>{p.product}</h3>
          <div className="gp-meta">{p.orderRef ? `Pedido ${p.orderRef}` : "Pedido sin número asignado"}{p.orderedAt ? <span data-testid="ordered-at"> · Fecha del pedido: {fmtIsoDay(p.orderedAt)}</span> : null}</div>
        </div>
        <span className={`gp-pill s-${c.key}`} data-testid="stage-pill">{c.label}</span>
      </div>
      {cancelled ? null : <TruckTracker productId={p.id} stageIndex={c.id - 1} withinPct={p.countdown?.progressPct ?? 0} />}
      <p className="gp-message" data-testid="stage-message">{p.message}</p>
      {cancelled || (c.id < 2 && q.requested == null) ? null : (
      <div className="gp-facts" data-testid="facts">
        <div className="gp-fact"><span>Solicitado</span><b>{q.mixedUnits ? "Varias unidades" : fmtQty(q.requested, q.unit)}</b></div>
        {!compact && hasFigures && p.stage !== "ELABORACION" ? <div className="gp-fact" data-testid="fact-available"><span>Disponible para retirar</span><b>{q.mixedUnits ? "—" : fmtQty(q.available, q.unit)}</b></div> : null}
        {!compact && c.id >= 2 ? (
          <>
            <div className="gp-fact" data-testid="fact-delivered"><span>Entregado</span><b>{q.mixedUnits ? "—" : fmtQty(q.delivered, q.unit)}</b></div>
            <div className="gp-fact" data-testid="fact-pending"><span>Pendiente de fabricación</span><b>{q.mixedUnits ? "—" : fmtQty(q.pending, q.unit)}</b></div>
          </>
        ) : null}
      </div>
      )}
      {p.availableSince && q.available > 0 ? (
        <p className="gp-note" data-testid="available-since" style={{ margin: "2px 0 0" }}>Disponible desde el {fmtDateTime(p.availableSince)}</p>
      ) : null}
      {(p.partialDelivery || (q.available > 0 && p.stage !== "LISTO") || (q.delivered > 0 && q.available > 0)) && p.stage !== "ENTREGADO" ? (
        <div className="gp-partial" data-testid="partial-note">
          {p.partialDelivery ? "Entrega parcial" : "Disponibilidad parcial"}: solicitado {fmtQty(q.requested, q.unit)} · entregado {fmtQty(q.delivered, q.unit)} · disponible para retirar {fmtQty(q.available, q.unit)} · pendiente de fabricación {fmtQty(q.pending, q.unit)}
        </div>
      ) : null}
      {showEta && p.countdown ? (
        <div className="gp-eta" data-testid="eta">
          <span aria-hidden="true">⏱</span>
          {p.countdown.remainingDays > 0 ? (
            <span>Quedan aprox. <b>{days(p.countdown.remainingDays)}</b> para finalizar esta etapa · estimado {fmtIsoDay(p.countdown.estimatedDate)}</span>
          ) : (
            <span>Esta etapa está <b>por finalizar</b>: el plazo estimado ya se cumplió.</span>
          )}
        </div>
      ) : null}
      <div className="gp-card-foot">
        <span className="gp-note">Tiempos estimativos, pueden variar.</span>
        {detailHref ? <a className="gp-btn gp-btn-primary gp-btn-sm" href={detailHref} data-testid="ver-detalles">Ver detalles</a> : null}
      </div>
    </article>
  );
}
