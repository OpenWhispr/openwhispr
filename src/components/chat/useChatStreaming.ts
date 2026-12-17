import { useState, useRef, useEffect, useCallback } from "react";
import {
  createChatTurnEngine,
  type ChatTurnEngine,
  type ChatTurnOptions,
  type SendToAIOptions,
} from "./chatTurnEngine";
import type { AgentState, Message } from "./types";

export type { OpenNoteContext, SendToAIOptions, TurnDetails, TurnHandler } from "./chatTurnEngine";

interface UseChatStreamingOptions extends Omit<ChatTurnOptions, "isOwnerCurrent"> {
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
}

export interface ChatStreaming {
  agentState: AgentState;
  toolStatus: string;
  activeToolName: string;
  sendToAI: (userText: string, messages: Message[], options?: SendToAIOptions) => Promise<void>;
  cancelStream: (options?: { explicit?: boolean }) => void;
}

export function useChatStreaming(options: UseChatStreamingOptions): ChatStreaming {
  const [agentState, setAgentState] = useState<AgentState>("idle");
  const [toolStatus, setToolStatus] = useState("");
  const [activeToolName, setActiveToolName] = useState("");
  const optionsRef = useRef<ChatTurnOptions>(options);
  optionsRef.current = options;
  const messagesRef = useRef(options.setMessages);
  messagesRef.current = options.setMessages;
  const engineRef = useRef<ChatTurnEngine | null>(null);
  if (!engineRef.current) {
    engineRef.current = createChatTurnEngine(() => optionsRef.current, {
      setMessages: (update) => messagesRef.current(update),
      setAgentState,
      setToolStatus,
      setActiveToolName,
    });
  }
  useEffect(() => () => engineRef.current?.cancel({ explicit: false }), []);
  const sendToAI = useCallback<ChatStreaming["sendToAI"]>(
    (userText, messages, sendOptions) => engineRef.current!.send(userText, messages, sendOptions),
    []
  );
  const cancelStream = useCallback(
    (cancelOptions?: { explicit?: boolean }): void =>
      engineRef.current?.cancel({ explicit: cancelOptions?.explicit ?? true }),
    []
  );
  return { agentState, toolStatus, activeToolName, sendToAI, cancelStream };
}
