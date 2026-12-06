import * as React from "react";
import * as Schema from "effect/Schema";

export class ClipboardApiUnavailableError extends Schema.TaggedError<ClipboardApiUnavailableError>()(
  "ClipboardApiUnavailableError",
  {
    target: Schema.String,
  },
) {
  override get message(): string {
    return `Clipboard API is unavailable while copying ${this.target}.`;
  }
}

export class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()(
  "ClipboardWriteError",
  {
    target: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to copy ${this.target} to the clipboard.`;
  }
}

export const CLIPBOARD_COPY_FAILED_DESCRIPTION =
  "Couldn't copy to the clipboard. Select the text and press Ctrl+C.";

export function isClipboardTextWriteSupported(): boolean {
  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.writeClipboardText === "function"
  ) {
    return true;
  }
  return typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";
}

export async function writeTextToClipboard(value: string, target = "text") {
  const nativeWrite =
    typeof window !== "undefined" && typeof window.desktopBridge?.writeClipboardText === "function"
      ? window.desktopBridge.writeClipboardText
      : undefined;
  const browserWrite =
    typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function"
      ? navigator.clipboard.writeText.bind(navigator.clipboard)
      : undefined;

  if (!nativeWrite && !browserWrite) {
    throw new ClipboardApiUnavailableError({
      target,
    });
  }

  if (!value) return false;

  try {
    if (nativeWrite) {
      await nativeWrite(value);
    } else {
      await browserWrite!(value);
    }
    return true;
  } catch (cause) {
    throw new ClipboardWriteError({
      target,
      cause,
    });
  }
}

export async function readTextFromClipboard(): Promise<string> {
  if (
    typeof window !== "undefined" &&
    typeof window.desktopBridge?.readClipboardText === "function"
  ) {
    return window.desktopBridge.readClipboardText();
  }
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
    return navigator.clipboard.readText();
  }
  throw new ClipboardApiUnavailableError({ target: "clipboard" });
}

export function useCopyToClipboard<TContext = void>({
  timeout = 2000,
  target = "text",
  onCopy,
  onError,
}: {
  timeout?: number;
  target?: string;
  onCopy?: (ctx: TContext) => void;
  onError?: (error: Error, ctx: TContext) => void;
} = {}): { copyToClipboard: (value: string, ctx: TContext) => void; isCopied: boolean } {
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutIdRef = React.useRef<NodeJS.Timeout | null>(null);
  const onCopyRef = React.useRef(onCopy);
  const onErrorRef = React.useRef(onError);
  const targetRef = React.useRef(target);
  const timeoutRef = React.useRef(timeout);

  React.useLayoutEffect(() => {
    onCopyRef.current = onCopy;
    onErrorRef.current = onError;
    targetRef.current = target;
    timeoutRef.current = timeout;
  }, [onCopy, onError, target, timeout]);

  const copyToClipboard = React.useCallback((value: string, ctx: TContext): void => {
    void writeTextToClipboard(value, targetRef.current).then(
      (didCopy) => {
        if (!didCopy) return;
        if (timeoutIdRef.current) {
          clearTimeout(timeoutIdRef.current);
        }
        setIsCopied(true);

        onCopyRef.current?.(ctx);

        if (timeoutRef.current !== 0) {
          timeoutIdRef.current = setTimeout(() => {
            setIsCopied(false);
            timeoutIdRef.current = null;
          }, timeoutRef.current);
        }
      },
      (error) => {
        console.error(error);
        onErrorRef.current?.(error, ctx);
      },
    );
  }, []);

  // Cleanup timeout on unmount
  React.useEffect(() => {
    return (): void => {
      if (timeoutIdRef.current) {
        clearTimeout(timeoutIdRef.current);
      }
    };
  }, []);

  return { copyToClipboard, isCopied };
}
