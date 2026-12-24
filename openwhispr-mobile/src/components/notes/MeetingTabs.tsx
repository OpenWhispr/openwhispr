import type React from 'react';
import { SegmentedControl, type SegmentedControlOption } from '@/components/ui/SegmentedControl';

export type MeetingTab = 'notes' | 'transcript';

interface MeetingTabsProps {
  active: MeetingTab;
  onChange: (tab: MeetingTab) => void;
}

const MEETING_TAB_OPTIONS: readonly SegmentedControlOption<MeetingTab>[] = [
  { value: 'notes', label: 'Notes', testID: 'meeting-tab-notes' },
  {
    value: 'transcript',
    label: 'Live Transcript',
    testID: 'meeting-tab-transcript',
    liveDot: true,
  },
];

/** Segmented control for the cloud-recording screen: Notes / Live Transcript. */
export function MeetingTabs({ active, onChange }: MeetingTabsProps): React.JSX.Element {
  return <SegmentedControl options={MEETING_TAB_OPTIONS} value={active} onChange={onChange} />;
}
