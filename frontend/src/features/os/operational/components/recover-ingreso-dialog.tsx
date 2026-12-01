"use client";

/**
 * «Recuperar ingreso»: reactiva un ingreso ANULADO (Ingresos ME / Ingresos MP). Pide un motivo (queda en la auditoría con quién y
 * cuándo) y se protege del doble clic: mientras envía el botón queda deshabilitado, y el servidor además es idempotente.
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export const MIN_RECOVER_REASON = 5;
export const DEFAULT_RECOVER_REASON = "Anulado por error: se recupera el ingreso";

export function RecoverIngresoDialog({
  target,
  stockNote,
  onClose,
  onConfirm,
}: {
  target: { id: string; label: string } | null;
  /** Aviso sobre el efecto en el stock (varía entre ME —calculado— y MP —lote y libro mayor—). */
  stockNote: string;
  onClose: () => void;
  onConfirm: (id: string, reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState(DEFAULT_RECOVER_REASON);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sending = useRef(false);
  const id = target?.id ?? null;
  useEffect(() => {
    setReason(DEFAULT_RECOVER_REASON);
    setError(null);
    setBusy(false);
    sending.current = false;
  }, [id]);

  async function run() {
    if (!target || sending.current) return;
    if (reason.trim().length < MIN_RECOVER_REASON) {
      setError(`Escribí el motivo (mín. ${MIN_RECOVER_REASON} caracteres): queda en la auditoría.`);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(target.id, reason.trim());
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo recuperar el ingreso.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog open={Boolean(target)} onOpenChange={(o) => (!o && !busy ? onClose() : undefined)}>
      <DialogContent className="max-h-[min(90dvh,640px)] w-[min(28rem,calc(100vw-24px))] max-w-none overflow-x-hidden overflow-y-auto" data-testid="recover-ingreso-dialog">
        <DialogHeader>
          <DialogTitle>Recuperar ingreso</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 text-sm text-[var(--os-text-muted)]">
              <p className="break-words font-medium text-[var(--os-text)]">{target?.label}</p>
              <p className="break-words">{stockNote}</p>
            </div>
          </DialogDescription>
        </DialogHeader>
        <label className="block min-w-0 text-sm">
          Motivo (queda en la auditoría)
          <input
            className="mt-1 w-full min-w-0 rounded-md border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm text-[var(--os-text)]"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={300}
            data-testid="recover-ingreso-reason"
          />
        </label>
        {error ? (
          <p className="text-sm text-rose-400" role="alert" data-testid="recover-ingreso-error">
            {error}
          </p>
        ) : null}
        <DialogFooter className="flex-wrap gap-2">
          <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
            Cancelar
          </Button>
          <Button type="button" variant="primary" onClick={() => void run()} disabled={busy} data-testid="recover-ingreso-submit">
            {busy ? "Recuperando…" : "Recuperar ingreso"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
