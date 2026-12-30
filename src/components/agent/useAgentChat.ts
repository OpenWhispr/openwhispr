import { useCallback, useEffect, useRef, useState } from "react";
import { useChatPersistence } from "../chat/useChatPersistence";
import { useChatStreaming } from "../chat/useChatStreaming";
import { useChatMessageSender } from "../chat/useChatMessageSender";
import { useInterruptedInteractions } from "../chat/useInterruptedInteractions";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import type { SendToAIOptions } from "../chat/useChatStreaming";
import type { Message } from "../chat/types";
import { isConversationInScope, resolveAssistantScopeSpaceIds } from "../../lib/assistantNoteScope";

const noop = () => {};
const conversationTitle = (text: string) => (text.length > 50 ? `${text.slice(0, 50)}...` : text);

/**
 * The agent window's running chat: the agent chat's persistence, streaming
 * and sender on the Voice Assistant scope, with connectors and interactions.
 * New chat, switching, forking and regenerating all end the running turn first,
 * since one stream runs per window.
 */
export function useAgentChat({
  onRegenerateFailed,
  getActiveCaptureId,
  hasCurrentTurnCapture,
}: {
  /** A regenerate failed before anything new; the old reply is back. */
  onRegenerateFailed: () => void;
  /** Returns the main-process stash ID for the active manual screen capture, if any. */
  getActiveCaptureId?: () => string | null;
  /** True only when a manual screen capture was attached to the current turn. */
  hasCurrentTurnCapture?: () => boolean;
}) {
  const persistence = useChatPersistence();
  const [pickedSkill, setPickedSkill] = useState<{ name: string; displayName: string } | null>(
    null
  );
  const [skillPickOff, setSkillPickOff] = useState(false);
  const removePickedSkill = useCallback(() => {
    setPickedSkill(null);
    setSkillPickOff(true);
  }, []);
  // Persistence and streaming start a new chat on an account change by
  // themselves; the skill chosen for the chat that ended goes with it.
  useEffect(
    () =>
      subscribeAuthBoundary(() => {
        setPickedSkill(null);
        setSkillPickOff(false);
      }),
    []
  );
  const skillSendOptions = useCallback(
    (): SendToAIOptions => ({
      attachedSkill: pickedSkill ? { name: pickedSkill.name } : undefined,
      allowSkillPick: !skillPickOff,
      onSkillPicked: setPickedSkill,
    }),
    [pickedSkill, skillPickOff]
  );
  const streaming = useChatStreaming({
    setMessages: persistence.setMessages,
    inferenceScope: "dictationAgent",
    sourceNoteId: persistence.noteId ?? undefined,
    allowConnectors: true,
    allowInteractions: true,
    screenOnRequest: true,
    allowNoteApprovals: true,
    skillsEnabled: true,
    getActiveCaptureId,
    hasCurrentTurnCapture,
    onStreamComplete: persistence.saveAssistantMessage,
    claimConversation: persistence.claimConversation,
    onTurnCheckpoint: persistence.saveAssistantMessage,
  });
  const { cancelStream, sendToAI } = streaming;
  const [submissionInFlight, setSubmissionInFlight] = useState(false);
  const { createConversation: createPersisted, forkOrigin } = persistence;
  const createConversation = useCallback(
    (text: string) => createPersisted(conversationTitle(text)),
    [createPersisted]
  );
  const sendMessage = useChatMessageSender({
    conversationId: persistence.conversationId,
    persistence,
    streaming,
    createConversation,
    inferenceScope: "dictationAgent",
    onSendingChange: setSubmissionInFlight,
  });
  // The send in flight, so a spoken turn can wait for a stopped one to let go.
  const inFlightRef = useRef<Promise<boolean> | null>(null);
  const settled = useCallback(
    (): Promise<void> => inFlightRef.current?.then(noop, noop) ?? Promise.resolve(),
    []
  );
  const track = useCallback((sending: Promise<boolean>): Promise<boolean> => {
    inFlightRef.current = sending;
    void sending
      .finally(() => {
        if (inFlightRef.current === sending) inFlightRef.current = null;
      })
      .catch(noop);
    return sending;
  }, []);
  const {
    loadConversation,
    handleNewChat,
    forkConversation,
    conversationId,
    noteId,
    getSessionVersion,
    setMessages,
    claimConversation,
    resolveMessageDbId,
  } = persistence;

  const canSendInNoteScope = useCallback(
    async (options?: SendToAIOptions): Promise<boolean> => {
      if (noteId === undefined) return false;
      if (noteId != null) {
        const version = getSessionVersion();
        const note = await window.electronAPI?.getNote?.(noteId);
        const scopeSpaceIds = await resolveAssistantScopeSpaceIds();
        if (version !== getSessionVersion() || options?.voice?.isCurrent?.() === false) {
          return false;
        }
        if (note && !scopeSpaceIds.includes(note.space_id)) return false;
      }
      return true;
    },
    [getSessionVersion, noteId]
  );

  // An answer to a card left from an earlier turn goes on as a message of the app's.
  const sendWithSkill = useCallback(
    (text: string, options?: SendToAIOptions): Promise<boolean> =>
      track(
        (async () => {
          if (!(await canSendInNoteScope(options))) return false;
          return sendMessage(text, { ...options, ...skillSendOptions() });
        })()
      ),
    [canSendInNoteScope, sendMessage, skillSendOptions, track]
  );
  useInterruptedInteractions(persistence, sendWithSkill);

  // Read through a ref, so these stay the same while a reply streams.
  const messagesRef = useRef(persistence.messages);
  messagesRef.current = persistence.messages;
  const busy = submissionInFlight || streaming.agentState !== "idle";
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const regenerationRef = useRef<{ sessionVersion: number } | null>(null);

  // A message the user wrote. A fork starts with its parent's title; the first
  // one written in it names it, as a new chat's does, unless it was renamed.
  const send = useCallback(
    (text: string, options?: SendToAIOptions) => {
      if (
        forkOrigin &&
        conversationId != null &&
        forkOrigin.title === forkOrigin.parentTitle &&
        messagesRef.current.length === forkOrigin.copiedMessageCount
      ) {
        void window.electronAPI?.updateAgentConversationTitle?.(
          conversationId,
          conversationTitle(text)
        );
      }
      return sendWithSkill(text, options);
    },
    [conversationId, forkOrigin, sendWithSkill]
  );

  const recordInstantTurn = useCallback(
    (
      userText: string,
      assistantText: string,
      options?: { onAssistantId?: (id: string) => void }
    ): Promise<boolean> =>
      track(
        (async () => {
          const version = getSessionVersion();
          const isCurrent = () => version === getSessionVersion();
          if (!(await canSendInNoteScope())) return false;
          setSubmissionInFlight(true);
          let claim: Awaited<ReturnType<typeof claimConversation>> = false;
          try {
            const convId =
              (conversationId === persistence.conversationId ? conversationId : null) ??
              (await createConversation(userText));
            if (!isCurrent()) return false;
            claim = await claimConversation(convId);
            if (claim === false || !isCurrent()) return false;

            const nowMs = Date.now();
            const turn = {
              startedAt: nowMs,
              finishedAt: nowMs,
              status: "complete" as const,
            };
            const userMessage: Message = {
              id: crypto.randomUUID(),
              role: "user",
              content: userText,
              isStreaming: false,
            };
            const assistantMessage: Message = {
              id: crypto.randomUUID(),
              role: "assistant",
              content: assistantText,
              isStreaming: false,
              turn,
            };

            options?.onAssistantId?.(assistantMessage.id);
            setMessages((prev) => [...prev, userMessage, assistantMessage]);
            await persistence.saveUserMessage(userText, { messageId: userMessage.id });
            await persistence.saveAssistantMessage(assistantMessage.id, assistantText, undefined, {
              conversationId: convId,
              turn,
            });
            return true;
          } finally {
            if (claim !== false) {
              await claim.release().catch(noop);
            }
            setSubmissionInFlight(false);
          }
        })()
      ),
    [
      canSendInNoteScope,
      claimConversation,
      conversationId,
      createConversation,
      getSessionVersion,
      persistence,
      setMessages,
      track,
    ]
  );

  // A spoken request a pause cut short, said whole. While its first half is
  // still the last request, that request is rewritten and its reply (if it
  // had one yet) answered again in place, as a regenerate does, so the chat
  // and its history hold the request once; otherwise it is sent as it is.
  const sendJoined = useCallback(
    (requestText: string, options?: SendToAIOptions): Promise<boolean> => {
      const joinedRequest = (messages: Message[]): Message | null => {
        const request = messages.at(messages.at(-1)?.role === "assistant" ? -2 : -1);
        return request?.role === "user" && requestText.startsWith(`${request.content} `)
          ? request
          : null;
      };
      if (conversationId == null || !joinedRequest(messagesRef.current)) {
        return send(requestText, options);
      }
      let fallbackToSend = false;
      const version = getSessionVersion();
      const isStale = () =>
        version !== getSessionVersion() || options?.voice?.isCurrent?.() === false;
      return track(
        (async () => {
          setSubmissionInFlight(true);
          let claim: Awaited<ReturnType<typeof claimConversation>> = false;
          let streamStarted = false;
          try {
            if (!(await canSendInNoteScope(options)) || isStale()) return false;
            // Claimed before the request is rewritten, as a send claims before saving: a
            // conversation another window holds stays as saved. A claim this window didn't
            // hold brings the conversation as it is saved now.
            claim = await claimConversation(conversationId);
            if (claim === false) return false;
            if (isStale()) return false;
            const messages = claim.messages ?? messagesRef.current;
            const request = joinedRequest(messages);
            if (!request) {
              // Sent as a new request: its own claim brings the conversation as saved.
              await claim.release();
              claim = false;
              if (isStale()) return false;
              fallbackToSend = true;
              return false;
            }
            const dbId = request.dbId ?? (await resolveMessageDbId?.(request.id));
            if (isStale()) return false;
            const replied = messages.at(-1)?.role === "assistant";
            const reply = replied ? messages.at(-1) : undefined;
            const joined: Message = {
              ...request,
              ...(dbId != null ? { dbId } : {}),
              content: requestText,
            };
            setMessages((prev) => prev.map((m) => (m.id === request.id ? joined : m)));
            if (dbId != null) {
              const { selectedContext, selectedContextSource } = request;
              void window.electronAPI
                ?.updateAgentMessage?.(
                  dbId,
                  requestText,
                  selectedContext
                    ? {
                        selectedContext,
                        ...(selectedContextSource ? { selectedContextSource } : {}),
                      }
                    : undefined
                )
                .catch(noop);
            }
            streamStarted = true;
            await sendToAI(requestText, [...messages.slice(0, replied ? -2 : -1), joined], {
              ...skillSendOptions(),
              ...options,
              conversationId,
              replaceMessage: reply,
            });
            return true;
          } finally {
            if (claim && !streamStarted) await claim.release();
            setSubmissionInFlight(false);
          }
        })().then((sent) => (fallbackToSend ? send(requestText, options) : sent))
      );
    },
    [
      canSendInNoteScope,
      claimConversation,
      conversationId,
      getSessionVersion,
      resolveMessageDbId,
      send,
      sendToAI,
      setMessages,
      skillSendOptions,
      track,
    ]
  );

  const switchChat = useCallback(
    (id: number, beforeOpen?: () => void): Promise<boolean | null> =>
      loadConversation(
        id,
        () => {
          cancelStream();
          setPickedSkill(null);
          setSkillPickOff(false);
          beforeOpen?.();
        },
        async (conversation): Promise<boolean> =>
          isConversationInScope(conversation, await resolveAssistantScopeSpaceIds())
      ),
    [cancelStream, loadConversation]
  );

  const newChat = useCallback(() => {
    cancelStream();
    handleNewChat();
    setPickedSkill(null);
    setSkillPickOff(false);
  }, [cancelStream, handleNewChat]);

  const fork = useCallback(
    (message: Message, selectedText?: string, beforeOpen?: () => void) => {
      return forkConversation(message, selectedText, () => {
        cancelStream();
        beforeOpen?.();
      });
    },
    [cancelStream, forkConversation]
  );

  // The latest reply, answered again from the same request and history. It
  // replaces the reply in place and keeps the sends that reply made, so the
  // duplicate-send guard still sees them. A screenshot isn't saved, so the
  // regenerated answer has none.
  const regenerate = useCallback(
    async (message: Message): Promise<void> => {
      const sessionVersion = getSessionVersion();
      const messages = messagesRef.current;
      const index = messages.findIndex((m) => m.id === message.id);
      const request = messages
        .slice(0, index)
        .reverse()
        .find((m) => m.role === "user");
      if (
        busyRef.current ||
        regenerationRef.current?.sessionVersion === sessionVersion ||
        index !== messages.length - 1 ||
        !request ||
        conversationId == null
      ) {
        return;
      }
      // Claiming can finish without a render; keep its lock separate from busy.
      const regeneration = { sessionVersion };
      regenerationRef.current = regeneration;
      const reportFailure = (): void => {
        if (regenerationRef.current === regeneration && sessionVersion === getSessionVersion())
          onRegenerateFailed();
      };
      try {
        await sendToAI(request.content, messages.slice(0, index), {
          ...skillSendOptions(),
          conversationId,
          replaceMessage: messages[index],
          onReplaceFailed: reportFailure,
        });
      } catch {
        reportFailure();
      } finally {
        if (regenerationRef.current === regeneration) regenerationRef.current = null;
      }
    },
    [conversationId, getSessionVersion, onRegenerateFailed, sendToAI, skillSendOptions]
  );

  return {
    messages: persistence.messages,
    pickedSkill,
    removePickedSkill,
    conversationId,
    forkOrigin,
    agentState: streaming.agentState,
    busy,
    send,
    sendJoined,
    recordInstantTurn,
    settled,
    cancel: cancelStream,
    switchChat,
    newChat,
    fork,
    regenerate,
  };
}
