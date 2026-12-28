import { useEffect, useState } from "react";
import { Checkbox } from "../components/ui/Controls";
import { collaborationAvailable } from "./api";
import { saveCollaborationPreference, useCollaborationPreference } from "./preferences";

export function CollaborationSettings() {
  const enabled = useCollaborationPreference();
  const [server, setServer] = useState<"loading" | "enabled" | "disabled">("loading");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void collaborationAvailable().then(v => { if (active) setServer(v.enabled ? "enabled" : "disabled"); })
      .catch(() => { if (active) setServer("disabled"); });
    return () => { active = false; };
  }, []);
  return <section aria-labelledby="collaboration-settings-title">
    <h2 id="collaboration-settings-title" className="reading-settings-title">实验功能</h2>
    <div className="reading-setting">
      <Checkbox label="多人协作编辑（Dev）" checked={server === "enabled" && enabled} disabled={server !== "enabled"}
        onChange={e => setFailed(!saveCollaborationPreference(e.target.checked))} />
      <p>{server === "loading" ? "正在检查服务端设置…" : server === "disabled" ? "服务端尚未开启多人协作实验。" : "与同一知识库中已通过 Access 授权的协作者实时编辑 Markdown。默认关闭，不会公开分享资料。"}</p>
      {failed && <p role="status">无法保存实验功能设置。</p>}
    </div>
  </section>;
}
