import { useEffect, useRef, useState } from "react";
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from "@codemirror/collab";
import { ChangeSet, Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, drawSelection, EditorView, keymap, lineNumbers, WidgetType, type DecorationSet } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { COLLAB_BACKOFF_MAX_MS, COLLAB_MAX_BATCH, COLLAB_POLL_MS, COLLAB_SEND_MS, type CollabPeer, type CollabStart } from "../../shared/collaboration";
import { ApiRequestError } from "../api";
import { userErrorFrom } from "../error-messages";
import { Button } from "../components/ui/Controls";
import { Modal } from "../components/ui/Modal";
import { joinCollaboration, leaveCollaboration, syncCollaboration } from "./api";

const palette = ["#2375b6", "#864fb1", "#208265", "#c06a31", "#a53d5a", "#6654c5", "#637018", "#087f89"];
function peerColor(id: string) {
  return palette[parseInt(id.slice(0,6),16) % palette.length]!;
}
class CursorWidget extends WidgetType {
  constructor(readonly peer: CollabPeer) { super(); }
  eq(other: CursorWidget) { return this.peer.clientID === other.peer.clientID && this.peer.label === other.peer.label; }
  toDOM() {
    const widget = document.createElement("span");
    widget.className = "collab-remote-caret";
    widget.dataset.peer = this.peer.clientID;
    widget.setAttribute("aria-label", this.peer.label + " 的光标");
    widget.style.setProperty("--collab-peer", peerColor(this.peer.clientID));
    const label = document.createElement("span");
    label.textContent = this.peer.label;
    widget.append(label);
    return widget;
  }
}
const peerEffect = StateEffect.define<readonly CollabPeer[]>();
const peerDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const effect of tr.effects) {
      if (!effect.is(peerEffect)) continue;
      const ranges = effect.value.flatMap(peer => {
        const p = peer.cursor;
        if (!p || p.anchor < 0 || p.head < 0 || p.anchor > tr.newDoc.length || p.head > tr.newDoc.length) return [];
        const range = Decoration.widget({widget: new CursorWidget(peer), side: 1}).range(p.head);
        if (p.anchor === p.head) return [range];
        return [range, Decoration.mark({ class: "collab-remote-selection",
          attributes: { style: "background-color:" + peerColor(peer.clientID) + "30" } }).range(Math.min(p.anchor,p.head), Math.max(p.anchor,p.head))];
      });
      value = Decoration.set(ranges, true);
    }
    return value;
  },
  provide: field => EditorView.decorations.from(field),
});
const editorTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--ink)", fontSize: "var(--reading-font-size, 15px)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.75", padding: "16px 10px 38px 0" },
  ".cm-content": { padding: "0 20px" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--ink-faint)", border: 0 },
  "&.cm-focused": { outline: "none" },
});
type Phase = "joining" | "synced" | "saving" | "offline" | "blocked";
const permanent = (cause: unknown) => cause instanceof ApiRequestError && [400,401,403,404,409,413,415].includes(cause.status);

export function CollaborativeEditor({ documentId, title, onClose, onPendingChange }: { documentId: string; title: string; onClose: () => Promise<void>; onPendingChange: (id: string, title: string, markdown: string | null) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<CollabStart | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lock = useRef(new Compartment());
  const [phase, setPhase] = useState<Phase>("joining");
  const phaseRef = useRef<Phase>("joining");
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(0);
  const [peers, setPeers] = useState<CollabPeer[]>([]);
  const [label, setLabel] = useState("");
  const [closing, setClosing] = useState(false);
  const [inFlight, setInFlight] = useState(false);
  const inFlightRef = useRef(false);
  const [joiningRetry, setJoiningRetry] = useState(0);
  const [copied, setCopied] = useState(false);
  const scheduleRef = useRef<(delay: number) => void>(() => undefined);
  const closingRef = useRef(false);
  const leftRef = useRef(false);
  // A failed join can retry with the exact same server-issued logical client ID.
  // A stale editing room must never silently rejoin and replace local content.
  const clientID = useRef(crypto.randomUUID());

  useEffect(() => {
    let active = true, busy = false, backoff = COLLAB_POLL_MS;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let currentView: EditorView | null = null;
    const phaseSet = (next: Phase) => { phaseRef.current = next; if (active) setPhase(next); };
    const schedule = (delay: number) => {
      if (!active || busy || closingRef.current || phaseRef.current === "blocked") return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void run(); },delay);
    };
    scheduleRef.current = schedule;
    const failed = (cause: unknown) => {
      if (!active || controller.signal.aborted) return;
      setMessage(userErrorFrom(cause,"暂时无法连接，未同步内容仍保留在当前编辑器。"));
      if (permanent(cause)) {
        phaseSet("blocked");
        currentView?.dispatch({ effects: lock.current.reconfigure([EditorState.readOnly.of(true),EditorView.editable.of(false)]) });
      } else {
        phaseSet("offline");
        backoff = Math.min(backoff * 2, COLLAB_BACKOFF_MAX_MS);
      }
    };
    const run = async () => {
      if (!active || busy || closingRef.current || phaseRef.current === "blocked") return;
      busy = true; inFlightRef.current = true; setInFlight(true);
      try {
        let value = session.current;
        if (!value) {
          value = await joinCollaboration(documentId,clientID.current,controller.signal);
          if (!active) return;
          session.current = value;
          setLabel(value.label);
          currentView = new EditorView({
            parent: host.current!,
            state: EditorState.create({
              doc: value.markdown,
              extensions: [
                collab({ clientID: value.clientID, startVersion: value.version }), peerDecorations,
                markdown(), lineNumbers(), drawSelection(), history(), EditorView.lineWrapping, editorTheme,
                lock.current.of([EditorState.readOnly.of(false),EditorView.editable.of(true)]),
                EditorView.contentAttributes.of({ "aria-label":"协作 Markdown 编辑器", spellcheck:"true" }),
                keymap.of([{ key:"Mod-s", run: () => {schedule(0); return true;} }, ...defaultKeymap, ...historyKeymap]),
                EditorView.updateListener.of(update => {
                  if (!active) return;
                  const unsent = sendableUpdates(update.state).length;
                  setPending(unsent);
                  if (update.docChanged || !unsent) onPendingChange(documentId, title, unsent ? update.state.doc.toString() : null);
                  if (update.docChanged || update.selectionSet) {
                    if (unsent) phaseSet("saving");
                    schedule(COLLAB_SEND_MS);
                  }
                }),
              ],
            }),
          });
          viewRef.current = currentView;
          phaseSet("synced");
          setMessage("");
          backoff = COLLAB_POLL_MS;
        }
        const view = currentView;
        if (!view) return;
        const version = getSyncedVersion(view.state);
        const changes = sendableUpdates(view.state).slice(0,COLLAB_MAX_BATCH);
        // 256 KiB request cap includes JSON framing. Send bounded prefixes and
        // let subsequent pulls confirm them before processing remaining changes.
        const updates: unknown[] = [];
        let bytes = 0;
        const encoder = new TextEncoder();
        for (const update of changes) {
          const json = update.changes.toJSON(), size = encoder.encode(JSON.stringify(json)).byteLength;
          if (updates.length && bytes + size > 200 * 1024) break;
          updates.push(json); bytes += size;
        }
        const allSent = updates.length === sendableUpdates(view.state).length;
        const p = view.state.selection.main;
        if (updates.length) phaseSet("saving");
        const result = await syncCollaboration(documentId,value,version,updates,allSent ? { anchor:p.anchor,head:p.head } : null,controller.signal);
        if (!active) return;
        if (result.version !== version + result.updates.length) throw new ApiRequestError("Unexpected version",409,"COLLAB_HISTORY_EXPIRED");
        view.dispatch(receiveUpdates(view.state,result.updates.map(update => ({ clientID:update.clientID,changes:ChangeSet.fromJSON(update.changes) }))));
        // Outgoing local changes not yet acknowledged also move remote positions.
        const unconfirmed = sendableUpdates(view.state);
        const mapped = result.peers.map(peer => {
          if (!peer.cursor) return peer;
          let {anchor,head} = peer.cursor;
          for (const local of unconfirmed) {
            if (anchor < 0 || head < 0 || anchor > local.changes.length || head > local.changes.length) return { ...peer,cursor:null };
            anchor = local.changes.mapPos(anchor,1); head = local.changes.mapPos(head,1);
          }
          return { ...peer,cursor:{anchor,head} };
        });
        view.dispatch({effects:peerEffect.of(mapped)});
        setPeers(mapped); setPending(unconfirmed.length); setMessage("");
        phaseSet(unconfirmed.length ? "saving" : "synced");
        backoff = COLLAB_POLL_MS;
      } catch (cause) { failed(cause); }
      finally {
        busy = false; inFlightRef.current = false;
        if (active) setInFlight(false);
        if (active) schedule(phaseRef.current === "offline" ? backoff : phaseRef.current === "saving" ? COLLAB_SEND_MS : COLLAB_POLL_MS);
      }
    };
    phaseSet("joining"); setMessage("");
    void run();
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
      scheduleRef.current = () => undefined;
      currentView?.destroy();
      viewRef.current = null;
      const value = session.current;
      if (value && !leftRef.current) void leaveCollaboration(documentId,value).catch(() => undefined);
      session.current = null;
    };
  }, [documentId,joiningRetry]);

  useEffect(() => {
    const preventLoss = (event: BeforeUnloadEvent) => {
      if (viewRef.current && sendableUpdates(viewRef.current.state).length) {
        event.preventDefault(); event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload",preventLoss);
    return () => window.removeEventListener("beforeunload",preventLoss);
  }, []);

  const close = async () => {
    const view = viewRef.current;
    const unsent = view ? sendableUpdates(view.state).length : 0;
    if (unsent && !copied) { setMessage("仍有未同步内容。请等待保存，或先下载本地副本再退出。"); return; }
    if (closingRef.current || inFlightRef.current) return;
    closingRef.current = true; setClosing(true);
    view?.dispatch({ effects: lock.current.reconfigure([EditorState.readOnly.of(true),EditorView.editable.of(false)]) });
    try {
      const value = session.current;
      if (value && !leftRef.current) {
        try { await leaveCollaboration(documentId,value); }
        catch (cause) {
          // Epoch/identity/session expiry already prevents future writes; lease
          // cleanup happens server-side. Still refresh canonical before closing.
          if (!permanent(cause) && !copied) throw cause;
        }
        leftRef.current = true;
      }
      await onClose();
      onPendingChange(documentId, title, null);
    } catch {
      setMessage("无法确认退出或刷新文章，请重试；必要时先下载本地副本。");
      // Do not start writing new drafts after initiating leave.
      phaseRef.current = "blocked"; setPhase("blocked");
      closingRef.current = false; setClosing(false);
    }
  };
  const download = () => {
    const view = viewRef.current;
    if (!view) return;
    const href = URL.createObjectURL(new Blob([view.state.doc.toString()],{type:"text/markdown;charset=utf-8"}));
    const a = document.createElement("a");
    a.href = href; a.download = "zhiye-collaboration-recovery.md"; a.click();
    setTimeout(() => URL.revokeObjectURL(href),1000);
    // Freeze queued edits after exporting so a later change can't invalidate
    // the recovery copy. The user can leave after this explicit action.
    view.dispatch({effects:lock.current.reconfigure([EditorState.readOnly.of(true),EditorView.editable.of(false)])});
    setCopied(true);
  };
  const states = { joining:"连接协作空间",synced:"已同步",saving:"同步中",offline:"暂时离线 · 正在重试",blocked:"协作已停止" };
  return <Modal open title={"多人协作 · " + title} className="collab-panel" dismissible={false} onClose={() => void close()}>
    <div className="collab-status-row">
      <span role="status" className={"collab-status "+phase}><i />{states[phase]}{pending ? ` · ${pending} 项待同步` : ""}</span>
      {label && <div className="collab-members" aria-label="在线协作者"><span className="collab-self">你 · {label}</span>{peers.map(peer => <span key={peer.clientID} style={{ "--collab-peer": peerColor(peer.clientID) } as React.CSSProperties} className="collab-member"><i />{peer.label}</span>)}</div>}
    </div>
    <div ref={host} className="collab-editor-surface" />
    {message && <p role="alert" className="collab-message">{message}</p>}
    <div className="collab-footer">
      {phase === "blocked" && !session.current && <Button onClick={() => {clientID.current=crypto.randomUUID();setJoiningRetry(v=>v+1);}}>重新连接</Button>}
      {(phase === "offline" || phase === "saving") && <Button onClick={() => scheduleRef.current(0)}>立即同步</Button>}
      {viewRef.current && <Button onClick={download}>下载本地副本</Button>}
      <Button variant="primary" onClick={() => void close()} disabled={closing || inFlight}>{closing ? "正在退出…" : "退出协作"}</Button>
    </div>
  </Modal>;
}
