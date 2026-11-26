import { useEffect, useRef, type ReactNode } from "react";

export function ErrorMessage({ error }: { error: unknown }) {
  if (!error) return null;
  return <p className="notice error" role="alert">{error instanceof Error ? error.message : "The request failed."}</p>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    return () => { dialog.close(); };
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <div className="dialog-heading"><h3>{title}</h3><button type="button" className="quiet" onClick={onClose} aria-label={`Close ${title}`}>Close</button></div>
    {children}
  </dialog>;
}

export function TemporaryPassword({ password, onClose }: { password: string; onClose: () => void }) {
  return <Dialog title="Temporary password" onClose={onClose}>
    <p>Share this password securely. It will not be shown again after you close this dialog.</p>
    <code className="temporary-password">{password}</code>
    <p>The user must change it at sign-in.</p>
    <button type="button" onClick={onClose}>Done</button>
  </Dialog>;
}
