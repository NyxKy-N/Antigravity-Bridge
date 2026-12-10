import { useEffect, useId, useRef } from "react";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = false,
  onConfirm,
  onCancel
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.returnValue = "";
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const handleClose = () => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const rv = dialog.returnValue;
    dialog.returnValue = "";
    if (rv === "confirm") {
      onConfirm();
    } else {
      onCancel();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="wb-dialog"
      aria-labelledby={titleId}
      onClose={handleClose}
      onCancel={(e) => {
        e.preventDefault();
        dialogRef.current?.close("cancel");
      }}
    >
      <div className="wb-dialog-card">
        <h2 id={titleId} className="wb-dialog-title">{title}</h2>
        <p className="wb-dialog-message">{message}</p>
        <form method="dialog" className="wb-dialog-actions">
          <button
            type="submit"
            value="cancel"
            className="wb-btn-secondary"
            autoFocus
          >
            {cancelLabel}
          </button>
          <button
            type="submit"
            value="confirm"
            className={danger ? "wb-btn-danger" : "wb-btn-primary"}
          >
            {confirmLabel}
          </button>
        </form>
      </div>
    </dialog>
  );
}
