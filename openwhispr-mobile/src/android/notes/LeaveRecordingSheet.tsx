import React from 'react';
import { BottomSheet, TextAction } from '../settings/kit';
import { GlassButton, OutlineButton } from '../processingFable/look';
import { useNotesT } from './strings';

/**
 * Figma R3·1 / R5·1: Back while a meeting records. Stop and save finishes it now (Cloud or a key:
 * the note's R2b card; On device: R2c), Keep recording closes the sheet, Keep only the audio stops
 * and opens the note as Saved for later (R3·2). Replaces the system "Leave this recording?" dialog.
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
  onKeepOnlyAudio: () => void;
}) {
  const t = useNotesT();
  return (
    <BottomSheet
      visible={visible}
      onClose={onKeepRecording}
      title={t('leaveTitle')}
      body={t(onPhone ? 'leaveBodyOnPhone' : 'leaveBodyCloud')}
    >
      <GlassButton testID="leave-stop-save" label={t('stopAndSave')} onPress={onStopAndSave} />
      <OutlineButton
        testID="leave-keep-recording"
        label={t('keepRecording')}
        onPress={onKeepRecording}
      />
      <TextAction label={t('keepOnlyAudio')} onPress={onKeepOnlyAudio} />
    </BottomSheet>
  );
}
