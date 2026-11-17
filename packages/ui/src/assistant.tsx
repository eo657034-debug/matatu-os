import { useCallback, useEffect, useRef, useState } from "react";
import type { AssistantActionOutcome, AssistantHistory, AssistantMessage, AssistantReply, AssistantStatus, MfaScope, PendingAction } from "@matatu/shared-types";
import { Icon } from "./icons.js";
import "./assistant.css";

/** The subset of MatatuApiClient the dock uses; kept structural so ui stays dependency-free. */
export interface AssistantClient {
  assistantStatus(): Promise<AssistantStatus>;
  assistantHistory(saccoId: string): Promise<AssistantHistory>;
  assistantChat(saccoId: string, message: string): Promise<AssistantReply>;
  assistantConfirmAction(saccoId: string, actionId: string): Promise<AssistantActionOutcome>;
  assistantCancelAction(saccoId: string, actionId: string): Promise<AssistantActionOutcome>;
  mfaChallenge(scope: MfaScope, code: string): Promise<unknown>;
}

export interface AssistantDockProps {
  saccoId: string;
  client: AssistantClient;
  suggestions?: string[];
  /** Short line under the title, e.g. "SACCO Admin assistant". */
  subtitle?: string;
}

function describe(error: unknown): string {
  const candidate = error as { message?: string; code?: string };
  if (candidate?.code === "MFA_ENROLLMENT_REQUIRED") return "Add an authenticator app in Settings before this action.";
  if (candidate?.code === "MFA_STEP_UP_REQUIRED") return "Enter your authenticator code to confirm this action.";
  if (candidate?.code === "ASSISTANT_DAILY_LIMIT") return candidate.message ?? "The assistant reached today's limit.";
  return candidate?.message || "Something went wrong. Try again.";
}

type Challenge = { action: PendingAction; code: string; error: string | null };

export function AssistantDock({ saccoId, client, suggestions = [], subtitle }: AssistantDockProps) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [actions, setActions] = useState<PendingAction[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    client.assistantStatus()
      .then((status) => { if (!cancelled) setEnabled(status.enabled); })
      .catch(() => { if (!cancelled) setEnabled(false); });
    return () => { cancelled = true; };
  }, [client]);

  useEffect(() => {
    if (!open || !enabled) return;
    let cancelled = false;
    client.assistantHistory(saccoId)
      .then((history) => {
        if (cancelled) return;
        setMessages(history.messages);
        setActions(history.actions);
      })
      .catch((cause) => { if (!cancelled) setError(describe(cause)); });
    return () => { cancelled = true; };
  }, [client, open, enabled, saccoId]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [messages, actions, busy, challenge]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const send = useCallback(async (text: string) => {
    const message = text.trim();
    if (!message || busy) return;
    const optimistic: AssistantMessage = { id: `local-${Date.now()}`, role: "user", content: message, createdAt: new Date().toISOString() };
    setMessages((current) => [...current, optimistic]);
    setInput("");
    setBusy(true);
    setError(null);
    try {
      const reply = await client.assistantChat(saccoId, message);
      setMessages((current) => [...current.filter((item) => item.id !== optimistic.id), ...reply.messages]);
      if (reply.actions.length) {
        setActions((current) => [...reply.actions, ...current.filter((item) => !reply.actions.some((fresh) => fresh.id === item.id))]);
      }
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setBusy(false);
    }
  }, [busy, client, saccoId]);

  const submitAction = useCallback(async (action: PendingAction) => {
    setActionBusy(action.id);
    setError(null);
    try {
      await client.assistantConfirmAction(saccoId, action.id);
      setActions((current) => current.filter((item) => item.id !== action.id));
      setChallenge(null);
      setMessages((current) => [...current, {
        id: `local-done-${Date.now()}`,
        role: "assistant",
        content: `Confirmed: ${action.summary}`,
        createdAt: new Date().toISOString()
      }]);
    } catch (cause) {
      const code = (cause as { code?: string }).code;
      if (code === "MFA_STEP_UP_REQUIRED" || code === "MFA_ENROLLMENT_REQUIRED") {
        setChallenge({ action, code: "", error: code === "MFA_ENROLLMENT_REQUIRED" ? describe(cause) : null });
      } else {
        setError(describe(cause));
      }
    } finally {
      setActionBusy(null);
    }
  }, [client, saccoId]);

  const finishChallenge = useCallback(async () => {
    if (!challenge) return;
    const scope = challenge.action.scope;
    if (!scope) {
      setChallenge({ ...challenge, error: "This action did not say which code to use. Ask the assistant to start again." });
      return;
    }
    if (!/^\d{6}$/.test(challenge.code) && !/^[A-Za-z0-9-]{8,}$/.test(challenge.code)) {
      setChallenge({ ...challenge, error: "Enter the 6-digit code from your authenticator app." });
      return;
    }
    setActionBusy(challenge.action.id);
    try {
      await client.mfaChallenge(scope, challenge.code);
    } catch (cause) {
      setActionBusy(null);
      setChallenge({ ...challenge, error: describe(cause) });
      return;
    }
    setActionBusy(null);
    await submitAction(challenge.action);
  }, [challenge, client, submitAction]);

  const cancel = useCallback(async (action: PendingAction) => {
    setActionBusy(action.id);
    setError(null);
    try {
      await client.assistantCancelAction(saccoId, action.id);
      setActions((current) => current.filter((item) => item.id !== action.id));
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setActionBusy(null);
    }
  }, [client, saccoId]);

  if (enabled !== true) return null;

  return (
    <>
      {!open && (
        <button type="button" className="assistant-fab" onClick={() => setOpen(true)} aria-label="Open the assistant">
          <Icon name="spark" size={22} />
          <span>Assistant</span>
        </button>
      )}

      {open && (
        <section className="assistant-panel" aria-label="Matatu assistant">
          <header className="assistant-head">
            <div>
              <strong>Assistant</strong>
              {subtitle && <small>{subtitle}</small>}
            </div>
            <button type="button" className="assistant-close" onClick={() => setOpen(false)} aria-label="Close the assistant">
              <Icon name="close" size={20} />
            </button>
          </header>

          <div className="assistant-list" ref={listRef} aria-live="polite">
            {messages.length === 0 && !busy && (
              <div className="assistant-empty">
                <Icon name="spark" size={26} />
                <p>Ask about money, trips, the road, or say what you want done. I work as you, so anything I do follows your own permissions.</p>
                {suggestions.length > 0 && (
                  <div className="assistant-chips">
                    {suggestions.map((suggestion) => (
                      <button key={suggestion} type="button" onClick={() => void send(suggestion)}>{suggestion}</button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {messages.map((message) => (
              <div key={message.id} className={`assistant-msg ${message.role}`}>
                {message.content}
              </div>
            ))}

            {actions.map((action) => (
              <div key={action.id} className="assistant-action">
                <div className="assistant-action-title">
                  <Icon name="warn" size={18} />
                  <span>Needs your confirmation</span>
                </div>
                <p>{action.summary}</p>
                <small>Expires {new Date(action.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</small>

                {challenge && challenge.action.id === action.id ? (
                  <div className="assistant-challenge">
                    <label htmlFor={`assistant-code-${action.id}`}>Authenticator code</label>
                    <input
                      id={`assistant-code-${action.id}`}
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={challenge.code}
                      onChange={(event) => setChallenge({ ...challenge, code: event.target.value.trim(), error: null })}
                      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void finishChallenge(); } }}
                      placeholder="123456"
                    />
                    {challenge.error && <small className="assistant-error">{challenge.error}</small>}
                    <div className="assistant-action-buttons">
                      <button type="button" className="primary" disabled={actionBusy === action.id} onClick={() => void finishChallenge()}>
                        {actionBusy === action.id ? "Checking…" : "Confirm"}
                      </button>
                      <button type="button" disabled={actionBusy === action.id} onClick={() => setChallenge(null)}>Back</button>
                    </div>
                  </div>
                ) : (
                  <div className="assistant-action-buttons">
                    <button type="button" className="primary" disabled={actionBusy === action.id} onClick={() => void submitAction(action)}>
                      {actionBusy === action.id ? "Working…" : "Confirm"}
                    </button>
                    <button type="button" disabled={actionBusy === action.id} onClick={() => void cancel(action)}>Cancel</button>
                  </div>
                )}
              </div>
            ))}

            {busy && <div className="assistant-msg assistant thinking">Working on it…</div>}
            {error && <p className="assistant-error">{error}</p>}
          </div>

          <form
            className="assistant-input"
            onSubmit={(event) => { event.preventDefault(); void send(input); }}
          >
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              maxLength={2000}
              placeholder="Ask or tell me what to do…"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send(input);
                }
              }}
            />
            <button type="submit" disabled={busy || input.trim().length === 0} aria-label="Send">
              <Icon name="arrowRight" size={20} />
            </button>
          </form>
          <p className="assistant-note">Money and cancellations always ask for your confirmation and authenticator code.</p>
        </section>
      )}
    </>
  );
}
