import { CircleAlert, X } from "lucide-react";
import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";

export function DeviceNotice(props: {
  readonly onDismiss: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <div
      role="alert"
      className="flex items-start gap-2 border-b bg-destructive/5 px-3 py-2 text-xs text-destructive"
    >
      <CircleAlert className="mt-1 size-3.5 shrink-0" />
      <div
        className="max-h-32 min-w-0 flex-1 overflow-y-auto whitespace-pre-wrap break-words"
        tabIndex={0}
      >
        {props.children}
      </div>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`Dismiss device error`}
        onClick={props.onDismiss}
      >
        <X />
      </Button>
    </div>
  );
}
