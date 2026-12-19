import {
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { t, useLocale } from "./i18n/index.js";
import { formatNumber } from "./i18n/format.js";
import { createPortal } from "react-dom";
import {
  Mic,
  Square,
  X,
  Pause,
  ChevronLeft,
  ChevronRight,
  Play,
  ListMusic,
  LoaderCircle,
  Info,
} from "lucide-react";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Select,
  Slider,
  Textarea,
} from "./components/ui/index.js";
import {
  scopedStorage,
  type SpeechScope,
  type WorkspaceClient,
} from "./client.js";
import { SpeechCapture } from "./speech-capture.js";
import { SpeechQueue } from "./speech-queue.js";
import { LiveDictation } from "./live-dictation.js";
import { speechFrameMilliseconds } from "../../../packages/core/src/speech-stream.js";
import { ReadAloud, type ReaderState } from "./read-aloud.js";
import { SpeechServiceDetails } from "./SpeechServiceDetails.js";
import {
  readingChunks,
  readingChapters,
} from "../../../packages/core/src/reading.js";

export function SpeechDialog({
  client,
  scope,
  title,
  onClose,
  onInsert,
  inlineTarget,
  onTranscript,
  controls,
  onRecording,
  onNotice,
  transcriptLimit = 30000,
}: {
  inlineTarget?: HTMLElement;
  onTranscript?: (text: string, previous: string) => void;
  transcriptLimit?: number;
  controls?: Ref<{ toggle(): void; interrupt(): void }>;
  onRecording?: (recording: boolean) => void;
  onNotice?: (message: string) => void;
  client: WorkspaceClient;
  scope: SpeechScope;
  title: string;
  onClose(): void;
  onInsert(text: string): void;
}) {
  useLocale();
  const capture = useRef<SpeechCapture | null>(null),
    timer = useRef<ReturnType<typeof setInterval> | null>(null),
    alive = useRef(true),
    epoch = useRef(0);
  const [phase, setPhase] = useState<
      "idle" | "permission" | "recording" | "finishing"
    >("idle"),
    [seconds, setSeconds] = useState(0),
    [text, setText] = useState(""),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [pending, setPending] = useState(0),
    [attempt, setAttempt] = useState({ finished: false, hasText: false }),
    [configured, setConfigured] = useState<boolean | null>(null),
    [service, setService] = useState<{
      provider: string;
      label: string;
    } | null>(null),
    [consentOpen, setConsentOpen] = useState(false),
    [consentInfoOnly, setConsentInfoOnly] = useState(false),
    [speechStatus, setSpeechStatus] = useState<Awaited<
      ReturnType<WorkspaceClient["speechStatus"]>
    > | null>(null),
    [statusFailed, setStatusFailed] = useState(false),
    [statusAttempt, setStatusAttempt] = useState(0),
    [confirmDiscard, setConfirmDiscard] = useState(false),
    [level, setLevel] = useState(0),
    [saving, setSaving] = useState(false);
  const [storage] = useState(() => scopedStorage());
  const consentKey = (provider: string) => `dictation-consent:v1:${provider}`;
  const queue = useRef<SpeechQueue | null>(null);
  const live = useRef<LiveDictation | null>(null);
  const voiceDialogRef = useRef<HTMLDialogElement>(null);
  const focusBeforeDiscard = useRef<HTMLElement | null>(null);
  const discardTitleId = useId();
  function makeQueue() {
    return new SpeechQueue({
      transcribe: (wav, signal) => client.transcribe(scope, wav, signal),
      text: (value) => {
        if (alive.current) {
          setAttempt((previous) => ({ ...previous, hasText: true }));
          setText((previous) => (previous ? previous + "\n" + value : value));
        }
      },
      changed: (count, message) => {
        if (alive.current) {
          setPending(count);
          if (message) setError(message);
        }
      },
      pressure: () => {
        if (alive.current && capture.current) {
          setNotice(t("conversation.speech.pressureNotice"));
          void finish();
        }
      },
    });
  }
  function clearTimer() {
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
  }
  function cancel() {
    epoch.current++;
    capture.current?.cancel();
    capture.current = null;
    clearTimer();
    queue.current?.cancel();
    live.current?.cancel();
    live.current = null;
  }
  async function finish() {
    const current = capture.current;
    if (!current) return;
    const token = epoch.current,
      session = live.current;
    capture.current = null;
    clearTimer();
    setPhase("finishing");
    try {
      await current.finish();
      await session?.finish();
      if (alive.current && token === epoch.current)
        setAttempt((previous) => ({ ...previous, finished: true }));
    } catch (e) {
      session?.cancel();
      if (alive.current && token === epoch.current)
        setError(
          e instanceof Error
            ? e.message
            : t("conversation.speech.finishFailed"),
        );
    } finally {
      if (alive.current && token === epoch.current) setPhase("idle");
    }
  }
  useEffect(() => {
    onRecording?.(phase === "recording");
  }, [phase]);
  useImperativeHandle(controls, () => ({
    interrupt() {
      if (phase === "idle") return;
      cancel();
      setPhase("idle");
      setNotice(t("conversation.speech.stoppedEdit"));
    },
    toggle() {
      if (phase === "permission") {
        cancel();
        setPhase("idle");
      } else if (capture.current) void finish();
      else if (!busy) requestStart();
    },
  }));
  useEffect(() => {
    alive.current = true;
    queue.current = makeQueue();
    const hidden = () => {
      if (document.hidden && (capture.current || live.current?.active)) {
        if (inlineTarget) {
          cancel();
          setPhase("idle");
          setNotice(t("conversation.speech.hiddenStopped"));
        } else {
          setNotice(t("conversation.speech.hiddenFinishing"));
          void finish();
        }
      }
    };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      alive.current = false;
      cancel();
      onRecording?.(false);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setStatusFailed(false);
    if (statusAttempt > 0) setError("");
    void client
      .speechStatus(controller.signal)
      .then((s) => {
        if (controller.signal.aborted) return;
        setSpeechStatus(s);
        setConfigured(
          s.configured &&
            !!s.provider &&
            (!inlineTarget || s.streaming === true),
        );
        if (!s.configured || !s.provider) return;
        if (inlineTarget && !s.streaming) {
          setError(t("conversation.speech.noStreaming"));
          return;
        }
        const next = {
          provider: s.provider,
          label:
            s.providerLabel ||
            (s.provider === "doubao"
              ? t("conversation.speechService.doubao")
              : s.provider),
        };
        setService(next);
        if (inlineTarget && !capture.current && !live.current?.active) {
          // Only a previously approved, named service may start immediately.
          // This record is local to the current center and principal.
          if (storage.readLocal(consentKey(next.provider), false)) void start();
          else setConsentOpen(true);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatusFailed(true);
          setError(t("conversation.speech.configReadFailed"));
        }
      });
    return () => {
      controller.abort();
    };
  }, [statusAttempt]);
  function requestStart() {
    if (!service || !configured || busy) return;
    if (inlineTarget && !storage.readLocal(consentKey(service.provider), false)) {
      setConsentInfoOnly(false);
      setConsentOpen(true);
    } else void start();
  }
  async function start() {
    if (!alive.current || document.hidden || capture.current) return;
    const token = ++epoch.current;
    setError("");
    setNotice("");
    setAttempt({ finished: false, hasText: false });
    setPhase("permission");
    let session: LiveDictation | undefined;
    if (inlineTarget) {
      let call: ReturnType<WorkspaceClient["createSpeechStream"]>;
      try {
        call = client.createSpeechStream(scope);
      } catch {
        setPhase("idle");
        setError(t("conversation.speech.connectionChanged"));
        return;
      }
      session = new LiveDictation(
        call,
        (value, previous) => {
          if (!alive.current || token !== epoch.current) return;
          if (value.length > transcriptLimit)
            throw new Error(t("conversation.speech.lengthLimitReached"));
          onTranscript?.(value, previous);
          setAttempt((old) => ({ ...old, hasText: !!value.trim() }));
        },
        (message) => {
          if (!alive.current || token !== epoch.current) return;
          capture.current?.cancel();
          capture.current = null;
          clearTimer();
          setError(message);
          setPhase("idle");
        },
        () => {
          if (!alive.current || token !== epoch.current) return;
          capture.current?.cancel();
          capture.current = null;
          clearTimer();
          setAttempt((old) => ({ ...old, finished: true }));
          setPhase("idle");
        },
      );
      live.current = session;
    }
    const current = new SpeechCapture(
      (wav) => queue.current!.enqueue(wav),
      (message) => {
        if (alive.current) {
          setError(message);
          void finish();
        }
      },
      (value) => {
        if (alive.current) setLevel(value);
      },
      session
        ? {
            frameSeconds: speechFrameMilliseconds / 1000,
            pcm: (data) => session!.enqueue(data),
          }
        : undefined,
    );
    capture.current = current;
    try {
      await current.start();
      if (
        alive.current &&
        token === epoch.current &&
        capture.current === current
      )
        await session?.start();
      if (
        !alive.current ||
        token !== epoch.current ||
        capture.current !== current
      ) {
        current.cancel();
        return;
      }
      const started = Date.now(),
        previous = seconds;
      timer.current = setInterval(
        () => setSeconds(previous + Math.floor((Date.now() - started) / 1000)),
        200,
      );
      setPhase("recording");
    } catch (e) {
      if (alive.current && token === epoch.current) {
        session?.cancel();
        capture.current = null;
        setPhase("idle");
        setError(
          e instanceof Error ? e.message : t("conversation.speech.startFailed"),
        );
      }
    }
  }
  const active = phase !== "idle",
    busy = active || pending > 0 || saving,
    emptyResult =
      attempt.finished &&
      !attempt.hasText &&
      !active &&
      pending === 0 &&
      !error;
  if (inlineTarget && consentOpen)
    return (
      <Dialog
        className="dictation-consent"
        aria-label={t("conversation.speech.consentDialogLabel")}
        size="sm"
        onClose={() => {
          setConsentOpen(false);
          if (consentInfoOnly) setConsentInfoOnly(false);
          else onClose();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t("conversation.speech.consentTitle", {
              service: service?.label ?? "",
            })}
          </DialogTitle>
          <DialogClose
            aria-label={t("conversation.speech.consentCloseLabel")}
            onClick={() => {
              setConsentOpen(false);
              if (consentInfoOnly) setConsentInfoOnly(false);
              else onClose();
            }}
          />
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t("conversation.speech.consentDesc", {
              service: service?.label ?? "",
            })}
          </DialogDescription>
          {service && storage.readLocal(consentKey(service.provider), false) && (
            <div>
              <Button
                variant="destructive-ghost"
                size="sm"
                onClick={() => {
                  try {
                    storage.writeLocal(consentKey(service.provider), false);
                  } catch {
                    setError(t("conversation.speech.revokeFailed"));
                    return;
                  }
                  setConsentOpen(false);
                  setConsentInfoOnly(false);
                  onClose();
                }}
              >
                {t("conversation.speech.revokeAction")}
              </Button>
            </div>
          )}
          {error && <FieldError>{error}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            variant={consentInfoOnly ? "primary" : "secondary"}
            onClick={() => {
              setConsentOpen(false);
              if (consentInfoOnly) setConsentInfoOnly(false);
              else onClose();
            }}
          >
            {consentInfoOnly
              ? t("conversation.speech.close")
              : t("conversation.speech.notNow")}
          </Button>
          {!consentInfoOnly && (
            <Button
              variant="primary"
              disabled={!service}
              onClick={() => {
                if (!service) return;
                try {
                  storage.writeLocal(consentKey(service.provider), true);
                } catch {
                  setError(t("conversation.speech.saveConsentFailed"));
                  return;
                }
                setConsentOpen(false);
                setConsentInfoOnly(false);
                void start();
              }}
            >
              {t("conversation.speech.allowAndStart")}
            </Button>
          )}
        </DialogFooter>
      </Dialog>
    );
  if (inlineTarget)
    return createPortal(
      <section
        className="inline-dictation"
        aria-label={t("conversation.speech.dictationLabel")}
        data-recording={phase === "recording"}
      >
        <div className="dictation-controls">
          <Mic aria-hidden="true" />
          <span role="status">
            {phase === "recording"
              ? t("conversation.speech.dictatingSeconds", { seconds })
              : phase === "permission"
                ? t("conversation.speech.connectingMic")
                : phase === "finishing"
                  ? t("conversation.speech.finishing")
                  : pending
                    ? t("conversation.speech.recognizingChunks", {
                        count: pending,
                      })
                    : emptyResult
                      ? t("conversation.speech.emptyDictation")
                      : configured === null
                        ? t("conversation.speech.connectingService")
                        : t("conversation.speech.dictationStopped")}
          </span>
          {phase === "recording" && (
            <meter
              className="dictation-level"
              aria-label={t("conversation.speech.micLevelLabel")}
              min={0}
              max={1}
              value={level}
            />
          )}
          {phase === "recording" ? (
            <Button variant="secondary" size="xs" onClick={() => void finish()}>
              <Square />
              {t("conversation.speech.stopDictation")}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="xs"
              disabled={busy || configured !== true}
              onClick={requestStart}
            >
              {t("conversation.speech.startDictation")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("conversation.speech.serviceConsentAria")}
            title={t("conversation.speech.serviceConsentTitle", {
              service: service?.label ?? t("conversation.speech.unconfigured"),
            })}
            disabled={busy || !service}
            onClick={() => {
              setError("");
              setConsentInfoOnly(true);
              setConsentOpen(true);
            }}
          >
            <Info />
          </Button>
          {error && pending > 0 && !active && (
            <Button
              variant="secondary"
              size="xs"
              onClick={() => {
                setError("");
                queue.current!.retry();
              }}
            >
              {t("conversation.speech.retryRecognition")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("conversation.speech.closeDictation")}
            title={t("conversation.speech.closeDictationTitle")}
            onClick={() => {
              cancel();
              onClose();
            }}
          >
            <X />
          </Button>
        </div>
        {error && <p role="alert">{error}</p>}
        {statusFailed && !busy && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setStatusAttempt((n) => n + 1)}
          >
            {t("conversation.speech.retryConfig")}
          </Button>
        )}
        {notice && <p role="status">{notice}</p>}
        {configured === false && !error && (
          <p role="status">{t("conversation.speech.notConfigured")}</p>
        )}
      </section>,
      inlineTarget,
    );
  function openConfirmDiscard() {
    focusBeforeDiscard.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setConfirmDiscard(true);
  }
  function closeConfirmDiscard() {
    setConfirmDiscard(false);
    requestAnimationFrame(() => {
      const dialog = voiceDialogRef.current;
      if (!dialog?.open) return;
      const prev = focusBeforeDiscard.current;
      if (prev && dialog.contains(prev)) {
        prev.focus({ preventScroll: true });
      } else {
        dialog
          .querySelector<HTMLElement>(
            "textarea, button:not(:disabled), [tabindex]:not([tabindex='-1'])",
          )
          ?.focus({ preventScroll: true });
      }
    });
  }
  function requestClose() {
    if (saving) return;
    if (text.trim()) {
      openConfirmDiscard();
      return;
    }
    cancel();
    onClose();
  }
  return (
    <>
      <Dialog
        ref={voiceDialogRef}
        className="voice-dialog"
        aria-label={t("conversation.speech.voiceDialogLabel")}
        size="lg"
        busy={saving}
        onCancel={(event) => {
          if (saving || text.trim()) {
            event.preventDefault();
            if (!saving) openConfirmDiscard();
          }
        }}
        onClose={() => {
          cancel();
          onClose();
        }}
      >
        <DialogHeader>
          <div className="flex items-baseline gap-2 min-w-0">
            <DialogTitle>{t("conversation.speech.voiceDialogTitle")}</DialogTitle>
            <small className="text-muted-foreground truncate">
              {title}
              {scope.revision ? " · v" + scope.revision : ""}
            </small>
          </div>
          <DialogClose
            aria-label={t("conversation.speech.voiceCloseLabel")}
            disabled={saving}
            onClick={requestClose}
          />
        </DialogHeader>
        <SpeechServiceDetails
          client={client}
          mode="dictate"
          useProvided
          providedStatus={speechStatus}
          providedFailed={statusFailed}
        />
      {configured === false && (
        <p role="status">{t("conversation.speech.notConfigured")}</p>
      )}
      <div className="voice-recorder" data-recording={phase === "recording"}>
        <Mic aria-hidden="true" />
        <strong>
          {phase === "recording"
            ? t("conversation.speech.recording")
            : phase === "permission"
              ? t("conversation.speech.waitingMic")
              : phase === "finishing"
                ? t("conversation.speech.endingCapture")
                : pending
                  ? t("conversation.speech.transcribing")
                  : emptyResult
                    ? t("conversation.speech.emptyRecording")
                    : t("conversation.speech.idle")}
        </strong>
        <span>
          {String(Math.floor(seconds / 60)).padStart(2, "0")}:
          {String(seconds % 60).padStart(2, "0")}
        </span>
      </div>
      <div className="inline">
        {phase === "recording" ? (
          <Button variant="destructive" onClick={() => void finish()}>
            <Square size={14} aria-hidden="true" />
            {t("conversation.speech.stopRecording")}
          </Button>
        ) : (
          <Button
            variant="primary"
            disabled={busy || configured !== true}
            onClick={() => void start()}
          >
            <Mic size={14} aria-hidden="true" />
            {seconds
              ? t("conversation.speech.continueInput")
              : t("conversation.speech.startRecording")}
          </Button>
        )}
        {error && pending > 0 && !active && (
          <Button
            variant="secondary"
            onClick={() => {
              setError("");
              queue.current!.retry();
            }}
          >
            {t("conversation.speech.retryRecognition")}
          </Button>
        )}
        {pending > 0 && !active && (
          <Button
            variant="ghost"
            onClick={() => {
              queue.current!.cancel();
              queue.current = makeQueue();
              setPending(0);
              setError("");
              setAttempt({ finished: false, hasText: false });
              setNotice(t("conversation.speech.discardedPending"));
            }}
          >
            {t("conversation.speech.discardPending")}
          </Button>
        )}
        {pending > 0 && (
          <small role="status">
            {t("conversation.speech.pendingChunks", { count: pending })}
          </small>
        )}
      </div>
      <Field>
        {t("conversation.speech.confirmText")}
        <Textarea
          aria-label={t("conversation.speech.transcriptAria")}
          placeholder={t("conversation.speech.transcriptPlaceholder")}
          rows={7}
          value={text}
          disabled={busy}
          onChange={(e) => setText(e.target.value)}
        />
      </Field>
      {notice && (
        <p role="status" className="muted">
          {notice}
        </p>
      )}
      {error && <FieldError>{error}</FieldError>}
      {statusFailed && !busy && (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => setStatusAttempt((n) => n + 1)}
        >
          {t("conversation.speech.retryConfig")}
        </Button>
      )}
      <DialogFooter>
        {!!text.trim() && (
          <small className="mr-auto text-xs text-muted-foreground">
            {t("conversation.speech.closeWillDiscard")}
          </small>
        )}
        <Button variant="secondary" disabled={saving} onClick={requestClose}>
          {t("conversation.speech.cancel")}
        </Button>
        <Button
          variant="secondary"
          disabled={busy || !text.trim()}
          aria-busy={saving}
          onClick={async () => {
            setSaving(true);
            setError("");
            try {
              await client.execute({
                type: "create-artifact",
                projectId: scope.projectId,
                title:
                  title.slice(0, 160) + t("conversation.speech.docTitleSuffix"),
                content: { kind: "document", markdown: text },
              });
              if (!alive.current) return;
              onNotice?.(t("conversation.speech.savedDocNotice"));
              cancel();
              onClose();
            } catch (e) {
              if (alive.current)
                setError(
                  e instanceof Error
                    ? e.message
                    : t("conversation.speech.saveFailed"),
                );
            } finally {
              if (alive.current) setSaving(false);
            }
          }}
        >
          {saving ? (
            <>
              <LoaderCircle className="spin" size={14} aria-hidden="true" />
              {t("conversation.speech.saving")}
            </>
          ) : (
            t("conversation.speech.saveAsDoc")
          )}
        </Button>
        <Button
          variant="primary"
          disabled={busy || !text.trim()}
          onClick={() => {
            try {
              onInsert(text);
            } catch (e) {
              setError(
                e instanceof Error
                  ? e.message
                  : t("conversation.speech.insertFailed"),
              );
            }
          }}
        >
          {t("conversation.speech.insertToComposer")}
        </Button>
      </DialogFooter>
    </Dialog>
      {confirmDiscard && (
        <Dialog
          open
          size="sm"
          aria-labelledby={discardTitleId}
          onClose={closeConfirmDiscard}
        >
          <DialogHeader>
            <DialogTitle id={discardTitleId}>
              {t("conversation.speech.discardConfirmTitle")}
            </DialogTitle>
            <DialogClose onClick={closeConfirmDiscard} />
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t("conversation.speech.discardConfirmBody")}
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="secondary"
              onClick={closeConfirmDiscard}
            >
              {t("conversation.speech.continueEditing")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setConfirmDiscard(false);
                cancel();
                onClose();
              }}
            >
              {t("conversation.speech.discardAndClose")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </>
  );
}

export function ReadAloudDialog({
  client,
  scope,
  title,
  source,
  detached = false,
  onOpenSource,
  onClose,
}: {
  client: WorkspaceClient;
  scope: SpeechScope;
  title: string;
  source: string;
  detached?: boolean;
  onOpenSource?: () => void;
  onClose(): void;
}) {
  const locale = useLocale();
  const player = useRef<ReadAloud | null>(null);
  const chunks = useMemo(() => readingChunks(source), [source]);
  const chapters = useMemo(
    () => readingChapters(source, chunks),
    [source, chunks],
  );
  const [state, setState] = useState<ReaderState>({
      index: 0,
      seconds: 0,
      rate: 1,
      complete: false,
      phase: "idle",
      error: "",
      duration: null,
    }),
    [ready, setReady] = useState(false),
    [storageError, setStorageError] = useState(""),
    [detailsOpen, setDetailsOpen] = useState(false);
  const [storage] = useState(() => scopedStorage());
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(source),
      );
      if (cancelled) return;
      const hash = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const key =
        "reading:" +
        (scope.artifactId ?? scope.projectId) +
        ":" +
        (scope.revision ?? 0) +
        ":" +
        hash;
      const reader = new ReadAloud({
        source,
        chunks,
        progress: storage.readLocal(key, null),
        synthesize: (text, signal) => client.synthesize(scope, text, signal),
        changed: (next) => {
          if (!cancelled) setState({ ...next });
        },
        save: (progress) => {
          try {
            storage.writeLocal(key, progress);
          } catch {
            if (!cancelled)
              setStorageError(t("conversation.readAloud.saveProgressFailed"));
          }
        },
      });
      player.current = reader;
      setState({ ...reader.state });
      setReady(true);
    })().catch(() => {
      if (!cancelled)
        setStorageError(t("conversation.readAloud.prepareFailed"));
    });
    // Switching applications is normal while listening; closing saves and stops.
    return () => {
      cancelled = true;
      player.current?.dispose();
      player.current = null;
    };
  }, []);
  const active = state.phase === "loading" || state.phase === "playing";
  const chunk = chunks[state.index];
  function seek(index: number) {
    player.current?.seek(index);
  }
  const single = chunks.length <= 1;
  const fraction = state.duration
    ? Math.min(1, state.seconds / state.duration)
    : 0;
  const progressMax = single ? (state.duration ?? 1) : chunks.length;
  const progress = state.complete
    ? progressMax
    : single
      ? state.duration
        ? state.seconds
        : 0
      : state.index + fraction;
  const time = (seconds: number) =>
    `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  const playLabel = state.complete
    ? t("conversation.readAloud.restart")
    : state.phase === "paused" || state.index > 0 || state.seconds > 0
      ? t("conversation.readAloud.resume")
      : t("conversation.readAloud.play");
  return (
    <section
      className="read-aloud-player"
      aria-label={t("conversation.readAloud.playerLabel")}
    >
      <div className="reading-transport">
        <Button
          unstyled
          className="reading-play"
          aria-label={active ? t("conversation.readAloud.pause") : playLabel}
          title={active ? t("conversation.readAloud.pause") : playLabel}
          disabled={!ready || !source.trim()}
          onClick={() =>
            active ? player.current?.pause() : void player.current?.play()
          }
        >
          {state.phase === "loading" ? (
            <LoaderCircle className="reading-loading" />
          ) : active ? (
            <Pause />
          ) : (
            <Play />
          )}
        </Button>
        <div className="reading-timeline">
          <div className="reading-status-line">
            <span role="status">
              {state.phase === "loading"
                ? t("conversation.readAloud.loadingAudio")
                : state.complete
                  ? t("conversation.readAloud.completed")
                  : state.phase === "playing"
                    ? t("conversation.readAloud.playing")
                    : state.phase === "paused"
                      ? t("conversation.readAloud.paused")
                      : state.phase === "error"
                        ? t("conversation.readAloud.incomplete")
                        : t("conversation.readAloud.notPlaying")}
            </span>
            <span className="reading-time">
              {!single &&
                t("conversation.readAloud.chunkShort", {
                  current: state.index + 1,
                  total: chunks.length,
                })}
              {time(
                state.complete
                  ? (state.duration ?? state.seconds)
                  : state.seconds,
              )}
              {single && ` / ${state.duration ? time(state.duration) : "—:—"}`}
            </span>
          </div>
          {detached && onOpenSource && (
            <Button
              unstyled
              type="button"
              className="read-aloud-source-link"
              title={t("conversation.readAloud.backToSource", { title })}
              onClick={onOpenSource}
            >
              {t("conversation.readAloud.nowReading", { title })}
            </Button>
          )}
          <Slider
            unstyled
            aria-label={t("conversation.readAloud.progressLabel")}
            aria-valuetext={
              single
                ? `${time(state.seconds)} / ${state.duration ? time(state.duration) : t("conversation.readAloud.notLoaded")}`
                : t("conversation.readAloud.chunkProgress", {
                    current: state.index + 1,
                    total: chunks.length,
                    time: time(state.seconds),
                  })
            }
            min={0}
            max={progressMax}
            step={single ? 0.05 : 0.001}
            value={Math.min(progress, progressMax)}
            disabled={!ready || (single && !state.duration)}
            style={{
              backgroundSize: `${100 * Math.min(progress / progressMax, 1)}% 3px`,
            }}
            onChange={(e) => {
              const value = Number(e.target.value);
              if (single) player.current?.seekSeconds(value);
              else {
                const index = Math.min(chunks.length - 1, Math.floor(value));
                if (index === state.index && state.duration)
                  player.current?.seekSeconds((value - index) * state.duration);
                else seek(index);
              }
            }}
          />
        </div>
        <Select
          className="reading-rate w-auto"
          aria-label={t("conversation.readAloud.rateLabel")}
          title={t("conversation.readAloud.rateLabel")}
          value={state.rate}
          disabled={!ready}
          onChange={(e) => player.current?.rate(Number(e.target.value))}
        >
          {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
            <option key={rate} value={rate}>
              {rate}×
            </option>
          ))}
        </Select>
        <Button
          variant="ghost"
          size="icon-sm"
          className="reading-details-toggle"
          aria-label={t("conversation.readAloud.chaptersLabel")}
          aria-expanded={detailsOpen}
          title={t("conversation.readAloud.chaptersLabel")}
          onClick={() => setDetailsOpen(!detailsOpen)}
        >
          <ListMusic />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("conversation.readAloud.closeLabel")}
          title={t("conversation.readAloud.closeTitle")}
          onClick={onClose}
        >
          <X />
        </Button>
      </div>
      {detailsOpen && (
        <div className="reading-details">
          <div className="reading-source">
            <span title={title}>{title}</span>
            <small>
              {scope.revision ? `v${scope.revision} · ` : ""}
              {t("conversation.readAloud.charCount", {
                count: formatNumber(source.length, undefined, locale),
              })}
            </small>
          </div>
          {(chapters.length > 0 ||
            !single ||
            active ||
            state.phase === "paused") && (
            <div className="reading-navigation">
              {chapters.length > 0 && (
                <Select
                  aria-label={t("conversation.readAloud.chapterSelect")}
                  value=""
                  disabled={!ready}
                  onChange={(e) => seek(Number(e.target.value))}
                >
                  <option value="" disabled>
                    {t("conversation.readAloud.jumpChapter")}
                  </option>
                  {chapters.map((c, i) => (
                    <option key={i} value={c.chunk}>
                      {c.title}
                    </option>
                  ))}
                </Select>
              )}
              {!single && (
                <>
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    aria-label={t("conversation.readAloud.prevChunk")}
                    disabled={!ready || state.index === 0}
                    onClick={() => seek(state.index - 1)}
                  >
                    <ChevronLeft />
                  </Button>
                  <Button
                    variant="secondary"
                    size="icon-sm"
                    aria-label={t("conversation.readAloud.nextChunk")}
                    disabled={!ready || state.index + 1 >= chunks.length}
                    onClick={() => seek(state.index + 1)}
                  >
                    <ChevronRight />
                  </Button>
                </>
              )}
              {(active || state.phase === "paused") && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!ready}
                  onClick={() => player.current?.stop()}
                >
                  <Square />
                  {t("conversation.readAloud.stop")}
                </Button>
              )}
            </div>
          )}
          <p
            className="reading-passage"
            aria-label={t("conversation.readAloud.passageLabel")}
          >
            {chunk ? source.slice(chunk.start, chunk.end) : ""}
          </p>
          <SpeechServiceDetails client={client} mode="read" />
        </div>
      )}
      {(state.error || storageError) && (
        <p role="alert" className="error">
          {state.error || storageError}
        </p>
      )}
    </section>
  );
}
