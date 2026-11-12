import { useEffect, useState } from "react";
import { Icon } from "./icons.js";
import "./install.css";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

type InstallOutcome = "accepted" | "dismissed" | "unavailable";

let promptEvent: BeforeInstallPromptEvent | null = null;
let installedFlag = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

if (typeof window !== "undefined") {
  installedFlag = window.matchMedia?.("(display-mode: standalone)").matches === true
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    promptEvent = event as BeforeInstallPromptEvent;
    emit();
  });
  window.addEventListener("appinstalled", () => {
    promptEvent = null;
    installedFlag = true;
    emit();
  });
}

function platform(): "ios" | "android" | "desktop" {
  if (typeof navigator === "undefined") return "desktop";
  if (/iphone|ipad|ipod/i.test(navigator.userAgent)) return "ios";
  if (/android/i.test(navigator.userAgent)) return "android";
  return "desktop";
}

/**
 * True once the browser offers its native install prompt, with a fallback that
 * shows the right manual steps on browsers that never fire it (iOS Safari).
 */
export function useInstallPrompt() {
  const [state, setState] = useState({ canInstall: promptEvent !== null, installed: installedFlag });

  useEffect(() => {
    const update = () => setState({ canInstall: promptEvent !== null, installed: installedFlag });
    listeners.add(update);
    update();
    return () => { listeners.delete(update); };
  }, []);

  async function install(): Promise<InstallOutcome> {
    if (!promptEvent) return "unavailable";
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    promptEvent = null;
    if (choice.outcome === "accepted") installedFlag = true;
    emit();
    return choice.outcome;
  }

  return { ...state, install };
}

export interface InstallAppProps {
  appName: string;
  compact?: boolean;
  className?: string;
}

export function InstallApp({ appName, compact = false, className }: InstallAppProps) {
  const { canInstall, installed, install } = useInstallPrompt();
  const [message, setMessage] = useState<string | null>(null);

  if (installed) {
    return <div className={`install-app installed${className ? ` ${className}` : ""}`} data-compact={compact || undefined}>
      <Icon name="check" size={20} />
      <div><strong>{appName} is on this device</strong><small>Open it from your home screen or Start menu.</small></div>
    </div>;
  }

  const device = platform();
  const steps = device === "ios"
    ? "On iPhone or iPad: tap Share, then Add to Home Screen."
    : device === "android"
      ? "On Android: open the browser menu and choose Install app or Add to Home screen."
      : "On this computer: open Edge or Chrome, then choose Apps → Install this site as an app.";

  return <div className={`install-app${className ? ` ${className}` : ""}`} data-compact={compact || undefined}>
    <Icon name="download" size={20} />
    <div>
      <strong>Get {appName}</strong>
      <small>{canInstall ? "Install it on this device for one-tap access, even without the browser tab open." : steps}</small>
      {message && <small role="status">{message}</small>}
    </div>
    {canInstall && <button type="button" className="install-action" onClick={async () => {
      const outcome = await install();
      if (outcome === "dismissed") setMessage("Installation cancelled. You can try again whenever you like.");
    }}>INSTALL</button>}
  </div>;
}
