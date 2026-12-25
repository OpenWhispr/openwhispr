import { useRef } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  TextInput,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { GlassIconButton } from '@/components/ui/GlassIconButton';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { ChatUserBubble } from '@/components/chat/ChatUserBubble';
import { MarkdownRenderer } from '@/components/notes/MarkdownRenderer';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { AppFont } from '@/lib/fonts';
import type { ChatOverNoteMessage } from '@/lib/notes/chatOverNote';
import type { NoteChatSuggestion } from '@/lib/notes/noteChatSuggestions';
import { readableColumn } from '@/components/ui/readableColumn';

const INPUT_KEYBOARD_GAP = 10;

interface NoteChatSheetProps {
  visible: boolean;
  messages: ChatOverNoteMessage[];
  draft: string;
  isProcessing: boolean;
  error: string | null;
  canSend: boolean;
  suggestions: readonly NoteChatSuggestion[];
  onDraftChange: (text: string) => void;
  onSend: () => void;
  onSuggestion: (prompt: string) => void;
  onRetry: () => void;
  onClear: () => void;
  onClose: () => void;
}

export function NoteChatSheet({
  visible,
  messages,
  draft,
  isProcessing,
  error,
  canSend,
  suggestions,
  onDraftChange,
  onSend,
  onSuggestion,
  onRetry,
  onClear,
  onClose,
}: NoteChatSheetProps) {
  const { palette } = useThemePalette();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const keyboardHeight = useKeyboardHeight(visible);
  const canSubmit = canSend && draft.trim().length > 0 && !isProcessing;
  const hasMessages = messages.length > 0;
  // Shortcuts only seed the first question: they'd crowd an existing thread, and a tap sends
  // immediately, so they step aside once the user starts typing rather than discard the draft.
  const showSuggestions = !hasMessages && !draft.trim() && suggestions.length > 0;
  const canUseSuggestion = canSend && !isProcessing;
  const sheetHeight = Math.min(windowHeight * 0.82, windowHeight - insets.top - 8);
  const bottomPad =
    keyboardHeight > 0 ? keyboardHeight + INPUT_KEYBOARD_GAP : Math.max(insets.bottom, 14);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <View
        className="flex-1 justify-end"
        style={{ paddingLeft: insets.left, paddingRight: insets.right }}
      >
        <Pressable
          accessibilityLabel="Dismiss note chat"
          onPress={onClose}
          className="absolute inset-0 bg-black/40"
        />
        <View
          className="rounded-t-[28px] bg-systemBackground px-5 pt-3"
          style={[
            readableColumn,
            { height: sheetHeight, paddingBottom: bottomPad, borderCurve: 'continuous' },
          ]}
        >
          <View className="mb-2 h-1.5 w-9 self-center rounded-full bg-quaternaryLabel" />
          <View className="mb-3 flex-row items-center justify-between">
            <View className="flex-1 pr-3">
              <Text accessibilityRole="header" className="text-[19px] font-bold text-label">
                Ask about this note
              </Text>
              <Text className="mt-1 text-[13px] text-secondaryLabel">
                Answers use only this note. This chat is temporary and won't be saved.
              </Text>
            </View>
            {hasMessages ? (
              <Pressable
                onPress={onClear}
                disabled={isProcessing}
                className="mr-2 px-2 py-1"
                accessibilityRole="button"
                accessibilityLabel="Clear chat"
              >
                <Text className="text-[14px] font-medium text-brand-text">Clear</Text>
              </Pressable>
            ) : null}
            <GlassIconButton onPress={onClose} accessibilityLabel="Close chat" size={30}>
              <SystemIcon name="xmark" mdName="X" size={13} color="secondaryLabel" />
            </GlassIconButton>
          </View>

          {/* With the keyboard up the sheet is short, so an empty thread must not squeeze the chips. */}
          <ScrollView
            ref={scrollRef}
            className={`flex-1 ${hasMessages && keyboardHeight === 0 ? 'min-h-[220px]' : ''}`}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
            onContentSizeChange={() => scrollRef.current?.scrollToEnd({ animated: true })}
          >
            {hasMessages ? (
              <View className="gap-4 pb-3">
                {messages.map((message) =>
                  message.role === 'user' ? (
                    <ChatUserBubble key={message.id} text={message.text} />
                  ) : (
                    <View key={message.id} className="self-stretch">
                      <MarkdownRenderer content={message.text} />
                    </View>
                  ),
                )}
                {isProcessing ? (
                  <View className="flex-row items-center gap-2 py-1">
                    <ActivityIndicator size="small" color={BRAND} />
                    <Text className="text-[14px] text-secondaryLabel">Thinking...</Text>
                  </View>
                ) : null}
              </View>
            ) : null}
          </ScrollView>

          {error ? (
            <View className="mb-2 rounded-[12px] border border-red-border bg-red-surface px-3 py-2.5">
              <Text className="text-[13px] text-red-text">{error}</Text>
              <Pressable
                onPress={onRetry}
                disabled={isProcessing}
                className="mt-1 self-start py-1"
                accessibilityRole="button"
                accessibilityLabel="Retry chat question"
              >
                <Text className="text-[13px] font-semibold text-brand-text">Retry</Text>
              </Pressable>
            </View>
          ) : null}

          {/* Bleeds past the sheet's side padding so chips scroll edge to edge. */}
          {showSuggestions ? (
            <ScrollView
              horizontal
              className="-mx-5 mb-3 shrink-0 grow-0"
              contentContainerClassName="gap-2 px-5"
              keyboardShouldPersistTaps="handled"
              showsHorizontalScrollIndicator={false}
            >
              {suggestions.map((suggestion) => (
                <Pressable
                  key={suggestion.label}
                  onPress={() => onSuggestion(suggestion.prompt)}
                  disabled={!canUseSuggestion}
                  accessibilityRole="button"
                  accessibilityLabel={suggestion.label}
                  accessibilityHint="Sends this question"
                  className="rounded-[12px] border border-border-default bg-surface-primary px-3.5 py-2 active:opacity-70 disabled:opacity-50"
                  style={{ borderCurve: 'continuous' }}
                >
                  <Text className="text-[14px] font-medium text-label">{suggestion.label}</Text>
                </Pressable>
              ))}
            </ScrollView>
          ) : null}

          <View
            className="flex-row items-end gap-2 rounded-[22px] border border-border-default bg-surface-primary py-1.5 pl-4 pr-1.5"
            style={{ borderCurve: 'continuous' }}
          >
            <TextInput
              value={draft}
              onChangeText={onDraftChange}
              placeholder={canSend ? 'Ask a question...' : 'No note content to ask about'}
              placeholderTextColor={palette.textTertiary}
              multiline
              editable={canSend && !isProcessing}
              className="max-h-[110px] flex-1 py-1.5 text-[16px] leading-5 text-label"
              style={{ fontFamily: AppFont.regular }}
              textAlignVertical="top"
            />
            <Pressable
              onPress={onSend}
              disabled={!canSubmit}
              accessibilityRole="button"
              accessibilityLabel="Send question"
              className={`relative h-9 w-9 items-center justify-center overflow-hidden rounded-full ${
                canSubmit ? 'bg-brand' : 'bg-tertiarySystemFill'
              }`}
            >
              {canSubmit ? <GradientGlassSurface shape="circle" /> : null}
              <SystemIcon
                name="arrow.up"
                mdName="ArrowUp"
                size={18}
                color={canSubmit ? '#FFFFFF' : 'tertiaryLabel'}
              />
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}
