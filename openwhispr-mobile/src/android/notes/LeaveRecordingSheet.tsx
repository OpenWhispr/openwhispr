import React from 'react';
import { BottomSheet, TextAction } from '../settings/kit';
import { GlassButton, OutlineButton } from '../processingFable/look';
import { useNotesT } from './strings';

/**
 * Figma R3·1 / R5·1: Back while a meeting records. Stop and save finishes it now (Cloud or a key:
 * the note's R2b card; On device: R2c), Keep recording closes the sheet, Keep only the audio stops
 * and opens the note as Saved for later (R3·2); a meeting on the user's own key leaves it out, since
 * the key can't transcribe the saved recording later. Replaces the system "Leave this recording?"
 * dialog.
 */
export function LeaveRecordingSheet({
  visible,
  onPhone,
  onStopAndSave,
  onKeepRecording,
  onKeepOnlyAudio,
}: {
  visible: boolean;
  /** Transcribed on this phone after Stop (On device) rather than live. */
  onPhone: boolean;
  onStopAndSave: () => void;
  onKeepRecording: () => void;
  /** Left out for a meeting on the user's own key. */
  onKeepOnlyAudio?: () => void;
}) {
  const t = useNotesT();
  return (
    <BottomSheet
      visible={visible}
      onClose={onKeepRecording}
      title={t('leaveTitle')}
      body={t(onPhone ? 'leaveBodyOnPhone' : onKeepOnlyAudio ? 'leaveBodyCloud' : 'leaveBodyKey')}
    >
      <GlassButton testID="leave-stop-save" label={t('stopAndSave')} onPress={onStopAndSave} />
      <OutlineButton
        testID="leave-keep-recording"
        label={t('keepRecording')}
        onPress={onKeepRecording}
      />
      {onKeepOnlyAudio ? <TextAction label={t('keepOnlyAudio')} onPress={onKeepOnlyAudio} /> : null}
    </BottomSheet>
  );
}
