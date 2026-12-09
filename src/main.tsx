import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { InteractionMotion } from "./components/ui/InteractionMotion";
import { UiProvider } from "./components/ui/Feedback";
import { ReaderToolsHost } from "./reader-tools/ReaderToolsHost";
import "katex/dist/katex.min.css";
import "./themes/default/colors.css";
import "./styles.css";
import "./paper-reader-wireframe.css";
import "./workspace-shell.css";
import "./themes/default/motion.css";
import "./ui-system.css";
import "./markdown-workspace.css";
import "./reader-tools/reader-tools.css";
import "./study/study.css";
import "./themes/paper-ink/index.css";
import { restoreInterfaceTheme } from "./themes/registry";

restoreInterfaceTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <InteractionMotion><UiProvider><App /><ReaderToolsHost /></UiProvider></InteractionMotion>
  </StrictMode>,
);
