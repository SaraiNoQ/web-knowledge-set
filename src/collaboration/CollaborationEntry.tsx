import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "../components/ui/Controls";
import { Modal } from "../components/ui/Modal";
import { collaborationAvailable } from "./api";
import { useCollaborationPreference } from "./preferences";
import "./collaboration.css";
const CollaborativeEditor = lazy(() => import("./CollaborativeEditor").then(m => ({ default: m.CollaborativeEditor })));

export function CollaborationEntry({ documentId, title, onClose, onPendingChange }: { documentId: string; title: string; onClose: () => Promise<boolean>; onPendingChange: (id: string, title: string, markdown: string | null) => void }) {
  const enabled = useCollaborationPreference();
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let active = true;
    if (enabled) void collaborationAvailable().then(v => { if (active) setAvailable(v.enabled); }).catch(() => { if (active) setAvailable(false); });
    else setAvailable(false);
    return () => { active = false; };
  }, [enabled]);
  const close = async () => {
    // A failed document refresh keeps the dialog open with its saved source
    // accessible; never silently reveal stale content as editable.
    if (!await onClose()) throw new Error("Refresh failed");
    setOpen(false);
  };
  return <>
    {enabled && available && <Button className="collab-entry" onClick={() => setOpen(true)}><span aria-hidden="true" className="collab-entry-dot" />多人协作</Button>}
    {open && <Suspense fallback={<Modal open title="多人协作" onClose={() => setOpen(false)}><div className="collab-loader" role="status"><i /><i /><i /><span className="sr-only">正在打开协作编辑器</span></div></Modal>}>
      <CollaborativeEditor documentId={documentId} title={title} onClose={close} onPendingChange={onPendingChange} />
    </Suspense>}
  </>;
}
