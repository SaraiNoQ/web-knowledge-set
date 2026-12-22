import { useInterfaceTheme } from "../themes/registry";

export function BrandMark({ size = 28, paperInk }: { size?: number; paperInk?: boolean }) {
  const theme = useInterfaceTheme();
  const ink = paperInk ?? theme === "paper-ink";
  return <img aria-hidden="true" alt="" className="zhiye-brand-mark" width={size} height={size}
    src={ink ? "/favicon-paper-ink.svg" : "/favicon.svg"} />;
}
