import { useEffect } from "react";
import { readerTools, type ReaderContext } from "./runtime";
import type { SourceAnchor } from "../../shared/reader-tools";
import type { QuestionCitation } from "../../shared/study-types";

export function useReaderContext(context: ReaderContext | null, openDocument: (id: string) => void, locateEditor: (anchor: SourceAnchor) => boolean, openEvidence?: (citation:QuestionCitation)=>void, search?: (query: string) => void) {
  useEffect(() => { readerTools.setContext(context); }, [context?.id, context?.revision, context?.title, context?.kind, context?.folderId, context?.blockedReason, context?.hideSelectionActions]);
  useEffect(() => { readerTools.configure({ openDocument, locateEditor, openEvidence, search }); });
  useEffect(() => () => { readerTools.setContext(null); }, []);
}
